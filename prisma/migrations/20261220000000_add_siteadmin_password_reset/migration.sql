-- SiteAdmin password-reset OTP challenges. Platform-level (no tenant_id / RLS),
-- like siteadmin_users. Stores only the siteadmin id + SHA-256 hashes of the OTP
-- and the post-verification reset token. The official notification emails are
-- NEVER stored here (they live only in SITEADMIN_RESET_NOTIFY_EMAILS).

-- CreateTable
CREATE TABLE "siteadmin_password_resets" (
    "id" TEXT NOT NULL,
    "siteadmin_id" TEXT NOT NULL,
    "otp_hash" TEXT NOT NULL,
    "reset_token_hash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "is_used" BOOLEAN NOT NULL DEFAULT false,
    "verified_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "requested_ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "siteadmin_password_resets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "siteadmin_password_resets_siteadmin_id_idx" ON "siteadmin_password_resets"("siteadmin_id");

-- CreateIndex
CREATE INDEX "siteadmin_password_resets_expires_at_idx" ON "siteadmin_password_resets"("expires_at");
