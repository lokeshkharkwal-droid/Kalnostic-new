-- Separate Branch Admin and Business Admin documents with a section label.
--
-- Before: nothing recorded which console a document came from, and Business Admin
-- listed every branch's documents. After: each document belongs to exactly one
-- section, and each section reads and changes only its own.
--
-- Existing documents are never moved, removed or guessed about. Each one stays where
-- it is, and Business Admin gets its own independent copy (with full version history)
-- of every branch document it lists today. So both consoles show the same documents
-- right after this migration, and changes no longer cross over. Any mismatch in the
-- copy aborts the migration and nothing changes.

-- CreateEnum
CREATE TYPE "DocumentSection" AS ENUM ('BRANCH_ADMIN', 'BUSINESS_ADMIN');

-- AlterTable
ALTER TABLE "documents" ADD COLUMN "section" "DocumentSection",
ADD COLUMN "copied_from_id" TEXT;

-- FORCE RLS also hides rows from the table owner, so a non-superuser migration role
-- would silently label and copy nothing. Lift it for the data step; it is restored
-- below. (This also locks both tables until the migration ends, so no document can be
-- written meanwhile.)
ALTER TABLE "documents" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "document_versions" NO FORCE ROW LEVEL SECURITY;

-- == Label the existing documents ===============================================
UPDATE "documents" SET section = CASE
  WHEN branch_id IS NULL THEN 'BUSINESS_ADMIN'::"DocumentSection"
  ELSE 'BRANCH_ADMIN'::"DocumentSection"
END;

-- == Copy the branch documents Business Admin lists today =======================
-- Two branches may already use the same number and copies keep theirs, so copies are
-- exempt from the per-tenant number index.
DROP INDEX IF EXISTS "documents_tenant_number_active_unique";
CREATE UNIQUE INDEX "documents_tenant_number_active_unique"
  ON "documents" (tenant_id, document_number)
  WHERE deleted_at IS NULL AND branch_id IS NULL AND copied_from_id IS NULL;

INSERT INTO "documents" (
  id, tenant_id, section, branch_id, copied_from_id, document_number, document_type,
  title, category_id, department_id, author_id, approved_by_id, status, version,
  effective_date, expiry_date, review_date, file_name, file_url, description,
  latest_version_no, created_by, updated_by, created_at, updated_at
)
SELECT
  gen_random_uuid()::text, tenant_id, 'BUSINESS_ADMIN', NULL, id, document_number,
  document_type, title, category_id, department_id, author_id, approved_by_id, status,
  version, effective_date, expiry_date, review_date, file_name, file_url, description,
  latest_version_no, created_by, updated_by, created_at, updated_at
FROM "documents"
WHERE section = 'BRANCH_ADMIN' AND deleted_at IS NULL;

INSERT INTO "document_versions" (
  id, tenant_id, branch_id, document_id, version_no, version, document_number,
  document_type, title, category_id, department_id, author_id, approved_by_id, status,
  effective_date, expiry_date, review_date, file_name, file_url, description,
  changed_by, created_at
)
SELECT
  gen_random_uuid()::text, v.tenant_id, NULL, c.id, v.version_no, v.version,
  v.document_number, v.document_type, v.title, v.category_id, v.department_id,
  v.author_id, v.approved_by_id, v.status, v.effective_date, v.expiry_date,
  v.review_date, v.file_name, v.file_url, v.description, v.changed_by, v.created_at
FROM "document_versions" v
JOIN "documents" c ON c.copied_from_id = v.document_id;

DO $$
DECLARE
  src_docs bigint; src_vers bigint; new_docs bigint; new_vers bigint;
BEGIN
  SELECT count(*) INTO src_docs FROM documents
    WHERE section = 'BRANCH_ADMIN' AND deleted_at IS NULL;
  SELECT count(*) INTO src_vers FROM document_versions v
    JOIN documents d ON d.id = v.document_id
    WHERE d.section = 'BRANCH_ADMIN' AND d.deleted_at IS NULL;
  SELECT count(*) INTO new_docs FROM documents WHERE copied_from_id IS NOT NULL;
  SELECT count(*) INTO new_vers FROM document_versions v
    JOIN documents d ON d.id = v.document_id WHERE d.copied_from_id IS NOT NULL;
  IF src_docs <> new_docs OR src_vers <> new_vers THEN
    RAISE EXCEPTION 'Document section migration aborted: documents % -> %, versions % -> %',
      src_docs, new_docs, src_vers, new_vers;
  END IF;
END $$;

-- == Enforce the rule (mirrors prisma/rls.sql) ==================================
ALTER TABLE "documents" ALTER COLUMN "section" SET NOT NULL;

-- A Branch Admin document always has its branch; a Business Admin one never does.
ALTER TABLE "documents" ADD CONSTRAINT "documents_section_branch_check"
  CHECK ((section = 'BRANCH_ADMIN') = (branch_id IS NOT NULL));

ALTER TABLE "documents" FORCE ROW LEVEL SECURITY;
ALTER TABLE "document_versions" FORCE ROW LEVEL SECURITY;
