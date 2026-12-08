-- CR-04 Provisional Report, step 2 of 3: the per-test "Allow Provisional Report" flag.
--
-- Default OFF and no seed (decision F4): no existing test is switched on. The column sits
-- on `lab_test` (SiteAdmin template, tenant Master Data and the branch Master Data copy
-- are all rows of this table) and on `branch_lab_tests` (the Lab Test List snapshot, which
-- is refreshed when the Branch Admin re-imports, decision F3 option 1).
-- Additive only: existing rows get FALSE.
ALTER TABLE "lab_test" ADD COLUMN "allow_provisional_report" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "branch_lab_tests" ADD COLUMN "allow_provisional_report" BOOLEAN NOT NULL DEFAULT false;
