-- Preserve the legacy EzHealthTrack per-reference `notes` on migrated reference
-- ranges and values (client decision 2026-12-21). Additive, nullable TEXT
-- columns; `IF NOT EXISTS` makes it safe to re-run / apply out of band.

ALTER TABLE "lab_test_reference_ranges" ADD COLUMN IF NOT EXISTS "notes" TEXT;

ALTER TABLE "lab_test_reference_values" ADD COLUMN IF NOT EXISTS "notes" TEXT;
