-- CR-04 Provisional Report, step 1 of 3: the new report status.
--
-- A Provisional report is released early (after Submit) as a numbered version that
-- Registration / B2B may print before the final Approve.
--
-- This migration holds ONLY the enum value on purpose: Postgres does not allow a newly
-- added enum value to be used in the same transaction that adds it, so nothing in this
-- migration (and no other statement of the same transaction) may reference 'PROVISIONAL'.
-- Additive only: no existing row is affected.
ALTER TYPE "LabReportStatus" ADD VALUE IF NOT EXISTS 'PROVISIONAL';
