-- CR-04 v4.0, "Update Results": a technician may correct a Provisionally Approved report WITHOUT releasing a new
-- version. The correction overwrites the current version's snapshot in place (version number and status stay), so
-- the version row remembers only WHEN it was last corrected and BY WHOM, for the Versions pop-up line
-- "v1 - updated <date-time> by <user>". What each value was before is NOT kept here: every corrected parameter
-- leaves one line in `lab_report_history` (action PROVISIONAL_VERSION_UPDATED, old -> new, actor, time).
--
--   corrected_at       TIMESTAMP  when the version was last corrected; NULL = never corrected
--   corrected_by_id    TEXT       the person who corrected it
--   corrected_by_name  TEXT       their name as text (so the line never changes if the person is renamed)
--
-- Additive only: three nullable columns, no existing value is touched. Row-Level Security is per row
-- (`tenant_id`), so the existing policy of `lab_report_versions` already covers the new columns.

ALTER TABLE "lab_report_versions"
  ADD COLUMN "corrected_at" TIMESTAMP(3),
  ADD COLUMN "corrected_by_id" TEXT,
  ADD COLUMN "corrected_by_name" TEXT;
