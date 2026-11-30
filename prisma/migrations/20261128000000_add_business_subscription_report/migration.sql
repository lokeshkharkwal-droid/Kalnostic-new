-- Monthly per-tenant subscription usage snapshot store (EzHealthTrack
-- `business_subscription_report` equivalent). Tenant-scoped with RLS.

CREATE TABLE "business_subscription_report" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "report_type" TEXT NOT NULL,
    "feature_code" TEXT NOT NULL,
    "feature_count" INTEGER,
    "feature_value" DECIMAL(14,2),
    "date_transaction" TIMESTAMP(3) NOT NULL,
    "date_from" TIMESTAMP(3) NOT NULL,
    "date_to" TIMESTAMP(3) NOT NULL,
    "status" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "business_subscription_report_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "business_subscription_report_tenant_id_idx" ON "business_subscription_report"("tenant_id");
CREATE INDEX "business_subscription_report_tenant_report_date_idx" ON "business_subscription_report"("tenant_id", "report_type", "date_transaction");
CREATE INDEX "business_subscription_report_deleted_at_idx" ON "business_subscription_report"("deleted_at");

-- Row-Level Security (tenant isolation), mirroring every other tenant-scoped table.
ALTER TABLE "business_subscription_report" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "business_subscription_report" FORCE ROW LEVEL SECURITY;
CREATE POLICY "business_subscription_report_tenant_isolation" ON "business_subscription_report"
    USING (tenant_id = current_tenant_id())
    WITH CHECK (tenant_id = current_tenant_id());
