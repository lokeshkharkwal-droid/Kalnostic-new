-- Patient Wallet ledger: capture the front-desk payment mode + mandatory reason
-- (on a withdrawal) + the staff "Done By" name, per the Patient Wallet spec.

ALTER TABLE "patient_wallet_transactions"
  ADD COLUMN IF NOT EXISTS "payment_mode" "PaymentMode",
  ADD COLUMN IF NOT EXISTS "reason" TEXT,
  ADD COLUMN IF NOT EXISTS "created_by_name" TEXT;
