-- Branch-level "Mobile Number Mandatory" registration setting. When true (the
-- default, = existing behaviour) a mobile number is required during patient
-- registration; a Branch Admin may set it false to allow registering a patient
-- without a mobile. Default true so every existing branch keeps requiring one.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS is a no-op when already applied.

ALTER TABLE registration_settings
  ADD COLUMN IF NOT EXISTS patients_is_mobile_mandatory BOOLEAN NOT NULL DEFAULT true;
