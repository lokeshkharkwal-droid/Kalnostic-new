-- Phone and email uniqueness per ACCOUNT TYPE (staff / patient) instead of across all people.
--
-- Why: a lab's staff member and a patient may be the same human with the same phone number
-- and email. `persons.phone/email` and `person_credentials.phone/email` were one global unique
-- index each, so the second of the two could never be registered with the number (or had to be
-- created with no number at all). The rule becomes: no two STAFF accounts share a number or
-- email, and no two PATIENT accounts share one, but one of each may.
--
-- This only LOOSENS a unique rule, so it cannot fail on existing data. Every pair of rows that
-- was unique before is still unique inside each new index. Steps:
--   1. A login kind on `person_credentials` (the credentials table has no staff/patient marker;
--      `persons` already has is_staff / is_patient). Backfilled from the person's flags, then
--      made required.
--   2. Drop the four global unique indexes.
--   3. Create the partial unique indexes (mirrored in prisma/rls.sql, which Prisma cannot express).
--   4. Plain lookup indexes, because a partial index cannot serve an unfiltered `WHERE phone = $1`
--      (login does exactly that).
--
-- Account type of a PERSON:  staff side  = is_staff OR NOT is_patient
--                            patient side = is_patient
-- (a legacy person with both flags is on both sides, so it blocks the number for both types).
-- Account type of a LOGIN ROW: its `account_kind`. A person has ONE login row; a person with
-- both flags is STAFF.
--
-- Soft-deleted rows deliberately still hold their number (the old indexes had no
-- `deleted_at` condition either): an identity removed here is never silently handed to someone else.

-- 1. CreateEnum + column + backfill
CREATE TYPE "AccountKind" AS ENUM ('STAFF', 'PATIENT');

ALTER TABLE "person_credentials" ADD COLUMN "account_kind" "AccountKind";

UPDATE "person_credentials" AS c
   SET "account_kind" = CASE
         WHEN p."is_patient" AND NOT p."is_staff" THEN 'PATIENT'::"AccountKind"
         ELSE 'STAFF'::"AccountKind"
       END
  FROM "persons" AS p
 WHERE p."id" = c."person_id";

-- A login whose person row is missing (should not exist) is treated as staff, the old default.
UPDATE "person_credentials" SET "account_kind" = 'STAFF'::"AccountKind" WHERE "account_kind" IS NULL;

ALTER TABLE "person_credentials" ALTER COLUMN "account_kind" SET NOT NULL;

-- Transitional safety net: code that predates this migration (a backend still running between
-- `migrate deploy` and its restart, or a one-off script) inserts a login WITHOUT `account_kind`,
-- which the NOT NULL above would reject. Fill it in from the person's flags exactly like the
-- backfill does. The application always sets it explicitly (the Prisma field is required), so
-- this only ever fires for old callers. Drop it in a LATER release, not this one.
CREATE OR REPLACE FUNCTION person_credentials_default_account_kind() RETURNS trigger AS $$
BEGIN
  IF NEW."account_kind" IS NULL THEN
    SELECT CASE WHEN p."is_patient" AND NOT p."is_staff" THEN 'PATIENT'::"AccountKind"
                ELSE 'STAFF'::"AccountKind" END
      INTO NEW."account_kind"
      FROM "persons" AS p
     WHERE p."id" = NEW."person_id";
    NEW."account_kind" := COALESCE(NEW."account_kind", 'STAFF'::"AccountKind");
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS person_credentials_default_account_kind ON "person_credentials";
CREATE TRIGGER person_credentials_default_account_kind
  BEFORE INSERT ON "person_credentials"
  FOR EACH ROW EXECUTE FUNCTION person_credentials_default_account_kind();

-- 2. DropIndex (the global rules)
DROP INDEX IF EXISTS "persons_phone_key";
DROP INDEX IF EXISTS "persons_email_key";
DROP INDEX IF EXISTS "person_credentials_phone_key";
DROP INDEX IF EXISTS "person_credentials_email_key";

-- 3. Partial unique indexes (mirrored in prisma/rls.sql)
CREATE UNIQUE INDEX IF NOT EXISTS persons_phone_staff_key
  ON "persons" ("phone") WHERE ("is_staff" OR NOT "is_patient");
CREATE UNIQUE INDEX IF NOT EXISTS persons_phone_patient_key
  ON "persons" ("phone") WHERE "is_patient";
CREATE UNIQUE INDEX IF NOT EXISTS persons_email_staff_key
  ON "persons" ("email") WHERE ("is_staff" OR NOT "is_patient");
CREATE UNIQUE INDEX IF NOT EXISTS persons_email_patient_key
  ON "persons" ("email") WHERE "is_patient";
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_phone_staff_key
  ON "person_credentials" ("phone") WHERE "account_kind" = 'STAFF';
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_phone_patient_key
  ON "person_credentials" ("phone") WHERE "account_kind" = 'PATIENT';
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_email_staff_key
  ON "person_credentials" ("email") WHERE "account_kind" = 'STAFF';
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_email_patient_key
  ON "person_credentials" ("email") WHERE "account_kind" = 'PATIENT';

-- 4. CreateIndex (plain lookup indexes, declared in schema.prisma)
CREATE INDEX "persons_phone_idx" ON "persons"("phone");
CREATE INDEX "persons_email_idx" ON "persons"("email");
CREATE INDEX "person_credentials_phone_idx" ON "person_credentials"("phone");
CREATE INDEX "person_credentials_email_idx" ON "person_credentials"("email");
