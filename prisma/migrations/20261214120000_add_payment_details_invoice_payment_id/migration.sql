-- Invoice receipts now settle the orders inside the invoice.
--
-- When money is received on a finance invoice, the system writes a payment row on each
-- order that the money covers (oldest order first), so the order's bill status, balance and
-- the Outstanding / Collection reports follow the invoice. This column marks those rows:
-- it points at the invoice receipt (`invoice_payments.id`) the row came from. It is NULL on
-- every ordinary payment, so existing data is unchanged and nothing needs a backfill here
-- (a separate dry-run script, `backfill:invoice-allocations`, settles invoices paid earlier).
--
-- `payment_details` already has its tenant row-level-security policy; adding a column does
-- not change it. The foreign key is RESTRICT: receipts are soft-deleted / reverted, never
-- removed, and a marked row must never silently turn into an ordinary (cash) payment.

-- AlterTable
ALTER TABLE "payment_details" ADD COLUMN "invoice_payment_id" TEXT;

-- CreateIndex
CREATE INDEX "payment_details_invoice_payment_id_idx" ON "payment_details"("invoice_payment_id");

-- AddForeignKey
ALTER TABLE "payment_details" ADD CONSTRAINT "payment_details_invoice_payment_id_fkey" FOREIGN KEY ("invoice_payment_id") REFERENCES "invoice_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
