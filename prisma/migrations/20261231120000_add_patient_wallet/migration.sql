-- Patient Wallet module (CLAUDE.md §4.6): tenant-scoped + branch-aware prepaid
-- patient wallets with an append-only transaction ledger. Ports the legacy
-- EzHealthTrack `wallet` / `wallet_transaction` tables onto the Prisma stack.

-- AlterEnum: new audit module for patient-wallet writes.
ALTER TYPE "AuditModule" ADD VALUE IF NOT EXISTS 'PATIENT_WALLET';

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "PatientWalletTransactionType" AS ENUM ('CREDIT', 'PAYMENT', 'WITHDRAWAL', 'REFUND');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- CreateTable: patient_wallets
CREATE TABLE IF NOT EXISTS "patient_wallets" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "branch_id" TEXT,
    "patient_id" TEXT NOT NULL,
    "balance" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" TEXT,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "patient_wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable: patient_wallet_transactions
CREATE TABLE IF NOT EXISTS "patient_wallet_transactions" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "branch_id" TEXT,
    "wallet_id" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "balance" DECIMAL(12,2) NOT NULL,
    "type" "PatientWalletTransactionType" NOT NULL,
    "order_id" TEXT,
    "payment_details_id" TEXT,
    "reference" TEXT,
    "comment" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_wallet_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: patient_wallets
CREATE INDEX IF NOT EXISTS "patient_wallets_tenant_id_idx" ON "patient_wallets"("tenant_id");
CREATE INDEX IF NOT EXISTS "patient_wallets_branch_id_idx" ON "patient_wallets"("branch_id");
CREATE INDEX IF NOT EXISTS "patient_wallets_patient_id_idx" ON "patient_wallets"("patient_id");
CREATE INDEX IF NOT EXISTS "patient_wallets_deleted_at_idx" ON "patient_wallets"("deleted_at");

-- CreateIndex: patient_wallet_transactions
CREATE INDEX IF NOT EXISTS "patient_wallet_transactions_tenant_id_idx" ON "patient_wallet_transactions"("tenant_id");
CREATE INDEX IF NOT EXISTS "patient_wallet_transactions_branch_id_idx" ON "patient_wallet_transactions"("branch_id");
CREATE INDEX IF NOT EXISTS "patient_wallet_transactions_wallet_id_idx" ON "patient_wallet_transactions"("wallet_id");
CREATE INDEX IF NOT EXISTS "patient_wallet_transactions_order_id_idx" ON "patient_wallet_transactions"("order_id");

-- AddForeignKey
ALTER TABLE "patient_wallets" ADD CONSTRAINT "patient_wallets_patient_id_fkey" FOREIGN KEY ("patient_id") REFERENCES "patients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "patient_wallet_transactions" ADD CONSTRAINT "patient_wallet_transactions_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "patient_wallets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-Level Security (CLAUDE.md §4.3) — mirrors prisma/rls.sql.
ALTER TABLE "patient_wallets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "patient_wallets" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_wallets_tenant_isolation ON "patient_wallets";
CREATE POLICY patient_wallets_tenant_isolation ON "patient_wallets"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One ACTIVE wallet per patient per tenant (Prisma can't express a partial unique).
CREATE UNIQUE INDEX IF NOT EXISTS patient_wallets_tenant_patient_active_unique
  ON "patient_wallets" (tenant_id, patient_id) WHERE deleted_at IS NULL;

ALTER TABLE "patient_wallet_transactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "patient_wallet_transactions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_wallet_transactions_tenant_isolation ON "patient_wallet_transactions";
CREATE POLICY patient_wallet_transactions_tenant_isolation ON "patient_wallet_transactions"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
