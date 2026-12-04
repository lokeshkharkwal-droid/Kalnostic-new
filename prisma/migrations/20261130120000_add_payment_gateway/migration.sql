-- AlterEnum
ALTER TYPE "PaymentMode" ADD VALUE 'ONLINE';

-- CreateEnum
CREATE TYPE "PaymentGatewayProvider" AS ENUM ('PAYU');

-- CreateEnum
CREATE TYPE "PaymentGatewayTxnStatus" AS ENUM ('INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentGatewayContext" AS ENUM ('PUBLIC', 'STAFF', 'PATIENT_PORTAL');

-- CreateTable
CREATE TABLE "payment_gateway_transactions" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "branch_id" TEXT,
    "order_id" TEXT NOT NULL,
    "provider" "PaymentGatewayProvider" NOT NULL,
    "context" "PaymentGatewayContext" NOT NULL DEFAULT 'PUBLIC',
    "status" "PaymentGatewayTxnStatus" NOT NULL DEFAULT 'INITIATED',
    "amount" DECIMAL(12,2) NOT NULL,
    "merchant_txn_id" TEXT NOT NULL,
    "provider_payment_id" TEXT,
    "provider_reference" TEXT,
    "request_hash" TEXT,
    "response_raw" JSONB,
    "payment_details_id" TEXT,
    "failure_reason" TEXT,
    "initiated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "payment_gateway_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_gateway_transactions_tenant_id_idx" ON "payment_gateway_transactions"("tenant_id");

-- CreateIndex
CREATE INDEX "payment_gateway_transactions_branch_id_idx" ON "payment_gateway_transactions"("branch_id");

-- CreateIndex
CREATE INDEX "payment_gateway_transactions_order_id_idx" ON "payment_gateway_transactions"("order_id");

-- CreateIndex
CREATE INDEX "payment_gateway_transactions_status_idx" ON "payment_gateway_transactions"("status");

-- CreateIndex
CREATE INDEX "payment_gateway_transactions_merchant_txn_id_idx" ON "payment_gateway_transactions"("merchant_txn_id");

-- CreateIndex
CREATE INDEX "payment_gateway_transactions_deleted_at_idx" ON "payment_gateway_transactions"("deleted_at");
