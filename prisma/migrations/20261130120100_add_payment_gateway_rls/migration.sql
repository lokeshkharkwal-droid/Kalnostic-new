-- Row-Level Security for the payment-gateway table (mirrors prisma/rls.sql).
-- Keeps DDL and RLS separate, following the repo's row_level_security migration
-- pattern. Applied by `migrate deploy` so a fresh server gets tenant isolation.

-- == payment_gateway_transactions ==============================================
ALTER TABLE "payment_gateway_transactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment_gateway_transactions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payment_gateway_transactions_tenant_isolation" ON "payment_gateway_transactions";
CREATE POLICY "payment_gateway_transactions_tenant_isolation" ON "payment_gateway_transactions"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- The merchant txn id (the gateway `txnid` + callback idempotency key) is unique
-- across ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS "payment_gateway_transactions_merchant_txn_active_unique"
  ON "payment_gateway_transactions" (merchant_txn_id) WHERE deleted_at IS NULL;
