-- Branch Settings › Registration Settings: "Use Branch Address for Patient".
--
-- `registration_settings.patients_use_branch_address_for_patient` (default false =
-- existing behaviour): when enabled for a branch, the Create Patient form and the
-- new-patient form in Create Order start with the branch's address filled in. It is
-- only a form pre-fill for NEW patients; no patient row is read or changed here.
-- Owned by the Branch Admin (PUT /branch-settings/registration), not by the
-- Registration Settings page. Additive only: existing rows get FALSE.
ALTER TABLE "registration_settings"
  ADD COLUMN "patients_use_branch_address_for_patient" BOOLEAN NOT NULL DEFAULT false;
