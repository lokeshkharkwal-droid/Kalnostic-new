-- Sample Names and Sample Types: one tenant-wide list, managed in Business Admin -> Business Settings -> Accession Settings.
--
-- Before: free text on every lab test, offered from a list written in the frontend code (copied in the backend). Nothing
-- stopped duplicates and nothing linked a lab test or a collected sample to an entry. After: `sample_master_entries` is the
-- single source, and lab tests and order samples point at the entry they use.
--
-- Data rules:
--   * The standard names / types (the lists that were in the code) go into `lab_meta_codes`; every tenant gets a copy, enabled.
--   * A value a lab test uses that is not on that list is added enabled. A value found only on orders is added DISABLED (it was
--     never offered in the dropdown), so it can be seen, merged and checked.
--   * Values that differ only in capitals, spacing or punctuation are one entry. On live lab tests they take one spelling.
--   * The text on `order_samples` is NEVER changed: it is what was printed on the tube and on the report. Only the link is added.

-- CreateEnum
CREATE TYPE "SampleMasterKind" AS ENUM ('SAMPLE_NAME', 'SAMPLE_TYPE');

-- CreateTable
CREATE TABLE "sample_master_entries" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "kind" "SampleMasterKind" NOT NULL,
    "name" TEXT NOT NULL,
    "normalized_key" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" TEXT,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "sample_master_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sample_master_entries_tenant_id_kind_idx" ON "sample_master_entries"("tenant_id", "kind");
CREATE INDEX "sample_master_entries_deleted_at_idx" ON "sample_master_entries"("deleted_at");

-- AlterTable (`lab_test_samples.sample_name_id` already exists; it was never used)
ALTER TABLE "lab_test_samples" ADD COLUMN "sample_type_id" TEXT;
ALTER TABLE "order_samples" ADD COLUMN "sample_name_id" TEXT,
ADD COLUMN "sample_type_id" TEXT,
ADD COLUMN "sample_reassigned_at" TIMESTAMP(3);
ALTER TABLE "lab_reports" ADD COLUMN "rerun_required_at" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "lab_test_samples_sample_name_id_idx" ON "lab_test_samples"("sample_name_id");
CREATE INDEX "lab_test_samples_sample_type_id_idx" ON "lab_test_samples"("sample_type_id");
CREATE INDEX "order_samples_sample_name_id_idx" ON "order_samples"("sample_name_id");
CREATE INDEX "order_samples_sample_type_id_idx" ON "order_samples"("sample_type_id");

-- FORCE RLS also hides rows from the table owner, so a non-superuser migration role would silently link nothing. Lift it for
-- the data step; it is restored below.
ALTER TABLE "lab_test" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "lab_test_samples" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "branch_lab_tests" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "order_samples" NO FORCE ROW LEVEL SECURITY;

-- The key two values are compared by: lower case, every run of ASCII punctuation / spaces as one space. The same rule as
-- `sampleKey()` in src/modules/sample-master/sample-key.util.ts; keep the two in step.
CREATE FUNCTION pg_temp.sample_key(v TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $fn$
  SELECT btrim(regexp_replace(lower(v), '[\s\u00a0!-/:-@\[-`{-~]+', ' ', 'g'))
$fn$;

-- == The standard list (platform-level; copied to every new tenant) ==========================================================
INSERT INTO "lab_meta_codes" ("id", "type", "code", "label", "code_type", "sort_order", "is_active", "created_at", "updated_at") VALUES
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_AFB_STAINED_SMEAR_SLIDE', 'AFB-Stained Smear Slide', 'STANDARD', 1, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_AMNIOTIC_FLUID', 'Amniotic Fluid', 'STANDARD', 2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_AQUEOUS_HUMOR', 'Aqueous Humor', 'STANDARD', 3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_ASCITIC_FLUID', 'Ascitic Fluid', 'STANDARD', 4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BACTERIAL_ISOLATE', 'Bacterial Isolate', 'STANDARD', 5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BAL_FLUID', 'BAL Fluid', 'STANDARD', 6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BILE', 'Bile', 'STANDARD', 7, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BILE_DUCT_CALCULUS', 'Bile Duct Calculus', 'STANDARD', 8, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BODY_FLUID_UNSPECIFIED', 'Body Fluid - Unspecified', 'STANDARD', 9, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BONE_MARROW_ASPIRATE', 'Bone Marrow Aspirate', 'STANDARD', 10, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_BRONCHIAL_WASHING', 'Bronchial Washing', 'STANDARD', 11, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CAPILLARY_WHOLE_BLOOD_FINGER_PRICK', 'Capillary Whole Blood (Finger Prick)', 'STANDARD', 12, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CATHETER_TIP', 'Catheter Tip', 'STANDARD', 13, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CELL_BLOCK', 'Cell Block', 'STANDARD', 14, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CHORIONIC_VILLUS_TISSUE', 'Chorionic Villus Tissue', 'STANDARD', 15, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CLINICAL_SPECIMEN_MISCELLANEOUS', 'Clinical Specimen - Miscellaneous', 'STANDARD', 16, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CONVENTIONAL_PAP_SMEAR_SLIDE', 'Conventional Pap Smear Slide', 'STANDARD', 17, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CORD_BLOOD', 'Cord Blood', 'STANDARD', 18, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CORE_NEEDLE_BIOPSY', 'Core Needle Biopsy', 'STANDARD', 19, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CSF', 'CSF', 'STANDARD', 20, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CULTURE_ISOLATE_PURE_CULTURE', 'Culture Isolate / Pure Culture', 'STANDARD', 21, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CYST_FLUID', 'Cyst Fluid', 'STANDARD', 22, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_CYTOLOGY_SLIDE', 'Cytology Slide', 'STANDARD', 23, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_DRAIN_FLUID', 'Drain Fluid', 'STANDARD', 24, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_ENTEROLITH', 'Enterolith', 'STANDARD', 25, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_EXHALED_BREATH', 'Exhaled Breath', 'STANDARD', 26, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_EYE_SWAB', 'Eye Swab', 'STANDARD', 27, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_FNAC_ASPIRATE', 'FNAC Aspirate', 'STANDARD', 28, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_FNAC_SMEAR_SLIDE', 'FNAC Smear Slide', 'STANDARD', 29, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_FROZEN_SECTION_SLIDE', 'Frozen Section Slide', 'STANDARD', 30, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_FUNGAL_ISOLATE', 'Fungal Isolate', 'STANDARD', 31, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_GALLBLADDER_CALCULUS', 'Gallbladder Calculus', 'STANDARD', 32, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_GASTRIC_ASPIRATE', 'Gastric Aspirate', 'STANDARD', 33, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_GRAM_STAINED_SMEAR_SLIDE', 'Gram-Stained Smear Slide', 'STANDARD', 34, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_H_E_STAINED_TISSUE_SECTION_SLIDE', 'H&E-Stained Tissue Section Slide', 'STANDARD', 35, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_HAIR', 'Hair', 'STANDARD', 36, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_HEEL_PRICK_BLOOD', 'Heel Prick Blood', 'STANDARD', 37, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_HEMODIALYSIS_FLUID', 'Hemodialysis Fluid', 'STANDARD', 38, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_HISTOPATHOLOGY_SLIDE', 'Histopathology Slide', 'STANDARD', 39, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_KOH_PREPARATION_SLIDE', 'KOH Preparation Slide', 'STANDARD', 40, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_LIQUID_BASED_CYTOLOGY_LBC_SLIDE', 'Liquid-Based Cytology (LBC) Slide', 'STANDARD', 41, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_MALARIA_BLOOD_SMEAR_SLIDE', 'Malaria Blood Smear Slide', 'STANDARD', 42, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_NAIL_CLIPPINGS', 'Nail Clippings', 'STANDARD', 43, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_NAIL_SCRAPINGS', 'Nail Scrapings', 'STANDARD', 44, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_NASOPHARYNGEAL_SWAB', 'Nasopharyngeal Swab', 'STANDARD', 45, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_ORO_AND_NASOPHARYNGEAL_SWAB', 'Oro and Nasopharyngeal Swab', 'STANDARD', 46, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_OROPHARYNGEAL_SWAB', 'Oropharyngeal Swab', 'STANDARD', 47, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PANCREATIC_DUCT_CALCULUS', 'Pancreatic Duct Calculus', 'STANDARD', 48, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PARAFFIN_TISSUE_BLOCK_FFPE_BLOCK', 'Paraffin Tissue Block (FFPE Block)', 'STANDARD', 49, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PELVIC_WASHING', 'Pelvic Washing', 'STANDARD', 50, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PERICARDIAL_FLUID', 'Pericardial Fluid', 'STANDARD', 51, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PERIPHERAL_BLOOD_SMEAR_SLIDE', 'Peripheral Blood Smear Slide', 'STANDARD', 52, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PERITONEAL_DIALYSIS_EFFLUENT', 'Peritoneal Dialysis Effluent', 'STANDARD', 53, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PERITONEAL_WASHING', 'Peritoneal Washing', 'STANDARD', 54, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_3_2_SODIUM_CITRATE', 'Plasma-3.2% Sodium Citrate', 'STANDARD', 55, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_EDTA', 'Plasma-EDTA', 'STANDARD', 56, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_1ST_HR_GTT', 'Plasma-Fluoride-1st Hr GTT', 'STANDARD', 57, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_2ND_HR_GTT', 'Plasma-Fluoride-2nd Hr GTT', 'STANDARD', 58, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_3RD_HR_GTT', 'Plasma-Fluoride-3rd Hr GTT', 'STANDARD', 59, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_F', 'Plasma-Fluoride-F', 'STANDARD', 60, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_GCT', 'Plasma-Fluoride-GCT', 'STANDARD', 61, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_PP', 'Plasma-Fluoride-PP', 'STANDARD', 62, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_FLUORIDE_R', 'Plasma-Fluoride-R', 'STANDARD', 63, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLASMA_SODIUM_HEPARIN', 'Plasma-Sodium Heparin', 'STANDARD', 64, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLEURAL_FLUID', 'Pleural Fluid', 'STANDARD', 65, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PLUCKED_HAIR', 'Plucked Hair', 'STANDARD', 66, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PROSTATIC_CALCULUS', 'Prostatic Calculus', 'STANDARD', 67, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_PUS_ABSCESS_ASPIRATE', 'Pus / Abscess Aspirate', 'STANDARD', 68, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_REFERENCE_MICROBIAL_STRAIN', 'Reference Microbial Strain', 'STANDARD', 69, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_RENAL_BIOPSY_ELECTRON_MICROSCOPY_GLUTARALDEHYDE', 'Renal Biopsy (Electron Microscopy - Glutaraldehyde)', 'STANDARD', 70, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_RENAL_BIOPSY_IMMUNOFLUORESCENCE_ZEUS_MICHEL_S', 'Renal Biopsy (Immunofluorescence - ZEUS/Michel''s)', 'STANDARD', 71, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_RENAL_BIOPSY_LIGHT_MICROSCOPY_FORMALIN_MICHEL_S', 'Renal Biopsy (Light Microscopy - Formalin/Michel''s)', 'STANDARD', 72, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_RENAL_CALCULUS', 'Renal Calculus', 'STANDARD', 73, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_RESEARCH_MICROBIAL_STRAIN', 'Research Microbial Strain', 'STANDARD', 74, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_RETICULOCYTE_SMEAR_SLIDE', 'Reticulocyte Smear Slide', 'STANDARD', 75, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SALIVA', 'Saliva', 'STANDARD', 76, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SALIVARY_CALCULUS', 'Salivary Calculus', 'STANDARD', 77, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SEMEN', 'Semen', 'STANDARD', 78, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SEMEN_SMEAR_SLIDE', 'Semen Smear Slide', 'STANDARD', 79, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SEROMA_FLUID', 'Seroma Fluid', 'STANDARD', 80, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SERUM_GEL', 'Serum-Gel', 'STANDARD', 81, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SERUM_PLAIN', 'Serum-Plain', 'STANDARD', 82, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SKIN_BIOPSY', 'Skin Biopsy', 'STANDARD', 83, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SKIN_SCRAPING', 'Skin Scraping', 'STANDARD', 84, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SKIN_SMEAR', 'Skin Smear', 'STANDARD', 85, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SKIN_SWAB', 'Skin Swab', 'STANDARD', 86, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SLIT_SKIN_SMEAR', 'Slit-Skin Smear', 'STANDARD', 87, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SMEAR', 'Smear', 'STANDARD', 88, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SPECIAL_STAINED_TISSUE_SECTION_SLIDE', 'Special-Stained Tissue Section Slide', 'STANDARD', 89, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SPUTUM', 'Sputum', 'STANDARD', 90, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_STOOL', 'Stool', 'STANDARD', 91, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SWAB_DRY_PLAIN', 'Swab-Dry / Plain', 'STANDARD', 92, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SWAB_TRANSPORT_MEDIUM_AMIES_STUART', 'Swab-Transport Medium (Amies/Stuart)', 'STANDARD', 93, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SWAB_VTM_VIRAL', 'Swab-VTM (Viral)', 'STANDARD', 94, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SWEAT', 'Sweat', 'STANDARD', 95, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_SYNOVIAL_FLUID', 'Synovial Fluid', 'STANDARD', 96, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_TISSUE_ASPIRATE_UNSPECIFIED', 'Tissue / Aspirate - Unspecified', 'STANDARD', 97, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_TISSUE_FIXED_10_NBF', 'Tissue-Fixed (10% NBF)', 'STANDARD', 98, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_TISSUE_UNFIXED_FRESH_SALINE', 'Tissue-Unfixed (Fresh/Saline)', 'STANDARD', 99, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_TONSILLOLITH', 'Tonsillolith', 'STANDARD', 100, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_UNSTAINED_TISSUE_SECTION_SLIDE', 'Unstained Tissue Section Slide', 'STANDARD', 101, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URETERIC_CALCULUS', 'Ureteric Calculus', 'STANDARD', 102, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URETHRAL_CALCULUS', 'Urethral Calculus', 'STANDARD', 103, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URETHRAL_SWAB', 'Urethral Swab', 'STANDARD', 104, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_24HR_ACETIC_ACID', 'Urine-24Hr (Acetic Acid)', 'STANDARD', 105, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_24HR_BORIC_ACID', 'Urine-24Hr (Boric Acid)', 'STANDARD', 106, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_24HR_DIAZOLIDINYL_UREA', 'Urine-24Hr (Diazolidinyl Urea)', 'STANDARD', 107, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_24HR_HCL', 'Urine-24Hr (HCl)', 'STANDARD', 108, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_24HR_NO_PRESERVATIVE', 'Urine-24Hr (No Preservative)', 'STANDARD', 109, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_24HR_SODIUM_CARBONATE', 'Urine-24Hr (Sodium Carbonate)', 'STANDARD', 110, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_URINE_RANDOM_NO_PRESERVATIVE', 'Urine-Random (No Preservative)', 'STANDARD', 111, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_VAGINAL_SWAB', 'Vaginal Swab', 'STANDARD', 112, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_VESICAL_CALCULUS', 'Vesical Calculus', 'STANDARD', 113, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_VITREOUS_FLUID', 'Vitreous Fluid', 'STANDARD', 114, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_3_2_SODIUM_CITRATE', 'WB-3.2% Sodium Citrate', 'STANDARD', 115, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_3_8_SODIUM_CITRATE_ESR', 'WB-3.8% Sodium Citrate (ESR)', 'STANDARD', 116, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_CULTURE_AEROBIC', 'WB-Culture Aerobic', 'STANDARD', 117, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_CULTURE_ANAEROBIC', 'WB-Culture Anaerobic', 'STANDARD', 118, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_CULTURE_PEDIATRIC', 'WB-Culture Pediatric', 'STANDARD', 119, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_EDTA', 'WB-EDTA', 'STANDARD', 120, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_LITHIUM_HEPARIN', 'WB-Lithium Heparin', 'STANDARD', 121, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WB_SODIUM_HEPARIN', 'WB-Sodium Heparin', 'STANDARD', 122, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WET_MOUNT_SLIDE', 'Wet Mount Slide', 'STANDARD', 123, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WOUND_EXUDATE', 'Wound Exudate', 'STANDARD', 124, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_WOUND_SWAB', 'Wound Swab', 'STANDARD', 125, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_NAME', 'STD_YEAST_ISOLATE', 'Yeast Isolate', 'STANDARD', 126, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_WHOLE_BLOOD', 'Whole Blood', 'STANDARD', 1, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SERUM', 'Serum', 'STANDARD', 2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_PLASMA', 'Plasma', 'STANDARD', 3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_URINE', 'Urine', 'STANDARD', 4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_STOOL', 'Stool', 'STANDARD', 5, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SPUTUM', 'Sputum', 'STANDARD', 6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SALIVA', 'Saliva', 'STANDARD', 7, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SWEAT', 'Sweat', 'STANDARD', 8, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_BREATH', 'Breath', 'STANDARD', 9, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SWAB', 'Swab', 'STANDARD', 10, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_BODY_FLUID', 'Body Fluid', 'STANDARD', 11, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_PUS', 'Pus', 'STANDARD', 12, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SEMEN', 'Semen', 'STANDARD', 13, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_TISSUE', 'Tissue', 'STANDARD', 14, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SMEAR', 'Smear', 'STANDARD', 15, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_BONE_MARROW', 'Bone Marrow', 'STANDARD', 16, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_SKIN', 'Skin', 'STANDARD', 17, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_HAIR', 'Hair', 'STANDARD', 18, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_NAIL', 'Nail', 'STANDARD', 19, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_DRIED_BLOOD_SPOT', 'Dried Blood Spot', 'STANDARD', 20, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_CLINICAL_SPECIMEN', 'Clinical Specimen', 'STANDARD', 21, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_CULTURE_MEDIUM_ISOLATE', 'Culture Medium / Isolate', 'STANDARD', 22, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'SAMPLE_TYPE', 'STD_DRIED_BLOOD_SPOT_DBS', 'Dried Blood Spot (DBS)', 'STANDARD', 23, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("type", "code") DO NOTHING;

-- == Every value in use, per tenant ===========================================================================================
-- rank 1: on a live lab test, or in the snapshot of a list test whose Master Data test is gone (then the snapshot is what a new
-- order reads). rank 2: only on an order.
CREATE TEMP TABLE sample_values AS
SELECT tenant_id, kind, btrim(value) AS value, pg_temp.sample_key(value) AS key, rank, count(*) AS uses
FROM (
  SELECT s.tenant_id, v.kind, v.value, 1 AS rank
  FROM "lab_test_samples" s
  JOIN "lab_test" t ON t.id = s.lab_test_id AND t.deleted_at IS NULL
  CROSS JOIN LATERAL (VALUES ('SAMPLE_NAME', s.sample_name), ('SAMPLE_TYPE', s.sample_type)) AS v(kind, value)
  WHERE s.deleted_at IS NULL AND s.tenant_id IS NOT NULL
  UNION ALL
  SELECT b.tenant_id, v.kind, v.value, 1
  FROM "branch_lab_tests" b
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(b.config_snapshot -> 'samples') = 'array' THEN b.config_snapshot -> 'samples' ELSE '[]'::jsonb END
  ) AS e(sample)
  CROSS JOIN LATERAL (VALUES ('SAMPLE_NAME', e.sample ->> 'sampleName'), ('SAMPLE_TYPE', e.sample ->> 'sampleType')) AS v(kind, value)
  WHERE b.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "lab_test_samples" s
      WHERE s.lab_test_id = b.source_lab_test_id AND s.tenant_id = b.tenant_id AND s.deleted_at IS NULL
    )
  UNION ALL
  SELECT o.tenant_id, v.kind, v.value, 2
  FROM "order_samples" o
  CROSS JOIN LATERAL (VALUES ('SAMPLE_NAME', o.sample_name), ('SAMPLE_TYPE', o.sample_type)) AS v(kind, value)
) AS used
WHERE value IS NOT NULL AND pg_temp.sample_key(value) <> ''
GROUP BY tenant_id, kind, btrim(value), pg_temp.sample_key(value), rank;

-- == Fill the lists ===========================================================================================================
INSERT INTO "sample_master_entries" ("id", "tenant_id", "kind", "name", "normalized_key", "is_active", "updated_at")
SELECT gen_random_uuid()::text, t.id, m.type::text::"SampleMasterKind", m.label, pg_temp.sample_key(m.label), true, CURRENT_TIMESTAMP
FROM "tenants" t
CROSS JOIN "lab_meta_codes" m
WHERE m.code_type = 'STANDARD' AND m.type::text IN ('SAMPLE_NAME', 'SAMPLE_TYPE');

-- Values that are not standard: the most used spelling names the entry. Used by a test = enabled, only on orders = disabled.
INSERT INTO "sample_master_entries" ("id", "tenant_id", "kind", "name", "normalized_key", "is_active", "updated_at")
SELECT gen_random_uuid()::text, d.tenant_id, d.kind::"SampleMasterKind", d.value, d.key, d.rank = 1, CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON (tenant_id, kind, key) tenant_id, kind, key, value, rank
  FROM sample_values
  ORDER BY tenant_id, kind, key, rank, uses DESC, value
) AS d
WHERE NOT EXISTS (
  SELECT 1 FROM "sample_master_entries" e
  WHERE e.tenant_id = d.tenant_id AND e.kind::text = d.kind AND e.normalized_key = d.key
);

-- The database itself refuses a second entry with the same key.
CREATE UNIQUE INDEX "sample_master_entries_key_active_unique"
  ON "sample_master_entries" ("tenant_id", "kind", "normalized_key") WHERE "deleted_at" IS NULL;

-- == Link lab tests and order samples =========================================================================================
UPDATE "lab_test_samples" SET sample_name_id = NULL WHERE sample_name_id IS NOT NULL;

UPDATE "lab_test_samples" s SET sample_name_id = e.id
FROM "sample_master_entries" e
WHERE e.tenant_id = s.tenant_id AND e.kind = 'SAMPLE_NAME' AND e.normalized_key = pg_temp.sample_key(s.sample_name);

UPDATE "lab_test_samples" s SET sample_type_id = e.id
FROM "sample_master_entries" e
WHERE e.tenant_id = s.tenant_id AND e.kind = 'SAMPLE_TYPE' AND e.normalized_key = pg_temp.sample_key(s.sample_type);

-- One spelling per entry on live lab tests (spelling variants only; the entry is the same).
UPDATE "lab_test_samples" s SET sample_name = e.name
FROM "sample_master_entries" e
WHERE e.id = s.sample_name_id AND s.deleted_at IS NULL AND s.sample_name IS DISTINCT FROM e.name;

UPDATE "lab_test_samples" s SET sample_type = e.name
FROM "sample_master_entries" e
WHERE e.id = s.sample_type_id AND s.deleted_at IS NULL AND s.sample_type IS DISTINCT FROM e.name;

UPDATE "order_samples" o SET sample_name_id = e.id
FROM "sample_master_entries" e
WHERE e.tenant_id = o.tenant_id AND e.kind = 'SAMPLE_NAME' AND e.normalized_key = pg_temp.sample_key(o.sample_name);

UPDATE "order_samples" o SET sample_type_id = e.id
FROM "sample_master_entries" e
WHERE e.tenant_id = o.tenant_id AND e.kind = 'SAMPLE_TYPE' AND e.normalized_key = pg_temp.sample_key(o.sample_type);

-- == Check ====================================================================================================================
-- Every value with a letter or digit must now be linked; otherwise abort and change nothing.
DO $check$
DECLARE missed BIGINT;
BEGIN
  SELECT
    (SELECT count(*) FROM "lab_test_samples" s JOIN "lab_test" t ON t.id = s.lab_test_id AND t.deleted_at IS NULL
      WHERE s.deleted_at IS NULL AND s.tenant_id IS NOT NULL
        AND ((pg_temp.sample_key(s.sample_name) <> '' AND s.sample_name_id IS NULL)
          OR (pg_temp.sample_key(s.sample_type) <> '' AND s.sample_type_id IS NULL)))
    + (SELECT count(*) FROM "order_samples" o
      WHERE (pg_temp.sample_key(o.sample_name) <> '' AND o.sample_name_id IS NULL)
         OR (pg_temp.sample_key(o.sample_type) <> '' AND o.sample_type_id IS NULL))
  INTO missed;
  IF missed > 0 THEN
    RAISE EXCEPTION 'sample master: % lab test / order samples were not linked to an entry', missed;
  END IF;
END
$check$;

DROP TABLE sample_values;

-- == Row-level security =======================================================================================================
ALTER TABLE "lab_test" FORCE ROW LEVEL SECURITY;
ALTER TABLE "lab_test_samples" FORCE ROW LEVEL SECURITY;
ALTER TABLE "branch_lab_tests" FORCE ROW LEVEL SECURITY;
ALTER TABLE "order_samples" FORCE ROW LEVEL SECURITY;

ALTER TABLE sample_master_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample_master_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY sample_master_entries_tenant_isolation ON sample_master_entries
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
