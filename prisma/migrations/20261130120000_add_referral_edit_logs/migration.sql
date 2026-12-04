-- Edit History Log for the referral registries (Referring Panel, Referral Doctor,
-- External Referral, Internal Referral). `referral_edit_logs` holds one append-only
-- row per saved edit (per-record version, actor, edited field keys); the four
-- junction tables link each entry to exactly one referral record with real FKs
-- (RESTRICT on the referral — referrals are only soft-deleted, so history is never
-- lost; CASCADE from the log row). Tenant-scoped (RLS below).

-- CreateTable
CREATE TABLE "referral_edit_logs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "branch_id" TEXT,
    "referral_type" "ReferralType" NOT NULL,
    "version_no" INTEGER NOT NULL,
    "changed_fields" TEXT[],
    "changed_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_edit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_panel_edit_logs" (
    "tenant_id" TEXT NOT NULL,
    "referral_panel_id" TEXT NOT NULL,
    "edit_log_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_panel_edit_logs_pkey" PRIMARY KEY ("referral_panel_id","edit_log_id")
);

-- CreateTable
CREATE TABLE "referral_doctor_edit_logs" (
    "tenant_id" TEXT NOT NULL,
    "referral_doctor_id" TEXT NOT NULL,
    "edit_log_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_doctor_edit_logs_pkey" PRIMARY KEY ("referral_doctor_id","edit_log_id")
);

-- CreateTable
CREATE TABLE "external_referral_edit_logs" (
    "tenant_id" TEXT NOT NULL,
    "external_referral_id" TEXT NOT NULL,
    "edit_log_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "external_referral_edit_logs_pkey" PRIMARY KEY ("external_referral_id","edit_log_id")
);

-- CreateTable
CREATE TABLE "internal_referral_edit_logs" (
    "tenant_id" TEXT NOT NULL,
    "internal_referral_id" TEXT NOT NULL,
    "edit_log_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "internal_referral_edit_logs_pkey" PRIMARY KEY ("internal_referral_id","edit_log_id")
);

-- CreateIndex
CREATE INDEX "referral_edit_logs_tenant_id_idx" ON "referral_edit_logs"("tenant_id");

-- CreateIndex
CREATE INDEX "referral_edit_logs_referral_type_idx" ON "referral_edit_logs"("referral_type");

-- CreateIndex
CREATE INDEX "referral_edit_logs_created_at_idx" ON "referral_edit_logs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "referral_panel_edit_logs_edit_log_id_key" ON "referral_panel_edit_logs"("edit_log_id");

-- CreateIndex
CREATE INDEX "referral_panel_edit_logs_tenant_id_idx" ON "referral_panel_edit_logs"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_doctor_edit_logs_edit_log_id_key" ON "referral_doctor_edit_logs"("edit_log_id");

-- CreateIndex
CREATE INDEX "referral_doctor_edit_logs_tenant_id_idx" ON "referral_doctor_edit_logs"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "external_referral_edit_logs_edit_log_id_key" ON "external_referral_edit_logs"("edit_log_id");

-- CreateIndex
CREATE INDEX "external_referral_edit_logs_tenant_id_idx" ON "external_referral_edit_logs"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "internal_referral_edit_logs_edit_log_id_key" ON "internal_referral_edit_logs"("edit_log_id");

-- CreateIndex
CREATE INDEX "internal_referral_edit_logs_tenant_id_idx" ON "internal_referral_edit_logs"("tenant_id");

-- AddForeignKey
ALTER TABLE "referral_panel_edit_logs" ADD CONSTRAINT "referral_panel_edit_logs_referral_panel_id_fkey" FOREIGN KEY ("referral_panel_id") REFERENCES "referral_panels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_panel_edit_logs" ADD CONSTRAINT "referral_panel_edit_logs_edit_log_id_fkey" FOREIGN KEY ("edit_log_id") REFERENCES "referral_edit_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_doctor_edit_logs" ADD CONSTRAINT "referral_doctor_edit_logs_referral_doctor_id_fkey" FOREIGN KEY ("referral_doctor_id") REFERENCES "referral_doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_doctor_edit_logs" ADD CONSTRAINT "referral_doctor_edit_logs_edit_log_id_fkey" FOREIGN KEY ("edit_log_id") REFERENCES "referral_edit_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_referral_edit_logs" ADD CONSTRAINT "external_referral_edit_logs_external_referral_id_fkey" FOREIGN KEY ("external_referral_id") REFERENCES "external_referrals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_referral_edit_logs" ADD CONSTRAINT "external_referral_edit_logs_edit_log_id_fkey" FOREIGN KEY ("edit_log_id") REFERENCES "referral_edit_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "internal_referral_edit_logs" ADD CONSTRAINT "internal_referral_edit_logs_internal_referral_id_fkey" FOREIGN KEY ("internal_referral_id") REFERENCES "internal_referrals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "internal_referral_edit_logs" ADD CONSTRAINT "internal_referral_edit_logs_edit_log_id_fkey" FOREIGN KEY ("edit_log_id") REFERENCES "referral_edit_logs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Row-Level Security (mirrors prisma/rls.sql) ──────────────────────────────────
-- Runs after 1_row_level_security so current_tenant_id() already exists.
ALTER TABLE "referral_edit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "referral_edit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_edit_logs_tenant_isolation ON "referral_edit_logs";
CREATE POLICY referral_edit_logs_tenant_isolation ON "referral_edit_logs"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE "referral_panel_edit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "referral_panel_edit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_panel_edit_logs_tenant_isolation ON "referral_panel_edit_logs";
CREATE POLICY referral_panel_edit_logs_tenant_isolation ON "referral_panel_edit_logs"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE "referral_doctor_edit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "referral_doctor_edit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_doctor_edit_logs_tenant_isolation ON "referral_doctor_edit_logs";
CREATE POLICY referral_doctor_edit_logs_tenant_isolation ON "referral_doctor_edit_logs"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE "external_referral_edit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "external_referral_edit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS external_referral_edit_logs_tenant_isolation ON "external_referral_edit_logs";
CREATE POLICY external_referral_edit_logs_tenant_isolation ON "external_referral_edit_logs"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE "internal_referral_edit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "internal_referral_edit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS internal_referral_edit_logs_tenant_isolation ON "internal_referral_edit_logs";
CREATE POLICY internal_referral_edit_logs_tenant_isolation ON "internal_referral_edit_logs"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
