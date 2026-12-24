-- Lab-test metadata dictionary (dropdown option lists for the Master Data editor),
-- ported from the legacy EzHealthTrack `lab_master_codes` table. PLATFORM-LEVEL
-- reference data (CLAUDE.md §4.6 exception): one global table, NO tenant_id and
-- NO Row-Level Security policy — every tenant reads the same generic lab-industry
-- standards. `(type, code)` is globally unique so the seed can upsert idempotently.

-- CreateEnum
CREATE TYPE "LabMetaCodeType" AS ENUM ('METHOD', 'RESULT_UNIT', 'SAMPLE_TYPE', 'RESULT_VALUE', 'GENDER', 'GENDER_OPTION', 'AGE_RANGE_UNIT', 'AGE_RANGE_OPTION', 'RANGE_OPTION', 'COMPLETION_TIME_UNIT');

-- CreateTable
CREATE TABLE "lab_meta_codes" (
    "id" TEXT NOT NULL,
    "type" "LabMetaCodeType" NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "code_type" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "legacy_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "lab_meta_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lab_meta_codes_type_idx" ON "lab_meta_codes"("type");

-- CreateIndex
CREATE INDEX "lab_meta_codes_legacy_id_idx" ON "lab_meta_codes"("legacy_id");

-- CreateIndex
CREATE INDEX "lab_meta_codes_deleted_at_idx" ON "lab_meta_codes"("deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "lab_meta_codes_type_code_key" ON "lab_meta_codes"("type", "code");
