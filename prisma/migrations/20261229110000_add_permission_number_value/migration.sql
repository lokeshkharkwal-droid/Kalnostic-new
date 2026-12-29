-- User Management › permission pop-ups › Miscellaneous › "Discount allowed (%)".
--
-- Purely additive. Permission rows could only hold yes/no (`allowed`); this column
-- holds the whole-number percentage (0–100) of the one permission that is a number.
-- NULL for every other permission and for all existing rows.

ALTER TABLE "branch_role_permissions" ADD COLUMN "number_value" INTEGER;

ALTER TABLE "user_branch_permissions" ADD COLUMN "number_value" INTEGER;
