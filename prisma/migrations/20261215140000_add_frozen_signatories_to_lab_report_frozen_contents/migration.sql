-- Freeze the signatories of a report when it is APPROVED (the day of signing).
--
-- Before this, print read the approving doctor's name, designation, registration number, qualification,
-- certifications and signature image live from the Doctor / Person record every time, so a later change to
-- the doctor (new designation, new signature, deleted) rewrote every old report. Approve now writes a copy
-- of what the printed signature block and the `{report_approved_by_*}` tags show, into the frozen-content
-- row of the report (`lab_report_frozen_contents`, added by 20261215120000).
--
--   signatories           JSONB       the printed signature block, in slot order
--   approver              JSONB       the approving Doctor behind the `{report_approved_by_*}` tags (NULL = none)
--   signatories_frozen_at TIMESTAMP   when it was written; NULL = not frozen (print resolves live, as before)
--
-- The signature image is not copied: an upload gets a unique key and no code replaces or deletes one, so the
-- stored path keeps pointing at the signature that was valid on that day.
--
-- Written only onto an EXISTING row. A report finished before the frozen-content table has no row and keeps
-- resolving its signatories live (no back-fill, same policy as the wording). Existing rows get NULL in all
-- three columns, which means "not frozen" and changes nothing for them.
--
-- Additive only: three nullable columns, no existing value is touched. Row-Level Security is per row
-- (`tenant_id`), so the existing policy covers the new columns unchanged.

ALTER TABLE "lab_report_frozen_contents"
    ADD COLUMN "signatories" JSONB,
    ADD COLUMN "approver" JSONB,
    ADD COLUMN "signatories_frozen_at" TIMESTAMP(3);
