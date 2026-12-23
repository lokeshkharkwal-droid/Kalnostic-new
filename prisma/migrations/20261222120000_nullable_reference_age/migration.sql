-- Make reference-range / reference-value AGE bounds nullable so a lab test can
-- carry "no age restriction" (all ages) as real NULL. The EZHT migration writes
-- NULL when the legacy "Age Range" checkbox is unchecked. Column DEFAULTS (0 /
-- YEARS / 999 / YEARS) are kept, so callers that OMIT these still get the old
-- behaviour — only an explicit NULL now stores NULL.
--
-- Idempotent: DROP NOT NULL on an already-nullable column is a no-op.

ALTER TABLE lab_test_reference_ranges ALTER COLUMN age_from DROP NOT NULL;
ALTER TABLE lab_test_reference_ranges ALTER COLUMN age_from_unit DROP NOT NULL;
ALTER TABLE lab_test_reference_ranges ALTER COLUMN age_to DROP NOT NULL;
ALTER TABLE lab_test_reference_ranges ALTER COLUMN age_to_unit DROP NOT NULL;

ALTER TABLE lab_test_reference_values ALTER COLUMN age_from DROP NOT NULL;
ALTER TABLE lab_test_reference_values ALTER COLUMN age_from_unit DROP NOT NULL;
ALTER TABLE lab_test_reference_values ALTER COLUMN age_to DROP NOT NULL;
ALTER TABLE lab_test_reference_values ALTER COLUMN age_to_unit DROP NOT NULL;
