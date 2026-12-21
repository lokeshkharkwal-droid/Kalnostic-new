-- Preserve the source EzHealthTrack `lab_test.id` on migrated lab tests for
-- idempotent data migration + traceability (NULL = natively created, not
-- migrated). The plain btree index backs the idempotent look-up the migration
-- runner does before each insert (scoped by tenant + master data in the query,
-- so no DB-level unique is needed).

-- AlterTable
ALTER TABLE "lab_test" ADD COLUMN "legacy_lab_test_id" INTEGER;

-- CreateIndex
CREATE INDEX "lab_test_legacy_lab_test_id_idx" ON "lab_test"("legacy_lab_test_id");
