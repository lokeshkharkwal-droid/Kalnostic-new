-- SiteAdmin "Import from Legacy Data" job table (platform-level, no RLS).
-- Idempotent so it can be applied out of band via `prisma db execute`.

DO $$ BEGIN
  CREATE TYPE "LegacyImportJobStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'INTERRUPTED');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS "legacy_import_jobs" (
    "id" TEXT NOT NULL,
    "target_tenant_id" TEXT NOT NULL,
    "legacy_tenant_id" INTEGER NOT NULL,
    "status" "LegacyImportJobStatus" NOT NULL DEFAULT 'RUNNING',
    "progress" JSONB NOT NULL,
    "result" JSONB,
    "error" JSONB,
    "started_by" TEXT,
    "runner" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "legacy_import_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "legacy_import_jobs_target_tenant_id_created_at_idx" ON "legacy_import_jobs"("target_tenant_id", "created_at");
CREATE INDEX IF NOT EXISTS "legacy_import_jobs_status_idx" ON "legacy_import_jobs"("status");
