-- CR-04 Provisional Report, step 3 of 3: the immutable version history.
--
-- One row per Provisional release (Update #1, #2, ...). The `snapshot` copies resolved
-- text and values (never ids or pointers into master data), so a later Master Data edit
-- cannot change a released version. `end_state` records how a version ended (replaced by
-- a newer update, superseded by the final report, withdrawn by Re-Run, rejected); NULL = live.
-- `lab_reports` gets the "last released version" pointer, the release counter and the time of
-- the first release.
--
-- Steps:
--   1. Enum for how a version ended.
--   2. The version table (branch-level tier: tenant + nullable branch) with its indexes and FK.
--   3. Three new columns on lab_reports.
--   4. Row-Level Security for the new table (mirrors prisma/rls.sql).
--
-- Additive only: no existing row is touched.

-- 1. CreateEnum
CREATE TYPE "LabReportVersionEndState" AS ENUM ('REPLACED', 'SUPERSEDED_BY_FINAL', 'WITHDRAWN_RERUN', 'REJECTED');

-- 2. CreateTable
CREATE TABLE "lab_report_versions" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "branch_id" TEXT,
    "lab_report_id" TEXT NOT NULL,
    "version_no" INTEGER NOT NULL,
    "note" TEXT NOT NULL,
    "next_update_text" TEXT,
    "released_by_id" TEXT NOT NULL,
    "released_by_name" TEXT NOT NULL,
    "released_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "template_id" TEXT,
    "snapshot" JSONB NOT NULL,
    "end_state" "LabReportVersionEndState",
    "ended_at" TIMESTAMP(3),
    "ended_by_id" TEXT,
    "end_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "lab_report_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "lab_report_versions_lab_report_id_version_no_key" ON "lab_report_versions"("lab_report_id", "version_no");
CREATE INDEX "lab_report_versions_tenant_id_idx" ON "lab_report_versions"("tenant_id");
CREATE INDEX "lab_report_versions_branch_id_idx" ON "lab_report_versions"("branch_id");
CREATE INDEX "lab_report_versions_lab_report_id_idx" ON "lab_report_versions"("lab_report_id");
CREATE INDEX "lab_report_versions_deleted_at_idx" ON "lab_report_versions"("deleted_at");

-- AddForeignKey
ALTER TABLE "lab_report_versions" ADD CONSTRAINT "lab_report_versions_lab_report_id_fkey" FOREIGN KEY ("lab_report_id") REFERENCES "lab_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. New columns on lab_reports
ALTER TABLE "lab_reports" ADD COLUMN "last_released_version_id" TEXT;
ALTER TABLE "lab_reports" ADD COLUMN "provisional_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "lab_reports" ADD COLUMN "first_provisional_at" TIMESTAMP(3);

-- 4. ── Row-Level Security (mirrors prisma/rls.sql) ──────────────────────────────
-- Runs after 1_row_level_security so current_tenant_id() already exists.
ALTER TABLE "lab_report_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lab_report_versions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_versions_tenant_isolation ON "lab_report_versions";
CREATE POLICY lab_report_versions_tenant_isolation ON "lab_report_versions"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
