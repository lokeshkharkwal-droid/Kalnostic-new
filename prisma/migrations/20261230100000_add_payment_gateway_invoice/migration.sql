-- Online payment gateway: support INVOICE-context payments.
--
-- A Finance invoice (e.g. a B2B Referring Panel's own outstanding invoice) can now
-- be paid online via PayU. The verified callback funnels the money into the invoice
-- ledger through the same path as a manual "Receive Payment". This adds the new
-- `INVOICE` context, makes `order_id` optional (null for an invoice payment), and
-- adds a logical `invoice_id` reference + index.

-- 1. New context value. `ADD VALUE` is additive and safe; the value is not used
--    within this migration, so it is valid inside Prisma's migration transaction.
ALTER TYPE "PaymentGatewayContext" ADD VALUE IF NOT EXISTS 'INVOICE';

-- 2. `order_id` is now optional — it is null for an INVOICE-context payment.
ALTER TABLE "payment_gateway_transactions" ALTER COLUMN "order_id" DROP NOT NULL;

-- 3. The Finance invoice this payment settles (INVOICE context only). Logical ref, no FK.
ALTER TABLE "payment_gateway_transactions" ADD COLUMN IF NOT EXISTS "invoice_id" TEXT;

-- 4. Lookups by invoice (callback reconcile + reporting).
CREATE INDEX IF NOT EXISTS "payment_gateway_transactions_invoice_id_idx"
  ON "payment_gateway_transactions" ("invoice_id");
