-- Order Audit Trail: look up every audit row of one resource (an order) newest first.
-- CreateIndex
CREATE INDEX "audit_logs_tenant_id_resource_id_created_at_idx" ON "audit_logs"("tenant_id", "resource_id", "created_at");
