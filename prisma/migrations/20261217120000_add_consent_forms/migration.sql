-- Patient consent forms (legacy ezHealthTrack `consentForm` port):
--  * `consent_form_templates` — tenant-level consent TEXT templates managed in
--    Business Admin › Templates › Consent Forms (legacy `consent_form` context B).
--  * `patient_documents` gains the columns a consent form CREATED in the app
--    needs (`content_html`, `valid_upto`, `consent_form_template_id`); an
--    UPLOADED row keeps using `document_url`, which is therefore now nullable.
-- Additive only: existing rows are untouched.

-- AlterTable
ALTER TABLE "patient_documents" ADD COLUMN     "consent_form_template_id" TEXT,
ADD COLUMN     "content_html" TEXT,
ADD COLUMN     "valid_upto" DATE,
ALTER COLUMN "document_url" DROP NOT NULL;

-- CreateTable
CREATE TABLE "consent_form_templates" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" TEXT,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "consent_form_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "consent_form_templates_tenant_id_idx" ON "consent_form_templates"("tenant_id");

-- CreateIndex
CREATE INDEX "consent_form_templates_deleted_at_idx" ON "consent_form_templates"("deleted_at");

-- CreateIndex
CREATE INDEX "patient_documents_consent_form_template_id_idx" ON "patient_documents"("consent_form_template_id");

-- AddForeignKey
ALTER TABLE "patient_documents" ADD CONSTRAINT "patient_documents_consent_form_template_id_fkey" FOREIGN KEY ("consent_form_template_id") REFERENCES "consent_form_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- == Row-Level Security (mirrors prisma/rls.sql) ===============================
ALTER TABLE "consent_form_templates" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "consent_form_templates" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "consent_form_templates_tenant_isolation" ON "consent_form_templates";
CREATE POLICY "consent_form_templates_tenant_isolation" ON "consent_form_templates"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- `name` unique per tenant among ACTIVE rows (a name freed by a soft-delete can
-- be reused). Prisma can't express a partial unique index.
CREATE UNIQUE INDEX IF NOT EXISTS "consent_form_templates_name_active_unique"
  ON "consent_form_templates" (tenant_id, name)
  WHERE deleted_at IS NULL;
