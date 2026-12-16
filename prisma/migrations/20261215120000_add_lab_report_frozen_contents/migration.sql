-- W3: freeze the test name and the five interpretation texts when a report is validated.
--
-- A finished report must keep showing (and printing) the wording it was validated with, even
-- after Master Data edits or deletes the test. One row per report (`lab_report_id` is unique).
-- A row means "frozen"; a NULL column inside it means "there was no text at validation" and is
-- never replaced by today's master text. No row means "not frozen" (every report finished before
-- this release): the screen and print keep following the master and say so. There is NO backfill.
--
-- The table is read only while the report is printable and is cleared (soft-deleted) whenever the
-- report is reopened, rejected, flagged as errored, returned or re-run. Freezing again revives the
-- same row (upsert), like the result-value rows, so the unique key needs no partial index.
--
-- Tier: tenant-scoped only (like its sibling `lab_report_result_values`): a report can move
-- between branches, so a stored branch id would go stale.
--
-- Steps:
--   1. Enum for what wrote the row.
--   2. The table with its indexes and foreign key.
--   3. Row-Level Security (mirrors prisma/rls.sql).
--
-- Additive only: no existing row is touched.

-- 1. CreateEnum
CREATE TYPE "LabReportFreezeSource" AS ENUM ('VALIDATE', 'RELEASE_PROVISIONAL');

-- 2. CreateTable
CREATE TABLE "lab_report_frozen_contents" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "lab_report_id" TEXT NOT NULL,
    "test_name" TEXT,
    "useful_for" TEXT,
    "interpretation_of_results" TEXT,
    "limitations" TEXT,
    "remarks" TEXT,
    "references" TEXT,
    "src" "LabReportFreezeSource" NOT NULL,
    "frozen_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "lab_report_frozen_contents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "lab_report_frozen_contents_lab_report_id_key" ON "lab_report_frozen_contents"("lab_report_id");
CREATE INDEX "lab_report_frozen_contents_tenant_id_idx" ON "lab_report_frozen_contents"("tenant_id");
CREATE INDEX "lab_report_frozen_contents_deleted_at_idx" ON "lab_report_frozen_contents"("deleted_at");

-- AddForeignKey
ALTER TABLE "lab_report_frozen_contents" ADD CONSTRAINT "lab_report_frozen_contents_lab_report_id_fkey" FOREIGN KEY ("lab_report_id") REFERENCES "lab_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. ── Row-Level Security (mirrors prisma/rls.sql) ──────────────────────────────
ALTER TABLE "lab_report_frozen_contents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lab_report_frozen_contents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_frozen_contents_tenant_isolation ON "lab_report_frozen_contents";
CREATE POLICY lab_report_frozen_contents_tenant_isolation ON "lab_report_frozen_contents"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
