-- Sample Names and Sample Types become a managed, tenant-wide list (Accession Settings).
-- The standard names every new tenant starts with live in `lab_meta_codes`, so they need their own dictionary type.
-- On its own because PostgreSQL cannot use a new enum value in the transaction that adds it; the next migration does.
ALTER TYPE "LabMetaCodeType" ADD VALUE IF NOT EXISTS 'SAMPLE_NAME';
