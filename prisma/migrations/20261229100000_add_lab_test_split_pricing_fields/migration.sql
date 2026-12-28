-- Master Data › Add/Edit Test › Pricing: Walk-in / B2B prices and Allow Partial Billing.
--
-- Purely additive. The existing `franchise_price` and `emergency_price` columns keep
-- their values and are now shown as "Franchisee Price – Walk-in" and
-- "Emergency Price – Walk-in"; Emergency Pricing keeps billing `emergency_price`.
-- The new columns are stored and shown only: no billing or calculation reads them.
-- Existing rows get 0 / false.

ALTER TABLE "lab_test"
  ADD COLUMN "franchise_price_b2b" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "emergency_price_b2b" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "is_allow_partial_billing" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "branch_lab_tests"
  ADD COLUMN "franchise_price_b2b" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "emergency_price_b2b" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "is_allow_partial_billing" BOOLEAN NOT NULL DEFAULT false;
