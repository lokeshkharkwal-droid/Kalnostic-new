-- CR-04 v4.0 group tick box: the result groups a technician unticked on a report (left off every printed copy).
-- Every group is ticked until listed here, so existing reports print as before. The table is already under row-level
-- security (a column added to a tenant table keeps its policy).
ALTER TABLE "lab_reports" ADD COLUMN "unprinted_groups" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
