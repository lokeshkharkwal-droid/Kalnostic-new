-- Row-Level Security policies for tenant-scoped tables (CLAUDE.md §4.3).
--
-- SOURCE OF TRUTH for RLS. This file is (re)applied idempotently during local
-- `prisma db push` development. For DEPLOYMENT it is also snapshotted into the
-- `1_row_level_security` migration, so `prisma migrate deploy` applies it
-- automatically after the schema baseline — a fresh server needs no separate
-- step. When this file changes, add a NEW migration that re-runs the full,
-- updated file (see prisma/migrations/README.md).
--
-- To apply it directly against an already-migrated database:
--   psql "$DATABASE_URL" -f prisma/rls.sql
--
-- The application sets the current tenant per request via
-- `set_config('app.current_tenant_id', <uuid>, true)` inside a transaction
-- (see PrismaService.withTenant). Each policy restricts rows to that tenant.
--
-- NOTE: the DB role used by the app must NOT have the BYPASSRLS attribute and
-- must NOT be the table owner (owners bypass RLS by default). Create a dedicated
-- least-privilege role for the application connection.

-- Helper: read the current tenant from the session, NULL if unset.
--
-- Returns TEXT (not uuid): tenant_id columns are Prisma `String` → Postgres
-- `text` (the schema does not use `@db.Uuid`), so the policies compare
-- `tenant_id = current_tenant_id()` as text = text. `DROP ... CASCADE` is
-- required because Postgres can't change a function's return type in-place;
-- the policies it drops are all re-created below, so the script stays idempotent.
DROP FUNCTION IF EXISTS current_tenant_id() CASCADE;
CREATE FUNCTION current_tenant_id() RETURNS text AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '');
$$ LANGUAGE sql STABLE;

-- ── branches ──────────────────────────────────────────────────────────────────
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE branches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branches_tenant_isolation ON branches;
CREATE POLICY branches_tenant_isolation ON branches
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant uniqueness for branch name + code, among ACTIVE rows only
-- (partial index on deleted_at IS NULL), so a name/code freed by a soft-delete
-- can be reused. `code` is system-generated & immutable; `name` is user-set.
-- Prisma can't express partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS branches_tenant_code_active_unique
  ON branches (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branches_tenant_name_active_unique
  ON branches (tenant_id, name) WHERE deleted_at IS NULL;
-- Per-tenant uniqueness for the legacy EzHealthTrack BUSINESS_ID, among ACTIVE
-- rows with a legacy id set, so the data migration is idempotent (a re-run finds
-- the existing branch instead of duplicating it).
CREATE UNIQUE INDEX IF NOT EXISTS branches_tenant_legacy_id_active_unique
  ON branches (tenant_id, legacy_branch_id) WHERE deleted_at IS NULL AND legacy_branch_id IS NOT NULL;

-- ── tenant_main_branch ──────────────────────────────────────────────────────────
ALTER TABLE tenant_main_branch ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_main_branch FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tmb_tenant_isolation ON tenant_main_branch;
CREATE POLICY tmb_tenant_isolation ON tenant_main_branch
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── schedules ─────────────────────────────────────────────────────────────────
ALTER TABLE schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE schedules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS schedules_tenant_isolation ON schedules;
CREATE POLICY schedules_tenant_isolation ON schedules
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── branch_settings ───────────────────────────────────────────────────────────
ALTER TABLE branch_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_settings_tenant_isolation ON branch_settings;
CREATE POLICY branch_settings_tenant_isolation ON branch_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── auth_roles ──────────────────────────────────────────────────────────────────
-- Tenant rows are custom roles isolated by tenant_id; system roles (tenant_id
-- NULL) are seeded, shared, and readable by every tenant (writable only by a
-- GUC-less connection, e.g. the seed), mirroring the departments/lab_test
-- template pattern. This policy is strictly more permissive than
-- user_branch_profiles below (it also allows NULL-tenant reads), so a profile's
-- role relation always resolves wherever the profile itself is visible.
ALTER TABLE auth_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_roles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS auth_roles_tenant_isolation ON auth_roles;
CREATE POLICY auth_roles_tenant_isolation ON auth_roles
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- Custom roles: key/name unique per tenant among ACTIVE rows (a key/name freed
-- by a soft-delete can be reused). Prisma can't express partial unique indexes.
CREATE UNIQUE INDEX IF NOT EXISTS auth_roles_tenant_key_active_unique
  ON auth_roles (tenant_id, key)
  WHERE deleted_at IS NULL AND tenant_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS auth_roles_tenant_name_active_unique
  ON auth_roles (tenant_id, name)
  WHERE deleted_at IS NULL AND tenant_id IS NOT NULL;

-- System roles have tenant_id NULL; Postgres treats NULLs as distinct, so the
-- per-tenant indexes above don't constrain them. These enforce global
-- uniqueness of key / name across ACTIVE system rows.
CREATE UNIQUE INDEX IF NOT EXISTS auth_roles_system_key_active_unique
  ON auth_roles (key) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS auth_roles_system_name_active_unique
  ON auth_roles (name) WHERE deleted_at IS NULL AND tenant_id IS NULL;

-- ── user_branch_profiles ────────────────────────────────────────────────────────
ALTER TABLE user_branch_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_branch_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ubp_tenant_isolation ON user_branch_profiles;
CREATE POLICY ubp_tenant_isolation ON user_branch_profiles
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One active role per (tenant, person, branch): a user holds at most one role at a
-- given branch (different roles allowed across branches). NULL branch_id rows
-- (tenant-level profiles) are treated as distinct by Postgres, so they are not
-- constrained here. Prisma can't express partial unique indexes.
CREATE UNIQUE INDEX IF NOT EXISTS ubp_person_branch_active_unique
  ON user_branch_profiles (tenant_id, person_id, branch_id)
  WHERE deleted_at IS NULL AND is_active = true;

-- ── user_profile_permission_overrides ───────────────────────────────────────────
ALTER TABLE user_profile_permission_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_profile_permission_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS uppo_tenant_isolation ON user_profile_permission_overrides;
CREATE POLICY uppo_tenant_isolation ON user_profile_permission_overrides
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── receptionist_doctor_mappings ─────────────────────────────────────────────────
ALTER TABLE receptionist_doctor_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE receptionist_doctor_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rdm_tenant_isolation ON receptionist_doctor_mappings;
CREATE POLICY rdm_tenant_isolation ON receptionist_doctor_mappings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── departments ─────────────────────────────────────────────────────────────────
-- Tenant rows isolate by tenant_id; SITE_ADMIN global templates (tenant_id NULL)
-- are readable by everyone and writable only by a GUC-less SiteAdmin connection
-- (current_tenant_id() NULL), mirroring lab_test / lab_panels.
ALTER TABLE departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE departments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS departments_tenant_isolation ON departments;
CREATE POLICY departments_tenant_isolation ON departments
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- Per-tenant uniqueness for department name + code, among ACTIVE rows only
-- (partial index on deleted_at IS NULL), so a name/code freed by a soft-delete
-- can be reused. `code` is system-generated & immutable; `name` is user-set.
-- Prisma can't express partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS departments_tenant_code_active_unique
  ON departments (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS departments_tenant_name_active_unique
  ON departments (tenant_id, name) WHERE deleted_at IS NULL;

-- User-set `short_name` (dropdown prefix): unique per tenant among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS departments_tenant_short_name_active_unique
  ON departments (tenant_id, short_name) WHERE deleted_at IS NULL;

-- SITE_ADMIN templates have tenant_id NULL; Postgres treats NULLs as distinct,
-- so the per-tenant indexes above don't constrain them. These enforce global
-- uniqueness of code / name / short_name across ACTIVE template rows.
CREATE UNIQUE INDEX IF NOT EXISTS departments_template_code_active_unique
  ON departments (code) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS departments_template_name_active_unique
  ON departments (name) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS departments_template_short_name_active_unique
  ON departments (short_name) WHERE deleted_at IS NULL AND tenant_id IS NULL;

-- ── department_person_mappings ────────────────────────────────────────────────────
ALTER TABLE department_person_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE department_person_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dpm_tenant_isolation ON department_person_mappings;
CREATE POLICY dpm_tenant_isolation ON department_person_mappings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── user_department_assignments ───────────────────────────────────────────────────
-- Staff → department membership ("Assign Department"), separate from the signatory
-- department_person_mappings above. Standard tenant isolation.
ALTER TABLE user_department_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_department_assignments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS uda_tenant_isolation ON user_department_assignments;
CREATE POLICY uda_tenant_isolation ON user_department_assignments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── categories ──────────────────────────────────────────────────────────────────
-- Tenant rows isolate by tenant_id; SITE_ADMIN global templates (tenant_id NULL)
-- are readable by everyone and writable only by a GUC-less SiteAdmin connection.
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS categories_tenant_isolation ON categories;
CREATE POLICY categories_tenant_isolation ON categories
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- Per-tenant uniqueness for category name + code, among ACTIVE rows only
-- (partial index on deleted_at IS NULL), mirroring departments. `code` is
-- system-generated & immutable; `name` is user-set. Prisma can't express
-- partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS categories_tenant_code_active_unique
  ON categories (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS categories_tenant_name_active_unique
  ON categories (tenant_id, name) WHERE deleted_at IS NULL;

-- User-set `short_name` (dropdown prefix), among ACTIVE rows. Scoped to the
-- parent department for UNDER_DEPARTMENT categories (department_id NOT NULL), so
-- two different departments may reuse the same short name; INDEPENDENT
-- categories (department_id NULL) are unique per tenant. Postgres treats NULLs
-- as distinct, so the two cases need separate partial indexes.
CREATE UNIQUE INDEX IF NOT EXISTS categories_dept_short_name_active_unique
  ON categories (tenant_id, department_id, short_name)
  WHERE deleted_at IS NULL AND department_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS categories_independent_short_name_active_unique
  ON categories (tenant_id, short_name)
  WHERE deleted_at IS NULL AND department_id IS NULL;

-- SITE_ADMIN templates (tenant_id NULL): global uniqueness of code / name, and
-- short_name scoped to the template parent department (UNDER_DEPARTMENT) or
-- global for INDEPENDENT — mirroring the per-tenant indexes above with the
-- tenant_id IS NULL predicate (NULLs are distinct, so they need their own).
CREATE UNIQUE INDEX IF NOT EXISTS categories_template_code_active_unique
  ON categories (code) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS categories_template_name_active_unique
  ON categories (name) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS categories_template_dept_short_name_active_unique
  ON categories (department_id, short_name)
  WHERE deleted_at IS NULL AND tenant_id IS NULL AND department_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS categories_template_independent_short_name_active_unique
  ON categories (short_name)
  WHERE deleted_at IS NULL AND tenant_id IS NULL AND department_id IS NULL;

-- Invariant: UNDER_DEPARTMENT ⇒ department_id set; INDEPENDENT ⇒ NULL. Prisma
-- can't express a conditional constraint, so it lives here (defence in depth on
-- top of the DTO + CategoryService checks).
ALTER TABLE categories DROP CONSTRAINT IF EXISTS categories_type_dept_chk;
ALTER TABLE categories ADD CONSTRAINT categories_type_dept_chk CHECK (
  (category_type = 'UNDER_DEPARTMENT' AND department_id IS NOT NULL) OR
  (category_type = 'INDEPENDENT' AND department_id IS NULL)
);

-- ── category_person_mappings ──────────────────────────────────────────────────────
ALTER TABLE category_person_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE category_person_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cpm_tenant_isolation ON category_person_mappings;
CREATE POLICY cpm_tenant_isolation ON category_person_mappings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── sub_categories ──────────────────────────────────────────────────────────────
-- Tenant rows isolate by tenant_id; SITE_ADMIN global templates (tenant_id NULL)
-- are readable by everyone and writable only by a GUC-less SiteAdmin connection.
ALTER TABLE sub_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE sub_categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sub_categories_tenant_isolation ON sub_categories;
CREATE POLICY sub_categories_tenant_isolation ON sub_categories
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- Per-tenant uniqueness for sub-category name + code, among ACTIVE rows only
-- (partial index on deleted_at IS NULL), mirroring categories. `code` is
-- system-generated & immutable; `name` is user-set. Prisma can't express
-- partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_tenant_code_active_unique
  ON sub_categories (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_tenant_name_active_unique
  ON sub_categories (tenant_id, name) WHERE deleted_at IS NULL;

-- User-set `short_name` (dropdown prefix), among ACTIVE rows. Scoped to the
-- parent category for UNDER_CATEGORY rows (category_id NOT NULL), to the parent
-- department for UNDER_DEPARTMENT rows (department_id NOT NULL), and per tenant
-- for INDEPENDENT rows (both NULL). Postgres treats NULLs as distinct, so each
-- type needs its own partial index.
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_cat_short_name_active_unique
  ON sub_categories (tenant_id, category_id, short_name)
  WHERE deleted_at IS NULL AND category_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_dept_short_name_active_unique
  ON sub_categories (tenant_id, department_id, short_name)
  WHERE deleted_at IS NULL AND department_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_independent_short_name_active_unique
  ON sub_categories (tenant_id, short_name)
  WHERE deleted_at IS NULL AND department_id IS NULL AND category_id IS NULL;

-- SITE_ADMIN templates (tenant_id NULL): global uniqueness of code / name, and
-- short_name scoped to the template parent category (UNDER_CATEGORY), parent
-- department (UNDER_DEPARTMENT), or global for INDEPENDENT — mirroring the
-- per-tenant indexes above with the tenant_id IS NULL predicate.
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_template_code_active_unique
  ON sub_categories (code) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_template_name_active_unique
  ON sub_categories (name) WHERE deleted_at IS NULL AND tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_template_cat_short_name_active_unique
  ON sub_categories (category_id, short_name)
  WHERE deleted_at IS NULL AND tenant_id IS NULL AND category_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_template_dept_short_name_active_unique
  ON sub_categories (department_id, short_name)
  WHERE deleted_at IS NULL AND tenant_id IS NULL AND department_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS sub_categories_template_independent_short_name_active_unique
  ON sub_categories (short_name)
  WHERE deleted_at IS NULL AND tenant_id IS NULL AND department_id IS NULL AND category_id IS NULL;

-- Invariant: UNDER_DEPARTMENT ⇒ department_id set (category_id NULL);
-- UNDER_CATEGORY ⇒ category_id set (department_id NULL); INDEPENDENT ⇒ both
-- NULL. Prisma can't express a conditional constraint, so it lives here
-- (defence in depth on top of the DTO + SubCategoryService checks).
ALTER TABLE sub_categories DROP CONSTRAINT IF EXISTS sub_categories_type_parent_chk;
ALTER TABLE sub_categories ADD CONSTRAINT sub_categories_type_parent_chk CHECK (
  (sub_category_type = 'UNDER_DEPARTMENT' AND department_id IS NOT NULL AND category_id IS NULL) OR
  (sub_category_type = 'UNDER_CATEGORY'   AND category_id   IS NOT NULL AND department_id IS NULL) OR
  (sub_category_type = 'INDEPENDENT'      AND department_id IS NULL     AND category_id IS NULL)
);

-- ── sub_category_person_mappings ──────────────────────────────────────────────────
ALTER TABLE sub_category_person_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sub_category_person_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scpm_tenant_isolation ON sub_category_person_mappings;
CREATE POLICY scpm_tenant_isolation ON sub_category_person_mappings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── audit_logs ────────────────────────────────────────────────────────────────
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_logs_tenant_isolation ON audit_logs;
CREATE POLICY audit_logs_tenant_isolation ON audit_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── adapter_logs ──────────────────────────────────────────────────────────────
ALTER TABLE adapter_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE adapter_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS adapter_logs_tenant_isolation ON adapter_logs;
CREATE POLICY adapter_logs_tenant_isolation ON adapter_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── master_data ─────────────────────────────────────────────────────────────────
ALTER TABLE master_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE master_data FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS md_tenant_isolation ON master_data;
CREATE POLICY md_tenant_isolation ON master_data
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Master-data `name` is unique per branch among ACTIVE rows only (a name freed by
-- a soft-delete can be reused). Prisma can't express partial unique indexes.
CREATE UNIQUE INDEX IF NOT EXISTS master_data_branch_name_active_unique
  ON master_data (tenant_id, branch_id, name) WHERE deleted_at IS NULL;

-- A branch maps to exactly ONE active master data (1:1). Enforced among ACTIVE
-- rows only, so a branch whose master data is soft-deleted can be re-provisioned.
-- NULL branch_id (the tenant-level "Tenant Master Data") is excluded by Postgres
-- from this uniqueness, so tenant-level rows are not constrained here.
CREATE UNIQUE INDEX IF NOT EXISTS master_data_branch_active_unique
  ON master_data (branch_id) WHERE deleted_at IS NULL;

-- Exactly ONE active tenant-level "Tenant Master Data" (branch_id IS NULL) per
-- tenant. Sits above the per-branch master datas; auto-created on first access.
CREATE UNIQUE INDEX IF NOT EXISTS master_data_tenant_singleton_active_unique
  ON master_data (tenant_id) WHERE branch_id IS NULL AND deleted_at IS NULL;

-- ── lab_test ────────────────────────────────────────────────────────────────────
ALTER TABLE lab_test ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_test FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_test_tenant_isolation ON lab_test;
CREATE POLICY lab_test_tenant_isolation ON lab_test
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- `test_name` / `test_code` unique per master data among ACTIVE rows only (a value
-- freed by a soft-delete can be reused). Per master data (not tenant) so cloning a
-- test into another branch's master data is allowed. Prisma can't express these.
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_md_name_active_unique
  ON lab_test (tenant_id, master_data_id, test_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_md_code_active_unique
  ON lab_test (tenant_id, master_data_id, test_code) WHERE deleted_at IS NULL;

-- SITE_ADMIN global templates have NULL tenant_id/master_data_id, so the
-- per-master-data indexes above don't constrain them (NULLs are distinct). These
-- enforce unique name/code across the SITE_ADMIN template catalogue.
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_siteadmin_name_active_unique
  ON lab_test (test_name) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_siteadmin_code_active_unique
  ON lab_test (test_code) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';

-- CHECK constraints (Prisma can't express them); defence in depth on top of the
-- DTO + LabTestService validation.
ALTER TABLE lab_test DROP CONSTRAINT IF EXISTS chk_lab_test_price_max_lte_msrp;
ALTER TABLE lab_test ADD CONSTRAINT chk_lab_test_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE lab_test DROP CONSTRAINT IF EXISTS chk_lab_test_price_min_lte_max;
ALTER TABLE lab_test ADD CONSTRAINT chk_lab_test_price_min_lte_max
  CHECK (price_minimum <= price_maximum);
ALTER TABLE lab_test DROP CONSTRAINT IF EXISTS chk_lab_test_discount_cap_range;
ALTER TABLE lab_test ADD CONSTRAINT chk_lab_test_discount_cap_range
  CHECK (discount_cap_pct BETWEEN 0 AND 100);
ALTER TABLE lab_test DROP CONSTRAINT IF EXISTS chk_lab_test_mandatory_fields;
ALTER TABLE lab_test ADD CONSTRAINT chk_lab_test_mandatory_fields
  CHECK (is_mandatory_test = FALSE OR mandatory_dept_id IS NOT NULL);
ALTER TABLE lab_test DROP CONSTRAINT IF EXISTS chk_lab_test_repeat_fields;
ALTER TABLE lab_test ADD CONSTRAINT chk_lab_test_repeat_fields
  CHECK (
    is_repeat_interval_restriction = FALSE OR
    (repeat_interval_value IS NOT NULL AND repeat_interval_unit IS NOT NULL)
  );

-- ── lab_test_samples ────────────────────────────────────────────────────────────
ALTER TABLE lab_test_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_test_samples FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_test_samples_tenant_isolation ON lab_test_samples;
CREATE POLICY lab_test_samples_tenant_isolation ON lab_test_samples
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- At most one default sample per test among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_sample_default_active_unique
  ON lab_test_samples (tenant_id, lab_test_id)
  WHERE is_default = TRUE AND deleted_at IS NULL;
-- Same rule for SITE_ADMIN template samples (NULL tenant_id).
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_sample_default_siteadmin_unique
  ON lab_test_samples (lab_test_id)
  WHERE is_default = TRUE AND deleted_at IS NULL AND tenant_id IS NULL;

ALTER TABLE lab_test_samples DROP CONSTRAINT IF EXISTS chk_lab_test_sample_number;
ALTER TABLE lab_test_samples ADD CONSTRAINT chk_lab_test_sample_number
  CHECK (number_of_samples >= 1);

-- ── lab_test_result_params ──────────────────────────────────────────────────────
ALTER TABLE lab_test_result_params ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_test_result_params FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_test_result_params_tenant_isolation ON lab_test_result_params;
CREATE POLICY lab_test_result_params_tenant_isolation ON lab_test_result_params
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- `parameter_code` unique per test among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_param_code_active_unique
  ON lab_test_result_params (tenant_id, lab_test_id, parameter_code) WHERE deleted_at IS NULL;
-- Same rule for SITE_ADMIN template params (NULL tenant_id).
CREATE UNIQUE INDEX IF NOT EXISTS lab_test_param_code_siteadmin_unique
  ON lab_test_result_params (lab_test_id, parameter_code)
  WHERE deleted_at IS NULL AND tenant_id IS NULL;

-- chk_lab_test_param_calc_formula intentionally removed (2026-09-05): a
-- Calculated parameter no longer requires a formula to be saved, in Add Test,
-- Import, or the database. Kept as a DROP-only line so re-running this file
-- against a database that still has the old constraint cleans it up.
ALTER TABLE lab_test_result_params DROP CONSTRAINT IF EXISTS chk_lab_test_param_calc_formula;
ALTER TABLE lab_test_result_params DROP CONSTRAINT IF EXISTS chk_lab_test_param_decimals;
ALTER TABLE lab_test_result_params ADD CONSTRAINT chk_lab_test_param_decimals
  CHECK (decimal_places BETWEEN 0 AND 6);
ALTER TABLE lab_test_result_params DROP CONSTRAINT IF EXISTS chk_lab_test_param_critical_minmax;
ALTER TABLE lab_test_result_params ADD CONSTRAINT chk_lab_test_param_critical_minmax
  CHECK (critical_min IS NULL OR critical_max IS NULL OR critical_min <= critical_max);
-- Abnormal Flag Logic v1.3: a "...and High Low" style is Quantitative-only (defence in
-- depth; the API rejects it first). Mirrors migration 20261119120100.
ALTER TABLE lab_test_result_params DROP CONSTRAINT IF EXISTS chk_lab_test_param_high_low_quantitative;
ALTER TABLE lab_test_result_params ADD CONSTRAINT chk_lab_test_param_high_low_quantitative
  CHECK (
    abnormal_flag_logic NOT IN (
      'RED_HIGH_LOW', 'BOLD_HIGH_LOW', 'ITALIC_HIGH_LOW', 'BOLD_AND_ITALIC_HIGH_LOW',
      'BOLD_AND_RED_HIGH_LOW', 'ITALIC_AND_RED_HIGH_LOW', 'BOLD_ITALIC_AND_RED_HIGH_LOW'
    )
    OR result_type = 'QUANTITATIVE'
  );

-- ── lab_test_reference_ranges ─────────────────────────────────────────────────────
ALTER TABLE lab_test_reference_ranges ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_test_reference_ranges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_test_reference_ranges_tenant_isolation ON lab_test_reference_ranges;
CREATE POLICY lab_test_reference_ranges_tenant_isolation ON lab_test_reference_ranges
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

ALTER TABLE lab_test_reference_ranges DROP CONSTRAINT IF EXISTS chk_ref_range_lower_lte_upper;
ALTER TABLE lab_test_reference_ranges ADD CONSTRAINT chk_ref_range_lower_lte_upper
  CHECK (lower_limit IS NULL OR upper_limit IS NULL OR lower_limit <= upper_limit);
ALTER TABLE lab_test_reference_ranges DROP CONSTRAINT IF EXISTS chk_ref_range_critical_min;
ALTER TABLE lab_test_reference_ranges ADD CONSTRAINT chk_ref_range_critical_min
  CHECK (critical_min IS NULL OR lower_limit IS NULL OR critical_min <= lower_limit);
ALTER TABLE lab_test_reference_ranges DROP CONSTRAINT IF EXISTS chk_ref_range_critical_max;
ALTER TABLE lab_test_reference_ranges ADD CONSTRAINT chk_ref_range_critical_max
  CHECK (critical_max IS NULL OR upper_limit IS NULL OR critical_max >= upper_limit);
ALTER TABLE lab_test_reference_ranges DROP CONSTRAINT IF EXISTS chk_ref_range_age;
-- Unit-aware safety net (age_from / age_to carry their own DAYS/MONTHS/YEARS unit,
-- so raw `age_from <= age_to` rejected valid ranges like "15 Days to 1 Year"). The exact
-- rule lives in the application (lab-test/utils/age-bounds.util.ts). NOT VALID = new /
-- updated rows only. See migration 20261011120000_age_range_unit_aware_check.
ALTER TABLE lab_test_reference_ranges ADD CONSTRAINT chk_ref_range_age
  CHECK (
    age_from * (CASE age_from_unit WHEN 'DAYS' THEN 1 WHEN 'MONTHS' THEN 28 ELSE 365 END)
    < (age_to + 1) * (CASE age_to_unit WHEN 'DAYS' THEN 1 WHEN 'MONTHS' THEN 31 ELSE 366 END)
  ) NOT VALID;

-- ── lab_test_reference_values ─────────────────────────────────────────────────────
ALTER TABLE lab_test_reference_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_test_reference_values FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_test_reference_values_tenant_isolation ON lab_test_reference_values;
CREATE POLICY lab_test_reference_values_tenant_isolation ON lab_test_reference_values
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

ALTER TABLE lab_test_reference_values DROP CONSTRAINT IF EXISTS chk_ref_value_age;
-- Unit-aware safety net (age_from / age_to carry their own DAYS/MONTHS/YEARS unit,
-- so raw `age_from <= age_to` rejected valid ranges like "15 Days to 1 Year"). The exact
-- rule lives in the application (lab-test/utils/age-bounds.util.ts). NOT VALID = new /
-- updated rows only. See migration 20261011120000_age_range_unit_aware_check.
ALTER TABLE lab_test_reference_values ADD CONSTRAINT chk_ref_value_age
  CHECK (
    age_from * (CASE age_from_unit WHEN 'DAYS' THEN 1 WHEN 'MONTHS' THEN 28 ELSE 365 END)
    < (age_to + 1) * (CASE age_to_unit WHEN 'DAYS' THEN 1 WHEN 'MONTHS' THEN 31 ELSE 366 END)
  ) NOT VALID;

-- ── lab_panels ──────────────────────────────────────────────────────────────────
ALTER TABLE lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_panels_tenant_isolation ON lab_panels;
CREATE POLICY lab_panels_tenant_isolation ON lab_panels
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- `panel_name` / `panel_code` unique per master data among ACTIVE rows only (a
-- value freed by a soft-delete can be reused). Per master data (not tenant), like
-- lab_test. Prisma can't express these.
CREATE UNIQUE INDEX IF NOT EXISTS lab_panel_md_name_active_unique
  ON lab_panels (tenant_id, master_data_id, panel_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS lab_panel_md_code_active_unique
  ON lab_panels (tenant_id, master_data_id, panel_code) WHERE deleted_at IS NULL;

-- SITE_ADMIN global templates (NULL tenant_id/master_data_id): unique name/code
-- across the template catalogue, mirroring lab_test.
CREATE UNIQUE INDEX IF NOT EXISTS lab_panel_siteadmin_name_active_unique
  ON lab_panels (panel_name) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';
CREATE UNIQUE INDEX IF NOT EXISTS lab_panel_siteadmin_code_active_unique
  ON lab_panels (panel_code) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';

-- CHECK constraints (Prisma can't express them); defence in depth on top of the
-- DTO + LabPanelService validation.
ALTER TABLE lab_panels DROP CONSTRAINT IF EXISTS chk_lab_panel_price_max_lte_msrp;
ALTER TABLE lab_panels ADD CONSTRAINT chk_lab_panel_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE lab_panels DROP CONSTRAINT IF EXISTS chk_lab_panel_price_min_lte_max;
ALTER TABLE lab_panels ADD CONSTRAINT chk_lab_panel_price_min_lte_max
  CHECK (price_minimum <= price_maximum);
ALTER TABLE lab_panels DROP CONSTRAINT IF EXISTS chk_lab_panel_max_removable_nonneg;
ALTER TABLE lab_panels ADD CONSTRAINT chk_lab_panel_max_removable_nonneg
  CHECK (max_tests_removable >= 0);
-- max_tests_removable > 0 only makes sense when partial billing is allowed.
ALTER TABLE lab_panels DROP CONSTRAINT IF EXISTS chk_lab_panel_removable_partial;
ALTER TABLE lab_panels ADD CONSTRAINT chk_lab_panel_removable_partial
  CHECK (is_allow_partial_billing = TRUE OR max_tests_removable = 0);

-- ── lab_panel_tests ─────────────────────────────────────────────────────────────
ALTER TABLE lab_panel_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_panel_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_panel_tests_tenant_isolation ON lab_panel_tests;
CREATE POLICY lab_panel_tests_tenant_isolation ON lab_panel_tests
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- A lab test appears at most once per panel among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS lab_panel_test_unique
  ON lab_panel_tests (tenant_id, lab_panel_id, lab_test_id) WHERE deleted_at IS NULL;
-- Same rule for SITE_ADMIN template panels (NULL tenant_id).
CREATE UNIQUE INDEX IF NOT EXISTS lab_panel_test_siteadmin_unique
  ON lab_panel_tests (lab_panel_id, lab_test_id)
  WHERE deleted_at IS NULL AND tenant_id IS NULL;

-- ── test_groups (platform-level, NO RLS — like siteadmin_users) ─────────────────
-- SiteAdmin-only groupings of SITE_ADMIN lab-test templates; they sit above the
-- tenant boundary so they are deliberately NOT row-level-secured. Prisma can't
-- express partial unique indexes, so they live here:
-- group_name unique among ACTIVE rows (a name freed by soft-delete is reusable).
CREATE UNIQUE INDEX IF NOT EXISTS test_groups_name_active_unique
  ON test_groups (group_name) WHERE deleted_at IS NULL;

-- ── test_group_mappings (platform-level, NO RLS) ────────────────────────────────
-- a lab test appears at most once per group among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS test_group_mapping_active_unique
  ON test_group_mappings (test_group_id, lab_test_id) WHERE deleted_at IS NULL;

-- ── equipment (platform-level, NO RLS — like test_groups) ───────────────────────
-- SiteAdmin-only global lab-equipment catalogue; it sits above the tenant
-- boundary so it is deliberately NOT row-level-secured. Prisma can't express
-- partial unique indexes, so they live here:
-- name unique among ACTIVE rows (a name freed by soft-delete is reusable).
CREATE UNIQUE INDEX IF NOT EXISTS equipment_name_active_unique
  ON equipment (name) WHERE deleted_at IS NULL;

-- ── equipment_lab_tests (platform-level, NO RLS) ────────────────────────────────
-- a lab test appears at most once per equipment among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS equipment_lab_test_active_unique
  ON equipment_lab_tests (equipment_id, lab_test_id) WHERE deleted_at IS NULL;

-- ── outsource_centers ─────────────────────────────────────────────────────────
ALTER TABLE outsource_centers ENABLE ROW LEVEL SECURITY;
ALTER TABLE outsource_centers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS outsource_centers_tenant_isolation ON outsource_centers;
CREATE POLICY outsource_centers_tenant_isolation ON outsource_centers
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant uniqueness for outsource-center name + code, among ACTIVE rows only
-- (partial index on deleted_at IS NULL), so a name/code freed by a soft-delete can
-- be reused. `code` is system-generated & immutable; `name` is user-set. Prisma
-- can't express partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS outsource_centers_tenant_code_active_unique
  ON outsource_centers (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS outsource_centers_tenant_name_active_unique
  ON outsource_centers (tenant_id, outsource_center_name) WHERE deleted_at IS NULL;

-- ── outsource_center_contacts ─────────────────────────────────────────────────
ALTER TABLE outsource_center_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE outsource_center_contacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS occ_tenant_isolation ON outsource_center_contacts;
CREATE POLICY occ_tenant_isolation ON outsource_center_contacts
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- At most one active contact per role per center.
CREATE UNIQUE INDEX IF NOT EXISTS occ_center_role_active_unique
  ON outsource_center_contacts (tenant_id, outsource_center_id, role)
  WHERE deleted_at IS NULL;

-- ── outsource_center_documents ────────────────────────────────────────────────
ALTER TABLE outsource_center_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE outsource_center_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS outsource_center_documents_tenant_isolation ON outsource_center_documents;
CREATE POLICY outsource_center_documents_tenant_isolation ON outsource_center_documents
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── referral_panels ───────────────────────────────────────────────────────────
ALTER TABLE referral_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_panels_tenant_isolation ON referral_panels;
CREATE POLICY referral_panels_tenant_isolation ON referral_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant uniqueness for referral-panel name + code, among ACTIVE rows only.
-- `code` is system-generated & immutable; `name` is user-set. The user-supplied
-- `panel_code` is optional and unique per tenant only when present. Prisma can't
-- express partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS referral_panels_tenant_code_active_unique
  ON referral_panels (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS referral_panels_tenant_name_active_unique
  ON referral_panels (tenant_id, referral_panel_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS referral_panels_tenant_panel_code_active_unique
  ON referral_panels (tenant_id, panel_code)
  WHERE deleted_at IS NULL AND panel_code IS NOT NULL;
-- Per-tenant + per-branch uniqueness for the legacy EzHealthTrack
-- referring_panels.id, among ACTIVE rows with a legacy id set. A legacy
-- business-level panel maps to ONE ReferralPanel PER branch it's associated with
-- (branch link derived from referring_panel_price_detail.branch_id), or stays
-- tenant-level (branch_id NULL) when it has no branch mapping — so the key
-- includes branch_id. NULLS NOT DISTINCT makes the tenant-level (NULL branch)
-- case idempotent too. Keeps the data migration re-runnable without duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS referral_panels_tenant_legacy_id_active_unique
  ON referral_panels (tenant_id, legacy_id, branch_id) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL AND legacy_id IS NOT NULL;

-- ── referral_panel_lab_tests ──────────────────────────────────────────────────
ALTER TABLE referral_panel_lab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_panel_lab_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rplt_tenant_isolation ON referral_panel_lab_tests;
CREATE POLICY rplt_tenant_isolation ON referral_panel_lab_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab test appears at most once per referral panel among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS rplt_panel_test_active_unique
  ON referral_panel_lab_tests (tenant_id, referral_panel_id, lab_test_id)
  WHERE deleted_at IS NULL;

-- ── referral_panel_lab_panels ─────────────────────────────────────────────────
ALTER TABLE referral_panel_lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_panel_lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rplp_tenant_isolation ON referral_panel_lab_panels;
CREATE POLICY rplp_tenant_isolation ON referral_panel_lab_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab panel appears at most once per referral panel among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS rplp_panel_labpanel_active_unique
  ON referral_panel_lab_panels (tenant_id, referral_panel_id, lab_panel_id)
  WHERE deleted_at IS NULL;

-- ── doctors ─────────────────────────────────────────────────────────────────────
ALTER TABLE doctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctors_tenant_isolation ON doctors;
CREATE POLICY doctors_tenant_isolation ON doctors
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- `registration_no` is a per-tenant de-duplication key among ACTIVE rows only (a
-- value freed by a soft-delete can be reused). Prisma can't express partial
-- unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS doctors_tenant_registration_active_unique
  ON doctors (tenant_id, registration_no) WHERE deleted_at IS NULL;

-- ── doctor_qualifications ─────────────────────────────────────────────────────────
ALTER TABLE doctor_qualifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_qualifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_qualifications_tenant_isolation ON doctor_qualifications;
CREATE POLICY doctor_qualifications_tenant_isolation ON doctor_qualifications
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── doctor_experience ─────────────────────────────────────────────────────────────
ALTER TABLE doctor_experience ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_experience FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_experience_tenant_isolation ON doctor_experience;
CREATE POLICY doctor_experience_tenant_isolation ON doctor_experience
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── referral_doctors ──────────────────────────────────────────────────────────
ALTER TABLE referral_doctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_doctors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_doctors_tenant_isolation ON referral_doctors;
CREATE POLICY referral_doctors_tenant_isolation ON referral_doctors
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── referral_doctor_qualifications ────────────────────────────────────────────
ALTER TABLE referral_doctor_qualifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_doctor_qualifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_doctor_qualifications_tenant_isolation ON referral_doctor_qualifications;
CREATE POLICY referral_doctor_qualifications_tenant_isolation ON referral_doctor_qualifications
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── referral_doctor_experience ────────────────────────────────────────────────
ALTER TABLE referral_doctor_experience ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_doctor_experience FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_doctor_experience_tenant_isolation ON referral_doctor_experience;
CREATE POLICY referral_doctor_experience_tenant_isolation ON referral_doctor_experience
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── referral_doctor_lab_tests ─────────────────────────────────────────────────
ALTER TABLE referral_doctor_lab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_doctor_lab_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rdlt_tenant_isolation ON referral_doctor_lab_tests;
CREATE POLICY rdlt_tenant_isolation ON referral_doctor_lab_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab test appears at most once per referral doctor among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS rdlt_doctor_test_active_unique
  ON referral_doctor_lab_tests (tenant_id, referral_doctor_id, lab_test_id)
  WHERE deleted_at IS NULL;

-- ── referral_doctor_lab_panels ────────────────────────────────────────────────
ALTER TABLE referral_doctor_lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_doctor_lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rdlp_tenant_isolation ON referral_doctor_lab_panels;
CREATE POLICY rdlp_tenant_isolation ON referral_doctor_lab_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab panel appears at most once per referral doctor among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS rdlp_doctor_labpanel_active_unique
  ON referral_doctor_lab_panels (tenant_id, referral_doctor_id, lab_panel_id)
  WHERE deleted_at IS NULL;

-- ── external_referrals ────────────────────────────────────────────────────────
ALTER TABLE external_referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_referrals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS external_referrals_tenant_isolation ON external_referrals;
CREATE POLICY external_referrals_tenant_isolation ON external_referrals
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── external_referral_lab_tests ───────────────────────────────────────────────
ALTER TABLE external_referral_lab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_referral_lab_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS erlt_tenant_isolation ON external_referral_lab_tests;
CREATE POLICY erlt_tenant_isolation ON external_referral_lab_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab test appears at most once per external referral among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS erlt_referral_test_active_unique
  ON external_referral_lab_tests (tenant_id, external_referral_id, lab_test_id)
  WHERE deleted_at IS NULL;

-- ── external_referral_lab_panels ──────────────────────────────────────────────
ALTER TABLE external_referral_lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_referral_lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS erlp_tenant_isolation ON external_referral_lab_panels;
CREATE POLICY erlp_tenant_isolation ON external_referral_lab_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab panel appears at most once per external referral among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS erlp_referral_labpanel_active_unique
  ON external_referral_lab_panels (tenant_id, external_referral_id, lab_panel_id)
  WHERE deleted_at IS NULL;

-- ── internal_referrals ────────────────────────────────────────────────────────
ALTER TABLE internal_referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE internal_referrals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS internal_referrals_tenant_isolation ON internal_referrals;
CREATE POLICY internal_referrals_tenant_isolation ON internal_referrals
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── internal_referral_lab_tests ───────────────────────────────────────────────
ALTER TABLE internal_referral_lab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE internal_referral_lab_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS irlt_tenant_isolation ON internal_referral_lab_tests;
CREATE POLICY irlt_tenant_isolation ON internal_referral_lab_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab test appears at most once per internal referral among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS irlt_referral_test_active_unique
  ON internal_referral_lab_tests (tenant_id, internal_referral_id, lab_test_id)
  WHERE deleted_at IS NULL;

-- ── internal_referral_lab_panels ──────────────────────────────────────────────
ALTER TABLE internal_referral_lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE internal_referral_lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS irlp_tenant_isolation ON internal_referral_lab_panels;
CREATE POLICY irlp_tenant_isolation ON internal_referral_lab_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A lab panel appears at most once per internal referral among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS irlp_referral_labpanel_active_unique
  ON internal_referral_lab_panels (tenant_id, internal_referral_id, lab_panel_id)
  WHERE deleted_at IS NULL;

-- ── referral_panel_settings ───────────────────────────────────────────────────
ALTER TABLE referral_panel_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_panel_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_panel_settings_tenant_isolation ON referral_panel_settings;
CREATE POLICY referral_panel_settings_tenant_isolation ON referral_panel_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- At most one default settings template per (tenant, client_type) among ACTIVE
-- (non-deleted) rows. The service also clears the prior default in a transaction.
CREATE UNIQUE INDEX IF NOT EXISTS referral_panel_settings_default_active_unique
  ON referral_panel_settings (tenant_id, client_type)
  WHERE is_default = TRUE AND deleted_at IS NULL;

-- `setting_name` unique per tenant among ACTIVE rows (a value freed by a
-- soft-delete can be reused). Prisma can't express a partial unique index.
CREATE UNIQUE INDEX IF NOT EXISTS referral_panel_settings_name_active_unique
  ON referral_panel_settings (tenant_id, setting_name)
  WHERE deleted_at IS NULL;

-- ── overall_result_templates ──────────────────────────────────────────────────
ALTER TABLE overall_result_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE overall_result_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS overall_result_templates_tenant_isolation ON overall_result_templates;
CREATE POLICY overall_result_templates_tenant_isolation ON overall_result_templates
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- `name` unique per tenant among ACTIVE rows (a value freed by a soft-delete
-- can be reused). Prisma can't express a partial unique index.
CREATE UNIQUE INDEX IF NOT EXISTS overall_result_templates_name_active_unique
  ON overall_result_templates (tenant_id, name)
  WHERE deleted_at IS NULL;

-- ── tenant_staff_memberships ──────────────────────────────────────────────────
ALTER TABLE tenant_staff_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_staff_memberships FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tsm_tenant_isolation ON tenant_staff_memberships;
CREATE POLICY tsm_tenant_isolation ON tenant_staff_memberships
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant uniqueness for the staff user code among ACTIVE rows only. `user_code`
-- is system-generated & immutable. Prisma can't express partial unique indexes.
CREATE UNIQUE INDEX IF NOT EXISTS tsm_tenant_user_code_active_unique
  ON tenant_staff_memberships (tenant_id, user_code) WHERE deleted_at IS NULL;

-- ── branch_modules ──────────────────────────────────────────────────────────────
ALTER TABLE branch_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_modules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_modules_tenant_isolation ON branch_modules;
CREATE POLICY branch_modules_tenant_isolation ON branch_modules
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── user_branch_permissions ───────────────────────────────────────────────────
ALTER TABLE user_branch_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_branch_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ubperm_tenant_isolation ON user_branch_permissions;
CREATE POLICY ubperm_tenant_isolation ON user_branch_permissions
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── branch_role_permissions ───────────────────────────────────────────────────
ALTER TABLE branch_role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_role_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS brp_tenant_isolation ON branch_role_permissions;
CREATE POLICY brp_tenant_isolation ON branch_role_permissions
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── machines ────────────────────────────────────────────────────────────────────
ALTER TABLE machines ENABLE ROW LEVEL SECURITY;
ALTER TABLE machines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS machines_tenant_isolation ON machines;
CREATE POLICY machines_tenant_isolation ON machines
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── machine_reagent_kits ──────────────────────────────────────────────────────
ALTER TABLE machine_reagent_kits ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_reagent_kits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS machine_reagent_kits_tenant_isolation ON machine_reagent_kits;
CREATE POLICY machine_reagent_kits_tenant_isolation ON machine_reagent_kits
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── machine_test_mappings ─────────────────────────────────────────────────────
ALTER TABLE machine_test_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_test_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS machine_test_mappings_tenant_isolation ON machine_test_mappings;
CREATE POLICY machine_test_mappings_tenant_isolation ON machine_test_mappings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── machine_adapter_logs ──────────────────────────────────────────────────────
ALTER TABLE machine_adapter_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_adapter_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS machine_adapter_logs_tenant_isolation ON machine_adapter_logs;
CREATE POLICY machine_adapter_logs_tenant_isolation ON machine_adapter_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── machine_branches ──────────────────────────────────────────────────────────
ALTER TABLE machine_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE machine_branches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS machine_branches_tenant_isolation ON machine_branches;
CREATE POLICY machine_branches_tenant_isolation ON machine_branches
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One ACTIVE mapping per (tenant, machine, branch); a soft-deleted mapping can be
-- re-created. Prisma can't express partial unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS machine_branches_tenant_machine_branch_active_unique
  ON machine_branches (tenant_id, machine_id, branch_id) WHERE deleted_at IS NULL;

-- ── collection_center_mappings ───────────────────────────────────────────────
ALTER TABLE collection_center_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE collection_center_mappings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ccm_tenant_isolation ON collection_center_mappings;
CREATE POLICY ccm_tenant_isolation ON collection_center_mappings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One ACTIVE mapping per (collection center, receiving branch); a soft-deleted
-- mapping can be re-created. Prisma can't express partial unique indexes.
CREATE UNIQUE INDEX IF NOT EXISTS ccm_center_receiver_active_unique
  ON collection_center_mappings (collection_center_id, receiving_branch_id)
  WHERE deleted_at IS NULL;

-- At most ONE active default receiving branch per collection center. Enforces
-- "never multiple defaults" at the DB level (defence in depth on top of the
-- service, which clears existing defaults before setting a new one).
CREATE UNIQUE INDEX IF NOT EXISTS ccm_center_default_active_unique
  ON collection_center_mappings (collection_center_id)
  WHERE deleted_at IS NULL AND is_default = true;

-- ── documents ─────────────────────────────────────────────────────────────────
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS documents_tenant_isolation ON documents;
CREATE POLICY documents_tenant_isolation ON documents
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A Branch Admin document always has its branch; a Business Admin one never does.
ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_section_branch_check;
ALTER TABLE documents ADD CONSTRAINT documents_section_branch_check
  CHECK ((section = 'BRANCH_ADMIN') = (branch_id IS NOT NULL));

-- `document_number` is unique per branch among ACTIVE rows only (a number freed
-- by a soft-delete can be reused). Prisma can't express partial unique indexes.
-- This index covers Branch Admin rows; Postgres treats NULL branch_id as
-- distinct, so Business Admin docs are handled by the companion index below.
CREATE UNIQUE INDEX IF NOT EXISTS documents_branch_number_active_unique
  ON documents (tenant_id, branch_id, document_number) WHERE deleted_at IS NULL;

-- Business Admin documents (branch_id IS NULL) are unique per (tenant, number)
-- among ACTIVE rows. Copies made when the sections were separated are exempt: two
-- branches may already have used the same number, and copies keep theirs.
CREATE UNIQUE INDEX IF NOT EXISTS documents_tenant_number_active_unique
  ON documents (tenant_id, document_number)
  WHERE deleted_at IS NULL AND branch_id IS NULL AND copied_from_id IS NULL;

-- ── document_versions ─────────────────────────────────────────────────────────
ALTER TABLE document_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS document_versions_tenant_isolation ON document_versions;
CREATE POLICY document_versions_tenant_isolation ON document_versions
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── templates ─────────────────────────────────────────────────────────────────
-- Tenant rows isolate by tenant_id; SITE_ADMIN global templates (tenant_id NULL)
-- are readable by everyone and writable only by a GUC-less SiteAdmin connection
-- (mirrors the pdf_report_templates pattern below).
ALTER TABLE templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS templates_tenant_isolation ON templates;
CREATE POLICY templates_tenant_isolation ON templates
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- Messaging templates carry no name/code uniqueness: multiple templates may
-- exist per (feature, preference, level) and `is_default` marks the fallback.

-- ── pdf_report_templates ──────────────────────────────────────────────────────
-- Tenant rows isolate by tenant_id; SITE_ADMIN global templates (tenant_id NULL)
-- are readable by everyone and writable only by a GUC-less SiteAdmin connection.
ALTER TABLE pdf_report_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE pdf_report_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS prt_tenant_isolation ON pdf_report_templates;
CREATE POLICY prt_tenant_isolation ON pdf_report_templates
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- Template name is unique per tenant among ACTIVE rows only (a name freed by a
-- soft-delete can be reused). Independent of branch_id — a tenant cannot hold
-- two active templates with the same name whether tenant-wide or branch-scoped.
-- Prisma can't express partial unique indexes.
CREATE UNIQUE INDEX IF NOT EXISTS prt_tenant_name_active_unique
  ON pdf_report_templates (tenant_id, name) WHERE deleted_at IS NULL;

-- ── pdf_template_configs ──────────────────────────────────────────────────────
-- Per-tenant (optionally per-branch) default-template-per-slot map. Never global,
-- so the policy is a plain tenant isolation (no NULL-tenant clause).
ALTER TABLE pdf_template_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pdf_template_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ptc_tenant_isolation ON pdf_template_configs;
CREATE POLICY ptc_tenant_isolation ON pdf_template_configs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One active assignment per (tenant, branch, slot). Postgres treats NULLs as
-- distinct, so branch-level and tenant-level (NULL branch) rows need separate
-- partial unique indexes (mirrors the auth_roles pattern). Prisma can't express
-- partial unique indexes, so they live here.
CREATE UNIQUE INDEX IF NOT EXISTS ptc_tenant_branch_slot_active_unique
  ON pdf_template_configs (tenant_id, branch_id, slot_key)
  WHERE deleted_at IS NULL AND branch_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ptc_tenant_slot_active_unique
  ON pdf_template_configs (tenant_id, slot_key)
  WHERE deleted_at IS NULL AND branch_id IS NULL;

-- ── print_template_images ─────────────────────────────────────────────────────
-- Durable, tenant-wide registry that makes a Print template's `{{image:<id>}}`
-- token reusable across templates. Tenant rows isolate by tenant_id; SITE_ADMIN
-- global-template images (tenant_id NULL) are readable by everyone and writable
-- only by a GUC-less SiteAdmin connection (mirrors the pdf_report_templates
-- pattern above).
ALTER TABLE print_template_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE print_template_images FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pti_tenant_isolation ON print_template_images;
CREATE POLICY pti_tenant_isolation ON print_template_images
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );

-- ── branch_lab_tests ──────────────────────────────────────────────────────────
ALTER TABLE branch_lab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_lab_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_lab_tests_tenant_isolation ON branch_lab_tests;
CREATE POLICY branch_lab_tests_tenant_isolation ON branch_lab_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- NOTE: `test_name`/`test_code` are intentionally NOT unique per branch — a user
-- may create independent DUPLICATES of an imported test (same code, different
-- pricing), so the earlier unique indexes are dropped if present.
DROP INDEX IF EXISTS branch_lab_test_name_active_unique;
DROP INDEX IF EXISTS branch_lab_test_code_active_unique;

-- Variant model: rows sharing a `source_lab_test_id` form a group (one imported
-- original + its duplicates). Exactly ONE active row per group may be the default
-- (used for order creation). Prisma can't express partial unique indexes.
-- Default-per-source is scoped PER LIST: each pricing list owns its own copy of a
-- source test (each `is_default` within its list), so `list_id` is part of the key.
DROP INDEX IF EXISTS branch_lab_test_default_per_source_unique;
CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_test_default_per_source_unique
  ON branch_lab_tests (tenant_id, branch_id, list_id, source_lab_test_id)
  WHERE is_default AND deleted_at IS NULL;

-- Price-ordering CHECK constraints, mirroring lab_test (defence in depth).
ALTER TABLE branch_lab_tests DROP CONSTRAINT IF EXISTS chk_branch_lab_test_price_max_lte_msrp;
ALTER TABLE branch_lab_tests ADD CONSTRAINT chk_branch_lab_test_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE branch_lab_tests DROP CONSTRAINT IF EXISTS chk_branch_lab_test_price_min_lte_max;
ALTER TABLE branch_lab_tests ADD CONSTRAINT chk_branch_lab_test_price_min_lte_max
  CHECK (price_minimum <= price_maximum);
ALTER TABLE branch_lab_tests DROP CONSTRAINT IF EXISTS chk_branch_lab_test_discount_cap_range;
ALTER TABLE branch_lab_tests ADD CONSTRAINT chk_branch_lab_test_discount_cap_range
  CHECK (discount_cap_pct BETWEEN 0 AND 100);

-- ── branch_lab_panels ─────────────────────────────────────────────────────────
ALTER TABLE branch_lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_lab_panels_tenant_isolation ON branch_lab_panels;
CREATE POLICY branch_lab_panels_tenant_isolation ON branch_lab_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Duplicates are allowed (mirrors branch_lab_tests) — drop the old name/code
-- unique indexes if present; enforce ONE default per source group instead.
DROP INDEX IF EXISTS branch_lab_panel_name_active_unique;
DROP INDEX IF EXISTS branch_lab_panel_code_active_unique;

-- Default-per-source is scoped PER LIST (see branch_lab_tests note above).
DROP INDEX IF EXISTS branch_lab_panel_default_per_source_unique;
CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_panel_default_per_source_unique
  ON branch_lab_panels (tenant_id, branch_id, list_id, source_lab_panel_id)
  WHERE is_default AND deleted_at IS NULL;

-- Price-ordering CHECK constraints, mirroring lab_panels (defence in depth).
ALTER TABLE branch_lab_panels DROP CONSTRAINT IF EXISTS chk_branch_lab_panel_price_max_lte_msrp;
ALTER TABLE branch_lab_panels ADD CONSTRAINT chk_branch_lab_panel_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE branch_lab_panels DROP CONSTRAINT IF EXISTS chk_branch_lab_panel_price_min_lte_max;
ALTER TABLE branch_lab_panels ADD CONSTRAINT chk_branch_lab_panel_price_min_lte_max
  CHECK (price_minimum <= price_maximum);
ALTER TABLE branch_lab_panels DROP CONSTRAINT IF EXISTS chk_branch_lab_panel_max_removable_nonneg;
ALTER TABLE branch_lab_panels ADD CONSTRAINT chk_branch_lab_panel_max_removable_nonneg
  CHECK (max_tests_removable >= 0);

-- ── branch_lab_panel_tests ────────────────────────────────────────────────────
ALTER TABLE branch_lab_panel_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_lab_panel_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_lab_panel_tests_tenant_isolation ON branch_lab_panel_tests;
CREATE POLICY branch_lab_panel_tests_tenant_isolation ON branch_lab_panel_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A branch test appears at most once per branch panel among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_panel_test_active_unique
  ON branch_lab_panel_tests (tenant_id, branch_lab_panel_id, branch_lab_test_id)
  WHERE deleted_at IS NULL;

-- ── branch_lab_test_lists ─────────────────────────────────────────────────────
ALTER TABLE branch_lab_test_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_lab_test_lists FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_lab_test_lists_tenant_isolation ON branch_lab_test_lists;
CREATE POLICY branch_lab_test_lists_tenant_isolation ON branch_lab_test_lists
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- List name unique per branch, and at most ONE default (Walk-in) list per branch,
-- among ACTIVE rows (Prisma can't express partial unique indexes).
CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_test_list_name_active_unique
  ON branch_lab_test_lists (tenant_id, branch_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_test_list_default_active_unique
  ON branch_lab_test_lists (tenant_id, branch_id) WHERE is_default AND deleted_at IS NULL;

-- ── branch_lab_panel_lists ────────────────────────────────────────────────────
ALTER TABLE branch_lab_panel_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_lab_panel_lists FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_lab_panel_lists_tenant_isolation ON branch_lab_panel_lists;
CREATE POLICY branch_lab_panel_lists_tenant_isolation ON branch_lab_panel_lists
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_panel_list_name_active_unique
  ON branch_lab_panel_lists (tenant_id, branch_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branch_lab_panel_list_default_active_unique
  ON branch_lab_panel_lists (tenant_id, branch_id) WHERE is_default AND deleted_at IS NULL;

-- ── referral_list_assignments ─────────────────────────────────────────────────
ALTER TABLE referral_list_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_list_assignments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rla_tenant_isolation ON referral_list_assignments;
CREATE POLICY rla_tenant_isolation ON referral_list_assignments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── support_infos (platform-level, NO RLS — like siteadmin_users) ───────────────
-- SiteAdmin-authored help/support content shared across all tenants; it sits
-- above the tenant boundary so it is deliberately NOT row-level-secured. Prisma
-- can't express partial unique indexes, so it lives here: title unique among
-- ACTIVE rows (a title freed by soft-delete is reusable). `code` is user-supplied
-- and intentionally NOT unique.
CREATE UNIQUE INDEX IF NOT EXISTS support_infos_title_active_unique
  ON support_infos (title) WHERE deleted_at IS NULL;

-- ── patients ─────────────────────────────────────────────────────────────────
ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE patients FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patients_tenant_isolation ON patients;
CREATE POLICY patients_tenant_isolation ON patients
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique mobile among ACTIVE, NON-family-member rows (a number freed
-- by a soft-delete is reusable). Prevents duplicate active primary patients on the
-- same mobile. Family members (`is_family_member = true`) are EXCLUDED: households
-- routinely share one mobile, so a family member linked to an anchor must be
-- creatable even when it reuses the anchor's number. Prisma can't express partial
-- unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS patients_tenant_mobile_active_unique
  ON patients (tenant_id, mobile) WHERE deleted_at IS NULL AND is_family_member = false;

-- Globally-unique patient UMID across the WHOLE db (all tenants/branches), among
-- ACTIVE rows only. Backs the "PAT" + auto-increment UMID (and manual entries).
-- Prisma can't express partial unique indexes, so it lives here. NOTE: build
-- fails if pre-existing active patients share a um_id — dedupe first.
CREATE UNIQUE INDEX IF NOT EXISTS patients_um_id_global_unique
  ON patients (um_id) WHERE um_id IS NOT NULL AND deleted_at IS NULL;

-- Per-tenant uniqueness for the legacy EzHealthTrack PATIENT_ID, among ACTIVE
-- rows with a legacy id set, so the data migration is idempotent (a re-run finds
-- the existing patient instead of duplicating it).
CREATE UNIQUE INDEX IF NOT EXISTS patients_tenant_legacy_id_active_unique
  ON patients (tenant_id, legacy_patient_id) WHERE deleted_at IS NULL AND legacy_patient_id IS NOT NULL;

-- ── medical_histories ───────────────────────────────────────────────────────────
ALTER TABLE medical_histories ENABLE ROW LEVEL SECURITY;
ALTER TABLE medical_histories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS medical_histories_tenant_isolation ON medical_histories;
CREATE POLICY medical_histories_tenant_isolation ON medical_histories
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── patient_family_links ──────────────────────────────────────────────────────
ALTER TABLE patient_family_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_family_links FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_family_links_tenant_isolation ON patient_family_links;
CREATE POLICY patient_family_links_tenant_isolation ON patient_family_links
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── patient_documents ─────────────────────────────────────────────────────────
ALTER TABLE patient_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_documents_tenant_isolation ON patient_documents;
CREATE POLICY patient_documents_tenant_isolation ON patient_documents
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── consent_form_templates ────────────────────────────────────────────────────
ALTER TABLE consent_form_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE consent_form_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS consent_form_templates_tenant_isolation ON consent_form_templates;
CREATE POLICY consent_form_templates_tenant_isolation ON consent_form_templates
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- `name` unique per tenant among ACTIVE rows (a name freed by a soft-delete can
-- be reused). Prisma can't express a partial unique index.
CREATE UNIQUE INDEX IF NOT EXISTS consent_form_templates_name_active_unique
  ON consent_form_templates (tenant_id, name)
  WHERE deleted_at IS NULL;

-- ── Order Management ────────────────────────────────────────────────────────────

-- ── orders ──────────────────────────────────────────────────────────────────────
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS orders_tenant_isolation ON orders;
CREATE POLICY orders_tenant_isolation ON orders
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique order code among ACTIVE rows (a code freed by a soft-delete
-- is reusable). `order_code` is system-generated (ORD-00001…) & immutable.
CREATE UNIQUE INDEX IF NOT EXISTS orders_tenant_code_active_unique
  ON orders (tenant_id, order_code) WHERE deleted_at IS NULL;
-- Per-tenant unique order BARCODE value among ACTIVE rows. Numbers come from
-- the tenant-wide `tenant_barcode_counters` row (kind ORDER), so two branches can
-- never hold the same order barcode; this index is the database-level guarantee.
CREATE UNIQUE INDEX IF NOT EXISTS orders_tenant_order_barcode_active_unique
  ON orders (tenant_id, order_id_barcode) WHERE deleted_at IS NULL;

-- A combined order's parent has at most one ACTIVE child per section
-- (one DIAGNOSTICS + one RADIOLOGY). Partial so soft-deleted children and
-- non-child rows (parent_order_id IS NULL) are unconstrained.
CREATE UNIQUE INDEX IF NOT EXISTS orders_parent_section_active_unique
  ON orders (parent_order_id, section)
  WHERE deleted_at IS NULL AND parent_order_id IS NOT NULL;

-- ── order_notes ───────────────────────────────────────────────────────────────
-- Append-only Order Overview notes (Order / Sample / Tech tabs).
ALTER TABLE order_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_notes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_notes_tenant_isolation ON order_notes;
CREATE POLICY order_notes_tenant_isolation ON order_notes
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── order_items ───────────────────────────────────────────────────────────────
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_items_tenant_isolation ON order_items;
CREATE POLICY order_items_tenant_isolation ON order_items
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Exactly one of branch_lab_test_id / branch_lab_panel_id / branch_radiology_test_id /
-- branch_radiology_panel_id / direct must be set
-- per row (an order item is a catalogue test, a catalogue panel, or a free-text
-- direct entry). Prisma can't express this, so it lives here. Defence in front
-- of the same check in OrderService.
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_test_xor_panel;
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_source_exactly_one;
ALTER TABLE order_items ADD CONSTRAINT order_items_source_exactly_one
  CHECK (
      (CASE WHEN branch_lab_test_id  IS NOT NULL THEN 1 ELSE 0 END)
    + (CASE WHEN branch_lab_panel_id IS NOT NULL THEN 1 ELSE 0 END)
    + (CASE WHEN branch_radiology_test_id  IS NOT NULL THEN 1 ELSE 0 END)
    + (CASE WHEN branch_radiology_panel_id IS NOT NULL THEN 1 ELSE 0 END)
    + (CASE WHEN direct              IS NOT NULL THEN 1 ELSE 0 END) = 1
  );

-- ── order_diagnostics ───────────────────────────────────────────────────────────
ALTER TABLE order_diagnostics ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_diagnostics FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_diagnostics_tenant_isolation ON order_diagnostics;
CREATE POLICY order_diagnostics_tenant_isolation ON order_diagnostics
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── order_opd ─────────────────────────────────────────────────────────────────
ALTER TABLE order_opd ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_opd FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_opd_tenant_isolation ON order_opd;
CREATE POLICY order_opd_tenant_isolation ON order_opd
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── order_radiology ─────────────────────────────────────────────────────────────
ALTER TABLE order_radiology ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_radiology FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_radiology_tenant_isolation ON order_radiology;
CREATE POLICY order_radiology_tenant_isolation ON order_radiology
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── order_field_configs ─────────────────────────────────────────────────────────
ALTER TABLE order_field_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_field_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_field_configs_tenant_isolation ON order_field_configs;
CREATE POLICY order_field_configs_tenant_isolation ON order_field_configs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── user_date_filter_preferences ────────────────────────────────────────────────
ALTER TABLE user_date_filter_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_date_filter_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_date_filter_preferences_tenant_isolation ON user_date_filter_preferences;
CREATE POLICY user_date_filter_preferences_tenant_isolation ON user_date_filter_preferences
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── payment_details ─────────────────────────────────────────────────────────────
ALTER TABLE payment_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_details FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS payment_details_tenant_isolation ON payment_details;
CREATE POLICY payment_details_tenant_isolation ON payment_details
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── billing_settings ───────────────────────────────────────────────────────────
ALTER TABLE billing_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS billing_settings_tenant_isolation ON billing_settings;
CREATE POLICY billing_settings_tenant_isolation ON billing_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── patient_settings ───────────────────────────────────────────────────────────
ALTER TABLE patient_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_settings_tenant_isolation ON patient_settings;
CREATE POLICY patient_settings_tenant_isolation ON patient_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── patient_categories ─────────────────────────────────────────────────────────
ALTER TABLE patient_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_categories_tenant_isolation ON patient_categories;
CREATE POLICY patient_categories_tenant_isolation ON patient_categories
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique category name among ACTIVE rows (a name freed by a
-- soft-delete is reusable). Prisma can't express partial unique indexes, so it
-- lives here.
CREATE UNIQUE INDEX IF NOT EXISTS patient_categories_tenant_name_active_unique
  ON patient_categories (tenant_id, name) WHERE deleted_at IS NULL;

-- ── patient_category_lab_tests ────────────────────────────────────────────────
ALTER TABLE patient_category_lab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_category_lab_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_category_lab_tests_tenant_isolation ON patient_category_lab_tests;
CREATE POLICY patient_category_lab_tests_tenant_isolation ON patient_category_lab_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── patient_category_lab_panels ───────────────────────────────────────────────
ALTER TABLE patient_category_lab_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_category_lab_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_category_lab_panels_tenant_isolation ON patient_category_lab_panels;
CREATE POLICY patient_category_lab_panels_tenant_isolation ON patient_category_lab_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── console_settings ───────────────────────────────────────────────────────────
ALTER TABLE console_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE console_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS console_settings_tenant_isolation ON console_settings;
CREATE POLICY console_settings_tenant_isolation ON console_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_test_field_permission_settings ──────────────────────────────────────────
ALTER TABLE lab_test_field_permission_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_test_field_permission_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_test_field_permission_settings_tenant_isolation ON lab_test_field_permission_settings;
CREATE POLICY lab_test_field_permission_settings_tenant_isolation ON lab_test_field_permission_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── report_settings ────────────────────────────────────────────────────────────
ALTER TABLE report_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS report_settings_tenant_isolation ON report_settings;
CREATE POLICY report_settings_tenant_isolation ON report_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_image_settings ────────────────────────────────────────────────────────
ALTER TABLE lab_image_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_image_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_image_settings_tenant_isolation ON lab_image_settings;
CREATE POLICY lab_image_settings_tenant_isolation ON lab_image_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_pdf_settings ──────────────────────────────────────────────────────────
ALTER TABLE lab_pdf_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_pdf_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_pdf_settings_tenant_isolation ON lab_pdf_settings;
CREATE POLICY lab_pdf_settings_tenant_isolation ON lab_pdf_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_group_layout_settings ─────────────────────────────────────────────────
ALTER TABLE lab_group_layout_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_group_layout_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_group_layout_settings_tenant_isolation ON lab_group_layout_settings;
CREATE POLICY lab_group_layout_settings_tenant_isolation ON lab_group_layout_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_icon_settings ─────────────────────────────────────────────────────────
ALTER TABLE lab_icon_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_icon_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_icon_settings_tenant_isolation ON lab_icon_settings;
CREATE POLICY lab_icon_settings_tenant_isolation ON lab_icon_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── Appointment Status Tracking ─────────────────────────────────────────────────

-- ── appointments ──────────────────────────────────────────────────────────────
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS appointments_tenant_isolation ON appointments;
CREATE POLICY appointments_tenant_isolation ON appointments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique appointment code among ACTIVE rows (a code freed by a
-- soft-delete is reusable). `code` is system-generated (APT-00001…) & immutable.
-- Prisma can't express partial unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS appointments_tenant_code_active_unique
  ON appointments (tenant_id, code) WHERE deleted_at IS NULL;

-- ── appointment_status_history ────────────────────────────────────────────────
ALTER TABLE appointment_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_status_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS appointment_status_history_tenant_isolation ON appointment_status_history;
CREATE POLICY appointment_status_history_tenant_isolation ON appointment_status_history
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── Phlebotomist / Home Sample Collection ──────────────────────────────────────

-- ── home_visit_collections ────────────────────────────────────────────────────
ALTER TABLE home_visit_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE home_visit_collections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS home_visit_collections_tenant_isolation ON home_visit_collections;
CREATE POLICY home_visit_collections_tenant_isolation ON home_visit_collections
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── home_visit_status_history ─────────────────────────────────────────────────
ALTER TABLE home_visit_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE home_visit_status_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS home_visit_status_history_tenant_isolation ON home_visit_status_history;
CREATE POLICY home_visit_status_history_tenant_isolation ON home_visit_status_history
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── Doctor Schedule ─────────────────────────────────────────────────────────────

-- ── doctor_schedules ──────────────────────────────────────────────────────────
ALTER TABLE doctor_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_schedules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_schedules_tenant_isolation ON doctor_schedules;
CREATE POLICY doctor_schedules_tenant_isolation ON doctor_schedules
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- At most one ACTIVE schedule per (tenant, doctor, branch) among active rows.
-- Prisma can't express partial unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS doctor_schedules_active_doctor_branch_unique
  ON doctor_schedules (tenant_id, doctor_id, branch_id)
  WHERE deleted_at IS NULL AND status = 'ACTIVE';

-- ── doctor_schedule_days ──────────────────────────────────────────────────────
ALTER TABLE doctor_schedule_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_schedule_days FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_schedule_days_tenant_isolation ON doctor_schedule_days;
CREATE POLICY doctor_schedule_days_tenant_isolation ON doctor_schedule_days
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── doctor_schedule_holidays ──────────────────────────────────────────────────
ALTER TABLE doctor_schedule_holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_schedule_holidays FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_schedule_holidays_tenant_isolation ON doctor_schedule_holidays;
CREATE POLICY doctor_schedule_holidays_tenant_isolation ON doctor_schedule_holidays
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── doctor_schedule_overrides ─────────────────────────────────────────────────
ALTER TABLE doctor_schedule_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_schedule_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_schedule_overrides_tenant_isolation ON doctor_schedule_overrides;
CREATE POLICY doctor_schedule_overrides_tenant_isolation ON doctor_schedule_overrides
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── doctor_slots ──────────────────────────────────────────────────────────────
ALTER TABLE doctor_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE doctor_slots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS doctor_slots_tenant_isolation ON doctor_slots;
CREATE POLICY doctor_slots_tenant_isolation ON doctor_slots
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One slot per (schedule, date, start time) among active rows, so slot
-- regeneration upserts rather than duplicating. Prisma can't express partial
-- unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS doctor_slots_schedule_date_start_active_unique
  ON doctor_slots (schedule_id, slot_date, start_time) WHERE deleted_at IS NULL;

-- ── Phlebotomist Schedule ───────────────────────────────────────────────────────

-- ── service_zones ─────────────────────────────────────────────────────────────
ALTER TABLE service_zones ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_zones FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_zones_tenant_isolation ON service_zones;
CREATE POLICY service_zones_tenant_isolation ON service_zones
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-branch uniqueness for zone name (and code when present) among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS service_zones_tenant_branch_name_active_unique
  ON service_zones (tenant_id, branch_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS service_zones_tenant_branch_code_active_unique
  ON service_zones (tenant_id, branch_id, code) WHERE deleted_at IS NULL AND code IS NOT NULL;

-- ── phlebotomist_schedules ────────────────────────────────────────────────────
ALTER TABLE phlebotomist_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_schedules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_schedules_tenant_isolation ON phlebotomist_schedules;
CREATE POLICY phlebotomist_schedules_tenant_isolation ON phlebotomist_schedules
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- At most one ACTIVE schedule per (tenant, phlebotomist, branch) among active rows.
-- Prisma can't express partial unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS phlebotomist_schedules_active_phleb_branch_unique
  ON phlebotomist_schedules (tenant_id, phlebotomist_id, branch_id)
  WHERE deleted_at IS NULL AND status = 'ACTIVE';

-- ── phlebotomist_schedule_days ────────────────────────────────────────────────
ALTER TABLE phlebotomist_schedule_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_schedule_days FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_schedule_days_tenant_isolation ON phlebotomist_schedule_days;
CREATE POLICY phlebotomist_schedule_days_tenant_isolation ON phlebotomist_schedule_days
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── phlebotomist_schedule_zones ───────────────────────────────────────────────
ALTER TABLE phlebotomist_schedule_zones ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_schedule_zones FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_schedule_zones_tenant_isolation ON phlebotomist_schedule_zones;
CREATE POLICY phlebotomist_schedule_zones_tenant_isolation ON phlebotomist_schedule_zones
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── phlebotomist_schedule_holidays ────────────────────────────────────────────
ALTER TABLE phlebotomist_schedule_holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_schedule_holidays FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_schedule_holidays_tenant_isolation ON phlebotomist_schedule_holidays;
CREATE POLICY phlebotomist_schedule_holidays_tenant_isolation ON phlebotomist_schedule_holidays
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── phlebotomist_schedule_overrides ───────────────────────────────────────────
ALTER TABLE phlebotomist_schedule_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_schedule_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_schedule_overrides_tenant_isolation ON phlebotomist_schedule_overrides;
CREATE POLICY phlebotomist_schedule_overrides_tenant_isolation ON phlebotomist_schedule_overrides
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── phlebotomist_slots ────────────────────────────────────────────────────────
ALTER TABLE phlebotomist_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_slots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_slots_tenant_isolation ON phlebotomist_slots;
CREATE POLICY phlebotomist_slots_tenant_isolation ON phlebotomist_slots
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- One slot per (schedule, date, start time) among active rows, so slot
-- regeneration upserts rather than duplicating. Prisma can't express partial
-- unique indexes, so it lives here.
CREATE UNIQUE INDEX IF NOT EXISTS phlebotomist_slots_schedule_date_start_active_unique
  ON phlebotomist_slots (schedule_id, slot_date, start_time) WHERE deleted_at IS NULL;

-- ── phlebotomist_day_loads ────────────────────────────────────────────────────
ALTER TABLE phlebotomist_day_loads ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_day_loads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_day_loads_tenant_isolation ON phlebotomist_day_loads;
CREATE POLICY phlebotomist_day_loads_tenant_isolation ON phlebotomist_day_loads
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── order_samples ─────────────────────────────────────────────────────────────
ALTER TABLE order_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_samples FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_samples_tenant_isolation ON order_samples;
CREATE POLICY order_samples_tenant_isolation ON order_samples
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique accession number among ACTIVE rows (a value freed by a
-- soft-delete is reusable). Prisma can't express partial unique indexes here.
CREATE UNIQUE INDEX IF NOT EXISTS order_samples_tenant_accession_no_active_unique
  ON order_samples (tenant_id, accession_no) WHERE deleted_at IS NULL;
-- NOTE: `barcode` is intentionally NOT unique — grouping-aware assignment shares
-- one barcode value across a bucket of samples (order / department / dept+sample
-- per Tenant.groupingMode). The old unique index was dropped in migration
-- 20260831120100_relax_order_sample_barcode_unique.
DROP INDEX IF EXISTS order_samples_tenant_barcode_active_unique;

-- ── order_sample_tests ────────────────────────────────────────────────────────
ALTER TABLE order_sample_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_sample_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_sample_tests_tenant_isolation ON order_sample_tests;
CREATE POLICY order_sample_tests_tenant_isolation ON order_sample_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── order_sample_status_history ───────────────────────────────────────────────
ALTER TABLE order_sample_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_sample_status_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS order_sample_status_history_tenant_isolation ON order_sample_status_history;
CREATE POLICY order_sample_status_history_tenant_isolation ON order_sample_status_history
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── sample_transfers ──────────────────────────────────────────────────────────
ALTER TABLE sample_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample_transfers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sample_transfers_tenant_isolation ON sample_transfers;
CREATE POLICY sample_transfers_tenant_isolation ON sample_transfers
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── accession_settings ────────────────────────────────────────────────────────
ALTER TABLE accession_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE accession_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS accession_settings_tenant_isolation ON accession_settings;
CREATE POLICY accession_settings_tenant_isolation ON accession_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_adapters ──────────────────────────────────────────────────────────────
-- A tenant's instrument-integration bridge; references a global SITE_ADMIN
-- equipment, assigned to N branches, maps branch lab tests.
ALTER TABLE lab_adapters ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_adapters FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_adapters_tenant_isolation ON lab_adapters;
CREATE POLICY lab_adapters_tenant_isolation ON lab_adapters
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Machine (EMI) authentication needs to read an adapter BY ITS TOKEN before any
-- tenant context exists (the machine only presents a TOKEN header — there is no
-- JWT and therefore no `app.current_tenant_id`). This additional read-only
-- policy lets the `emi` module resolve the adapter (→ its tenantId) by setting
-- `set_config('app.adapter_token', <token>, true)` for that lookup only. The
-- token is a 64-hex opaque secret, so matching on it is itself the credential
-- check. WITH CHECK is omitted → this policy grants SELECT only, never writes.
DROP POLICY IF EXISTS lab_adapters_token_lookup ON lab_adapters;
CREATE POLICY lab_adapters_token_lookup ON lab_adapters
  FOR SELECT
  USING (
    token IS NOT NULL
    AND token = NULLIF(current_setting('app.adapter_token', true), '')
  );

-- An adapter name is unique per tenant among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS lab_adapter_name_active_unique
  ON lab_adapters (tenant_id, name) WHERE deleted_at IS NULL;

-- ── lab_adapter_branches ──────────────────────────────────────────────────────
ALTER TABLE lab_adapter_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_adapter_branches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_adapter_branches_tenant_isolation ON lab_adapter_branches;
CREATE POLICY lab_adapter_branches_tenant_isolation ON lab_adapter_branches
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A branch is assigned to an adapter at most once among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS lab_adapter_branch_active_unique
  ON lab_adapter_branches (tenant_id, lab_adapter_id, branch_id)
  WHERE deleted_at IS NULL;

-- ── lab_adapter_tests ─────────────────────────────────────────────────────────
ALTER TABLE lab_adapter_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_adapter_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_adapter_tests_tenant_isolation ON lab_adapter_tests;
CREATE POLICY lab_adapter_tests_tenant_isolation ON lab_adapter_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- A branch lab test is mapped to an adapter at most once among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS lab_adapter_test_active_unique
  ON lab_adapter_tests (tenant_id, lab_adapter_id, branch_lab_test_id)
  WHERE deleted_at IS NULL;

-- ── adapter_results ─────────────────────────────────────────────────────────
-- Raw audit rows for machine (EMI) result submissions. Written inside the
-- adapter's tenant context (set from the authenticating token), so the standard
-- tenant-isolation policy applies.
ALTER TABLE adapter_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE adapter_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS adapter_results_tenant_isolation ON adapter_results;
CREATE POLICY adapter_results_tenant_isolation ON adapter_results
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── appointment_settings ─────────────────────────────────────────────────────
ALTER TABLE appointment_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointment_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS appointment_settings_tenant_isolation ON appointment_settings;
CREATE POLICY appointment_settings_tenant_isolation ON appointment_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── phlebotomist_settings ────────────────────────────────────────────────────
ALTER TABLE phlebotomist_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE phlebotomist_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS phlebotomist_settings_tenant_isolation ON phlebotomist_settings;
CREATE POLICY phlebotomist_settings_tenant_isolation ON phlebotomist_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── registration_settings ────────────────────────────────────────────────────
ALTER TABLE registration_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE registration_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS registration_settings_tenant_isolation ON registration_settings;
CREATE POLICY registration_settings_tenant_isolation ON registration_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
-- branch_id is nullable: a branch row or the single tenant-level "business" row.
-- @@unique([tenantId, branchId]) can't guard the tenant-level row (Postgres
-- treats NULLs as distinct), so enforce one-per-tenant with a partial index.
CREATE UNIQUE INDEX IF NOT EXISTS registration_settings_tenant_level_unique
  ON registration_settings (tenant_id) WHERE branch_id IS NULL AND deleted_at IS NULL;

-- ── registration_id_sequences ───────────────────────────────────────────────
ALTER TABLE registration_id_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE registration_id_sequences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS registration_id_sequences_tenant_isolation ON registration_id_sequences;
CREATE POLICY registration_id_sequences_tenant_isolation ON registration_id_sequences
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── tenant_barcode_counters ──────────────────────────────────────────────────
-- Tenant-wide running number for order / sample barcodes (one row per tenant +
-- kind); incremented atomically by BarcodeService inside the caller's tx.
ALTER TABLE tenant_barcode_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_barcode_counters FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_barcode_counters_tenant_isolation ON tenant_barcode_counters;
CREATE POLICY tenant_barcode_counters_tenant_isolation ON tenant_barcode_counters
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── external_id_counters ─────────────────────────────────────────────────────
ALTER TABLE external_id_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_id_counters FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS external_id_counters_tenant_isolation ON external_id_counters;
CREATE POLICY external_id_counters_tenant_isolation ON external_id_counters
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── technician_settings ──────────────────────────────────────────────────────
ALTER TABLE technician_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE technician_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS technician_settings_tenant_isolation ON technician_settings;
CREATE POLICY technician_settings_tenant_isolation ON technician_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── qr_code_scan_settings ────────────────────────────────────────────────────
ALTER TABLE qr_code_scan_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE qr_code_scan_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS qr_code_scan_settings_tenant_isolation ON qr_code_scan_settings;
CREATE POLICY qr_code_scan_settings_tenant_isolation ON qr_code_scan_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Platform-level tables (tenants, persons, person_credentials, siteadmin_users,
-- refresh_tokens, person_tenant_enrollments, test_groups, test_group_mappings,
-- equipment, equipment_lab_tests, support_infos) are intentionally NOT covered —
-- they sit above the tenant boundary. (The test_groups / equipment /
-- support_infos partial unique indexes above are added for correctness, not RLS.)
--
-- Phone and email are unique PER ACCOUNT TYPE, not globally: no two staff accounts share
-- one, no two patient accounts share one, but a staff account and a patient account may
-- (migration 20261203120000_split_phone_email_uniqueness_by_account_kind). Prisma can't
-- express partial unique indexes, so they live here. Same-named plain `@@index([phone])` /
-- `@@index([email])` in schema.prisma serve the unfiltered lookups.
--   persons:            staff side = is_staff OR NOT is_patient, patient side = is_patient
--                       (a legacy person with both flags blocks the number for both types)
--   person_credentials: `account_kind` (one login row per person; both flags => STAFF)
-- Soft-deleted rows deliberately keep holding their number (no `deleted_at` condition).
CREATE UNIQUE INDEX IF NOT EXISTS persons_phone_staff_key
  ON persons (phone) WHERE (is_staff OR NOT is_patient);
CREATE UNIQUE INDEX IF NOT EXISTS persons_phone_patient_key
  ON persons (phone) WHERE is_patient;
CREATE UNIQUE INDEX IF NOT EXISTS persons_email_staff_key
  ON persons (email) WHERE (is_staff OR NOT is_patient);
CREATE UNIQUE INDEX IF NOT EXISTS persons_email_patient_key
  ON persons (email) WHERE is_patient;
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_phone_staff_key
  ON person_credentials (phone) WHERE account_kind = 'STAFF';
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_phone_patient_key
  ON person_credentials (phone) WHERE account_kind = 'PATIENT';
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_email_staff_key
  ON person_credentials (email) WHERE account_kind = 'STAFF';
CREATE UNIQUE INDEX IF NOT EXISTS person_credentials_email_patient_key
  ON person_credentials (email) WHERE account_kind = 'PATIENT';
--
-- NOTE on Person.aadhaar_number / pan_number: no unique index. Aadhaar is stored
-- encrypted (AES-256-GCM with a random IV → identical inputs yield different
-- ciphertext), so a uniqueness index would be meaningless; the v2.0 spec requires
-- format validation, not de-duplication, for these fields.

-- ══════════════════════════════════════════════════════════════════════════════
-- Sales & B2B module (tenant-scoped tables)
-- ══════════════════════════════════════════════════════════════════════════════

-- ── sales_territories ─────────────────────────────────────────────────────────
ALTER TABLE sales_territories ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_territories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sales_territories_tenant_isolation ON sales_territories;
CREATE POLICY sales_territories_tenant_isolation ON sales_territories
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── leads ─────────────────────────────────────────────────────────────────────
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS leads_tenant_isolation ON leads;
CREATE POLICY leads_tenant_isolation ON leads
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique lead code among ACTIVE rows (system-generated LD-YYYY-#####).
CREATE UNIQUE INDEX IF NOT EXISTS leads_tenant_lead_code_active_unique
  ON leads (tenant_id, lead_code) WHERE deleted_at IS NULL;

-- ── lead_status_histories (immutable; no soft-delete) ─────────────────────────
ALTER TABLE lead_status_histories ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_status_histories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lead_status_histories_tenant_isolation ON lead_status_histories;
CREATE POLICY lead_status_histories_tenant_isolation ON lead_status_histories
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lead_meetings ─────────────────────────────────────────────────────────────
ALTER TABLE lead_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lead_meetings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lead_meetings_tenant_isolation ON lead_meetings;
CREATE POLICY lead_meetings_tenant_isolation ON lead_meetings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── follow_ups ────────────────────────────────────────────────────────────────
ALTER TABLE follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE follow_ups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS follow_ups_tenant_isolation ON follow_ups;
CREATE POLICY follow_ups_tenant_isolation ON follow_ups
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique follow-up code among ACTIVE rows (system-generated FU-#####).
CREATE UNIQUE INDEX IF NOT EXISTS follow_ups_tenant_follow_up_code_active_unique
  ON follow_ups (tenant_id, follow_up_code) WHERE deleted_at IS NULL;

-- ── follow_up_status_histories (immutable; no soft-delete) ────────────────────
ALTER TABLE follow_up_status_histories ENABLE ROW LEVEL SECURITY;
ALTER TABLE follow_up_status_histories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS follow_up_status_histories_tenant_isolation ON follow_up_status_histories;
CREATE POLICY follow_up_status_histories_tenant_isolation ON follow_up_status_histories
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── trips ─────────────────────────────────────────────────────────────────────
ALTER TABLE trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE trips FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS trips_tenant_isolation ON trips;
CREATE POLICY trips_tenant_isolation ON trips
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Per-tenant unique trip code among ACTIVE rows (system-generated TRP-#####).
CREATE UNIQUE INDEX IF NOT EXISTS trips_tenant_trip_code_active_unique
  ON trips (tenant_id, trip_code) WHERE deleted_at IS NULL;

-- ── trip_visits ───────────────────────────────────────────────────────────────
ALTER TABLE trip_visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE trip_visits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS trip_visits_tenant_isolation ON trip_visits;
CREATE POLICY trip_visits_tenant_isolation ON trip_visits
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── sales_settings ────────────────────────────────────────────────────────────
ALTER TABLE sales_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sales_settings_tenant_isolation ON sales_settings;
CREATE POLICY sales_settings_tenant_isolation ON sales_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── pt_categories ─────────────────────────────────────────────────────────────
ALTER TABLE pt_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE pt_categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pt_categories_tenant_isolation ON pt_categories;
CREATE POLICY pt_categories_tenant_isolation ON pt_categories
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Category name unique per branch among ACTIVE rows (soft-delete-aware).
CREATE UNIQUE INDEX IF NOT EXISTS pt_categories_branch_name_active_unique
  ON pt_categories (tenant_id, branch_id, category_name) WHERE deleted_at IS NULL;

-- At most one default PT category per branch among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS pt_categories_branch_default_active_unique
  ON pt_categories (tenant_id, branch_id) WHERE is_default AND deleted_at IS NULL;

-- ── invoices ──────────────────────────────────────────────────────────────────
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoices_tenant_isolation ON invoices;
CREATE POLICY invoices_tenant_isolation ON invoices
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Invoice number unique per tenant among ACTIVE rows. A cancelled invoice is NOT
-- soft-deleted, so its number stays reserved and is never reused.
CREATE UNIQUE INDEX IF NOT EXISTS invoices_tenant_no_active_unique
  ON invoices (tenant_id, invoice_no) WHERE deleted_at IS NULL;

-- ── invoice_source_orders ───────────────────────────────────────────────────────
ALTER TABLE invoice_source_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_source_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoice_source_orders_tenant_isolation ON invoice_source_orders;
CREATE POLICY invoice_source_orders_tenant_isolation ON invoice_source_orders
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- An order may back at most one ACTIVE invoice link — the double-invoice guard.
-- Cancelling an invoice soft-deletes its links, which frees the order to be
-- invoiced again.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_source_orders_order_active_unique
  ON invoice_source_orders (tenant_id, order_id) WHERE deleted_at IS NULL;

-- ── invoice_payments ────────────────────────────────────────────────────────────
ALTER TABLE invoice_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_payments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoice_payments_tenant_isolation ON invoice_payments;
CREATE POLICY invoice_payments_tenant_isolation ON invoice_payments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── tat_adjustments ──────────────────────────────────────────────────────────
ALTER TABLE tat_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE tat_adjustments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tat_adjustments_tenant_isolation ON tat_adjustments;
CREATE POLICY tat_adjustments_tenant_isolation ON tat_adjustments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── Technician Reporting cluster (LabReport + its child tables) ─────────────────
-- Added with migration 20261020000100_add_lab_report_cluster_rls. tenant_id is NOT NULL on all of them.
ALTER TABLE lab_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_reports_tenant_isolation ON lab_reports;
CREATE POLICY lab_reports_tenant_isolation ON lab_reports
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_result_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_result_values FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_result_values_tenant_isolation ON lab_report_result_values;
CREATE POLICY lab_report_result_values_tenant_isolation ON lab_report_result_values
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_notes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_notes_tenant_isolation ON lab_report_notes;
CREATE POLICY lab_report_notes_tenant_isolation ON lab_report_notes
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_attachments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_attachments_tenant_isolation ON lab_report_attachments;
CREATE POLICY lab_report_attachments_tenant_isolation ON lab_report_attachments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_history_tenant_isolation ON lab_report_history;
CREATE POLICY lab_report_history_tenant_isolation ON lab_report_history
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_overall_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_overall_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_overall_results_tenant_isolation ON lab_report_overall_results;
CREATE POLICY lab_report_overall_results_tenant_isolation ON lab_report_overall_results
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_parameter_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_parameter_notes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_parameter_notes_tenant_isolation ON lab_report_parameter_notes;
CREATE POLICY lab_report_parameter_notes_tenant_isolation ON lab_report_parameter_notes
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE lab_report_inventory_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_inventory_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_inventory_usage_tenant_isolation ON lab_report_inventory_usage;
CREATE POLICY lab_report_inventory_usage_tenant_isolation ON lab_report_inventory_usage
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE re_run_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE re_run_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS re_run_requests_tenant_isolation ON re_run_requests;
CREATE POLICY re_run_requests_tenant_isolation ON re_run_requests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE critical_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE critical_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS critical_alerts_tenant_isolation ON critical_alerts;
CREATE POLICY critical_alerts_tenant_isolation ON critical_alerts
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE out_of_range_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE out_of_range_flags FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS out_of_range_flags_tenant_isolation ON out_of_range_flags;
CREATE POLICY out_of_range_flags_tenant_isolation ON out_of_range_flags
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE delta_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE delta_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS delta_checks_tenant_isolation ON delta_checks;
CREATE POLICY delta_checks_tenant_isolation ON delta_checks
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE scheduled_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scheduled_tests_tenant_isolation ON scheduled_tests;
CREATE POLICY scheduled_tests_tenant_isolation ON scheduled_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE multi_step_test_processes ENABLE ROW LEVEL SECURITY;
ALTER TABLE multi_step_test_processes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS multi_step_test_processes_tenant_isolation ON multi_step_test_processes;
CREATE POLICY multi_step_test_processes_tenant_isolation ON multi_step_test_processes
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── settlements ─────────────────────────────────────────────────────────────────
ALTER TABLE settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS settlements_tenant_isolation ON settlements;
CREATE POLICY settlements_tenant_isolation ON settlements
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- Settlement number unique per tenant among ACTIVE rows.
CREATE UNIQUE INDEX IF NOT EXISTS settlements_tenant_no_active_unique
  ON settlements (tenant_id, settlement_no) WHERE deleted_at IS NULL;

-- ── settlement_source_payments ──────────────────────────────────────────────────
ALTER TABLE settlement_source_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_source_payments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS settlement_source_payments_tenant_isolation ON settlement_source_payments;
CREATE POLICY settlement_source_payments_tenant_isolation ON settlement_source_payments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- NOTE: no unique index on (tenant_id, payment_id) — a payment may back MULTIPLE
-- active settlement links (partial re-settlement). Eligibility is driven by the
-- remaining unsettled amount (payment.paid − Σ reserved), computed in the service.

-- ── settlement_payments ─────────────────────────────────────────────────────────
ALTER TABLE settlement_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_payments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS settlement_payments_tenant_isolation ON settlement_payments;
CREATE POLICY settlement_payments_tenant_isolation ON settlement_payments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── attachments ─────────────────────────────────────────────────────────────────
ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE attachments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS attachments_tenant_isolation ON attachments;
CREATE POLICY attachments_tenant_isolation ON attachments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── communication_logs ──────────────────────────────────────────────────────────
-- Outbound message queue + delivery log. Never global, so plain tenant isolation.
ALTER TABLE communication_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE communication_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS communication_logs_tenant_isolation ON communication_logs;
CREATE POLICY communication_logs_tenant_isolation ON communication_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── notifications ─────────────────────────────────────────────────────────────
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS notifications_tenant_isolation ON notifications;
CREATE POLICY notifications_tenant_isolation ON notifications
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── notification_actors ─────────────────────────────────────────────────────────
ALTER TABLE notification_actors ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_actors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS notification_actors_tenant_isolation ON notification_actors;
CREATE POLICY notification_actors_tenant_isolation ON notification_actors
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── notification_targets ────────────────────────────────────────────────────────
ALTER TABLE notification_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_targets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS notification_targets_tenant_isolation ON notification_targets;
CREATE POLICY notification_targets_tenant_isolation ON notification_targets
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── business_channel_settings ─────────────────────────────────────────────────
-- Per-tenant messaging channel capability. Never global, so plain tenant isolation.
ALTER TABLE business_channel_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_channel_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS business_channel_settings_tenant_isolation ON business_channel_settings;
CREATE POLICY business_channel_settings_tenant_isolation ON business_channel_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
-- branch_id is nullable: the single tenant-level default row vs one per branch.
-- @@unique can't guard the tenant-level row (Postgres treats NULLs as distinct),
-- so enforce one-per-scope with paired partial indexes.
CREATE UNIQUE INDEX IF NOT EXISTS business_channel_settings_tenant_level_unique
  ON business_channel_settings (tenant_id) WHERE branch_id IS NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS business_channel_settings_branch_level_unique
  ON business_channel_settings (tenant_id, branch_id) WHERE branch_id IS NOT NULL AND deleted_at IS NULL;

-- ── business_channel_overrides ────────────────────────────────────────────────
-- Per-(feature, channel) override rows. Never global, so plain tenant isolation.
ALTER TABLE business_channel_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_channel_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS business_channel_overrides_tenant_isolation ON business_channel_overrides;
CREATE POLICY business_channel_overrides_tenant_isolation ON business_channel_overrides
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
-- One active override per scope+feature+channel; branch_id nullable (see above).
CREATE UNIQUE INDEX IF NOT EXISTS business_channel_overrides_tenant_level_unique
  ON business_channel_overrides (tenant_id, feature, channel) WHERE branch_id IS NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS business_channel_overrides_branch_level_unique
  ON business_channel_overrides (tenant_id, branch_id, feature, channel) WHERE branch_id IS NOT NULL AND deleted_at IS NULL;

-- ── master_data_import_jobs ───────────────────────────────────────────────────
-- Background "Import Master Data" runs. Never global, so plain tenant isolation.
ALTER TABLE master_data_import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE master_data_import_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS master_data_import_jobs_tenant_isolation ON master_data_import_jobs;
CREATE POLICY master_data_import_jobs_tenant_isolation ON master_data_import_jobs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
-- At most one RUNNING import per tenant (imports run one at a time to keep DB load bounded).
CREATE UNIQUE INDEX IF NOT EXISTS master_data_import_jobs_one_running_per_tenant
  ON master_data_import_jobs (tenant_id) WHERE status = 'RUNNING';

-- ── branch_list_sync_jobs ─────────────────────────────────────────────────────
-- Background "Sync from Master Data" runs for a branch's Lab Test / Lab Panel
-- List. Never global, so plain tenant isolation.
ALTER TABLE branch_list_sync_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_list_sync_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_list_sync_jobs_tenant_isolation ON branch_list_sync_jobs;
CREATE POLICY branch_list_sync_jobs_tenant_isolation ON branch_list_sync_jobs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
-- At most one RUNNING sync per branch per list kind (a test-list and a panel-list
-- sync may run together; two of the same kind on one branch may not).
CREATE UNIQUE INDEX IF NOT EXISTS branch_list_sync_jobs_one_running_per_branch_kind
  ON branch_list_sync_jobs (tenant_id, branch_id, kind) WHERE status = 'RUNNING';

-- ── business_inventory_settings ───────────────────────────────────────────────
-- Business Settings › Inventory Settings. Tenant-scoped + tenant-level: one row
-- per tenant. Plain tenant isolation. (Named `business_inventory_settings`, not
-- `inventory_settings`, because the inventory app shares this DB + public schema
-- and already owns `inventory_settings`.)
ALTER TABLE business_inventory_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_inventory_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS business_inventory_settings_tenant_isolation ON business_inventory_settings;
CREATE POLICY business_inventory_settings_tenant_isolation ON business_inventory_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── Business subscription report (monthly usage snapshot store) ──────────────
ALTER TABLE "business_subscription_report" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "business_subscription_report" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "business_subscription_report_tenant_isolation" ON "business_subscription_report";
CREATE POLICY "business_subscription_report_tenant_isolation" ON "business_subscription_report"
    USING (tenant_id = current_tenant_id())
    WITH CHECK (tenant_id = current_tenant_id());

-- == payment_gateway_transactions ==============================================
-- Async staging/audit records for ONLINE payment-gateway (PayU) transactions.
-- Tenant-scoped + branch-level: plain tenant isolation. The merchant_txn_id is
-- globally unique across ACTIVE rows (it is the gateway `txnid` + the callback
-- idempotency key).
ALTER TABLE "payment_gateway_transactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment_gateway_transactions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payment_gateway_transactions_tenant_isolation" ON "payment_gateway_transactions";
CREATE POLICY "payment_gateway_transactions_tenant_isolation" ON "payment_gateway_transactions"
    USING (tenant_id = current_tenant_id())
    WITH CHECK (tenant_id = current_tenant_id());

CREATE UNIQUE INDEX IF NOT EXISTS "payment_gateway_transactions_merchant_txn_active_unique"
    ON "payment_gateway_transactions" (merchant_txn_id) WHERE deleted_at IS NULL;

-- ── referral_edit_logs + junctions ────────────────────────────────────────────
-- Edit History Log of the referral registries: append-only entries plus one
-- junction table per referral kind (panel / doctor / external / internal). Never
-- global, so plain tenant isolation on all five.
ALTER TABLE referral_edit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_edit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_edit_logs_tenant_isolation ON referral_edit_logs;
CREATE POLICY referral_edit_logs_tenant_isolation ON referral_edit_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE referral_panel_edit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_panel_edit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_panel_edit_logs_tenant_isolation ON referral_panel_edit_logs;
CREATE POLICY referral_panel_edit_logs_tenant_isolation ON referral_panel_edit_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE referral_doctor_edit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE referral_doctor_edit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS referral_doctor_edit_logs_tenant_isolation ON referral_doctor_edit_logs;
CREATE POLICY referral_doctor_edit_logs_tenant_isolation ON referral_doctor_edit_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE external_referral_edit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_referral_edit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS external_referral_edit_logs_tenant_isolation ON external_referral_edit_logs;
CREATE POLICY external_referral_edit_logs_tenant_isolation ON external_referral_edit_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE internal_referral_edit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE internal_referral_edit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS internal_referral_edit_logs_tenant_isolation ON internal_referral_edit_logs;
CREATE POLICY internal_referral_edit_logs_tenant_isolation ON internal_referral_edit_logs
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_report_versions ───────────────────────────────────────────────────────
-- CR-04 Provisional Report: immutable numbered versions of a released Provisional
-- report. Tenant-scoped, never global.
ALTER TABLE lab_report_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_versions_tenant_isolation ON lab_report_versions;
CREATE POLICY lab_report_versions_tenant_isolation ON lab_report_versions
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── lab_report_frozen_contents ────────────────────────────────────────────────
-- W3: the test name and the five interpretation texts frozen when a report is validated.
-- Tenant-scoped, never global; one row per report (unique lab_report_id).
ALTER TABLE lab_report_frozen_contents ENABLE ROW LEVEL SECURITY;
ALTER TABLE lab_report_frozen_contents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lab_report_frozen_contents_tenant_isolation ON lab_report_frozen_contents;
CREATE POLICY lab_report_frozen_contents_tenant_isolation ON lab_report_frozen_contents
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ═══════════════════════════════════════════════════════════════════════════════
-- RADIOLOGY (New Radiology Flow) — parallel catalogue + processing tree.
-- Mirrors lab_test / branch_lab_* / order_samples / accession_settings.
-- ═══════════════════════════════════════════════════════════════════════════════

-- ── radiology_tests ───────────────────────────────────────────────────────────
-- Tenant rows isolate by tenant_id; SITE_ADMIN templates (tenant_id NULL) readable
-- under the seed/site-admin NULL context, mirroring lab_test.
ALTER TABLE radiology_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_tests_tenant_isolation ON radiology_tests;
CREATE POLICY radiology_tests_tenant_isolation ON radiology_tests
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );
CREATE UNIQUE INDEX IF NOT EXISTS radiology_test_md_name_active_unique
  ON radiology_tests (tenant_id, master_data_id, test_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS radiology_test_md_code_active_unique
  ON radiology_tests (tenant_id, master_data_id, test_code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS radiology_test_siteadmin_name_active_unique
  ON radiology_tests (test_name) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';
CREATE UNIQUE INDEX IF NOT EXISTS radiology_test_siteadmin_code_active_unique
  ON radiology_tests (test_code) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';
ALTER TABLE radiology_tests DROP CONSTRAINT IF EXISTS chk_radiology_test_price_max_lte_msrp;
ALTER TABLE radiology_tests ADD CONSTRAINT chk_radiology_test_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE radiology_tests DROP CONSTRAINT IF EXISTS chk_radiology_test_price_min_lte_max;
ALTER TABLE radiology_tests ADD CONSTRAINT chk_radiology_test_price_min_lte_max
  CHECK (price_minimum <= price_maximum);
ALTER TABLE radiology_tests DROP CONSTRAINT IF EXISTS chk_radiology_test_discount_cap_range;
ALTER TABLE radiology_tests ADD CONSTRAINT chk_radiology_test_discount_cap_range
  CHECK (discount_cap_pct BETWEEN 0 AND 100);

-- ── radiology_panels ──────────────────────────────────────────────────────────
ALTER TABLE radiology_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_panels_tenant_isolation ON radiology_panels;
CREATE POLICY radiology_panels_tenant_isolation ON radiology_panels
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );
CREATE UNIQUE INDEX IF NOT EXISTS radiology_panel_md_name_active_unique
  ON radiology_panels (tenant_id, master_data_id, panel_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS radiology_panel_md_code_active_unique
  ON radiology_panels (tenant_id, master_data_id, panel_code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS radiology_panel_siteadmin_name_active_unique
  ON radiology_panels (panel_name) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';
CREATE UNIQUE INDEX IF NOT EXISTS radiology_panel_siteadmin_code_active_unique
  ON radiology_panels (panel_code) WHERE deleted_at IS NULL AND source = 'SITE_ADMIN';
ALTER TABLE radiology_panels DROP CONSTRAINT IF EXISTS chk_radiology_panel_price_max_lte_msrp;
ALTER TABLE radiology_panels ADD CONSTRAINT chk_radiology_panel_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE radiology_panels DROP CONSTRAINT IF EXISTS chk_radiology_panel_price_min_lte_max;
ALTER TABLE radiology_panels ADD CONSTRAINT chk_radiology_panel_price_min_lte_max
  CHECK (price_minimum <= price_maximum);

-- ── radiology_panel_tests ─────────────────────────────────────────────────────
ALTER TABLE radiology_panel_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_panel_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_panel_tests_tenant_isolation ON radiology_panel_tests;
CREATE POLICY radiology_panel_tests_tenant_isolation ON radiology_panel_tests
  USING (tenant_id = current_tenant_id() OR tenant_id IS NULL)
  WITH CHECK (
    tenant_id = current_tenant_id()
    OR (tenant_id IS NULL AND current_tenant_id() IS NULL)
  );
CREATE UNIQUE INDEX IF NOT EXISTS radiology_panel_test_active_unique
  ON radiology_panel_tests (radiology_panel_id, radiology_test_id) WHERE deleted_at IS NULL;

-- ── branch_radiology_tests ────────────────────────────────────────────────────
ALTER TABLE branch_radiology_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_radiology_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_radiology_tests_tenant_isolation ON branch_radiology_tests;
CREATE POLICY branch_radiology_tests_tenant_isolation ON branch_radiology_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_test_default_per_source_unique
  ON branch_radiology_tests (tenant_id, branch_id, list_id, source_radiology_test_id)
  WHERE is_default AND deleted_at IS NULL;
ALTER TABLE branch_radiology_tests DROP CONSTRAINT IF EXISTS chk_branch_radiology_test_price_max_lte_msrp;
ALTER TABLE branch_radiology_tests ADD CONSTRAINT chk_branch_radiology_test_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE branch_radiology_tests DROP CONSTRAINT IF EXISTS chk_branch_radiology_test_price_min_lte_max;
ALTER TABLE branch_radiology_tests ADD CONSTRAINT chk_branch_radiology_test_price_min_lte_max
  CHECK (price_minimum <= price_maximum);
ALTER TABLE branch_radiology_tests DROP CONSTRAINT IF EXISTS chk_branch_radiology_test_discount_cap_range;
ALTER TABLE branch_radiology_tests ADD CONSTRAINT chk_branch_radiology_test_discount_cap_range
  CHECK (discount_cap_pct BETWEEN 0 AND 100);

-- ── branch_radiology_test_lists ───────────────────────────────────────────────
ALTER TABLE branch_radiology_test_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_radiology_test_lists FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_radiology_test_lists_tenant_isolation ON branch_radiology_test_lists;
CREATE POLICY branch_radiology_test_lists_tenant_isolation ON branch_radiology_test_lists
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_test_list_name_active_unique
  ON branch_radiology_test_lists (tenant_id, branch_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_test_list_default_active_unique
  ON branch_radiology_test_lists (tenant_id, branch_id) WHERE is_default AND deleted_at IS NULL;

-- ── branch_radiology_panels ───────────────────────────────────────────────────
ALTER TABLE branch_radiology_panels ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_radiology_panels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_radiology_panels_tenant_isolation ON branch_radiology_panels;
CREATE POLICY branch_radiology_panels_tenant_isolation ON branch_radiology_panels
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_panel_default_per_source_unique
  ON branch_radiology_panels (tenant_id, branch_id, list_id, source_radiology_panel_id)
  WHERE is_default AND deleted_at IS NULL;
ALTER TABLE branch_radiology_panels DROP CONSTRAINT IF EXISTS chk_branch_radiology_panel_price_max_lte_msrp;
ALTER TABLE branch_radiology_panels ADD CONSTRAINT chk_branch_radiology_panel_price_max_lte_msrp
  CHECK (price_maximum <= price_msrp);
ALTER TABLE branch_radiology_panels DROP CONSTRAINT IF EXISTS chk_branch_radiology_panel_price_min_lte_max;
ALTER TABLE branch_radiology_panels ADD CONSTRAINT chk_branch_radiology_panel_price_min_lte_max
  CHECK (price_minimum <= price_maximum);

-- ── branch_radiology_panel_tests ──────────────────────────────────────────────
ALTER TABLE branch_radiology_panel_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_radiology_panel_tests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_radiology_panel_tests_tenant_isolation ON branch_radiology_panel_tests;
CREATE POLICY branch_radiology_panel_tests_tenant_isolation ON branch_radiology_panel_tests
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_panel_test_active_unique
  ON branch_radiology_panel_tests (tenant_id, branch_radiology_panel_id, branch_radiology_test_id)
  WHERE deleted_at IS NULL;

-- ── branch_radiology_panel_lists ──────────────────────────────────────────────
ALTER TABLE branch_radiology_panel_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_radiology_panel_lists FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS branch_radiology_panel_lists_tenant_isolation ON branch_radiology_panel_lists;
CREATE POLICY branch_radiology_panel_lists_tenant_isolation ON branch_radiology_panel_lists
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_panel_list_name_active_unique
  ON branch_radiology_panel_lists (tenant_id, branch_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS branch_radiology_panel_list_default_active_unique
  ON branch_radiology_panel_lists (tenant_id, branch_id) WHERE is_default AND deleted_at IS NULL;

-- ── radiology_reporting_doctors ───────────────────────────────────────────────
ALTER TABLE radiology_reporting_doctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_reporting_doctors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_reporting_doctors_tenant_isolation ON radiology_reporting_doctors;
CREATE POLICY radiology_reporting_doctors_tenant_isolation ON radiology_reporting_doctors
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS radiology_reporting_doctor_regno_active_unique
  ON radiology_reporting_doctors (tenant_id, registration_no) WHERE deleted_at IS NULL;

-- ── radiology_outsource_centers ───────────────────────────────────────────────
ALTER TABLE radiology_outsource_centers ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_outsource_centers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_outsource_centers_tenant_isolation ON radiology_outsource_centers;
CREATE POLICY radiology_outsource_centers_tenant_isolation ON radiology_outsource_centers
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS radiology_outsource_center_name_active_unique
  ON radiology_outsource_centers (tenant_id, center_name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS radiology_outsource_center_code_active_unique
  ON radiology_outsource_centers (tenant_id, code) WHERE deleted_at IS NULL;

-- ── radiology_studies ─────────────────────────────────────────────────────────
ALTER TABLE radiology_studies ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_studies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_studies_tenant_isolation ON radiology_studies;
CREATE POLICY radiology_studies_tenant_isolation ON radiology_studies
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS radiology_studies_tenant_study_no_active_unique
  ON radiology_studies (tenant_id, study_no) WHERE deleted_at IS NULL;

-- ── radiology_study_status_history ────────────────────────────────────────────
ALTER TABLE radiology_study_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_study_status_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_study_status_history_tenant_isolation ON radiology_study_status_history;
CREATE POLICY radiology_study_status_history_tenant_isolation ON radiology_study_status_history
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── radiology_settings ────────────────────────────────────────────────────────
ALTER TABLE radiology_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_settings_tenant_isolation ON radiology_settings;
CREATE POLICY radiology_settings_tenant_isolation ON radiology_settings
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── radiology_certificates ────────────────────────────────────────────────────
ALTER TABLE radiology_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_certificates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_certificates_tenant_isolation ON radiology_certificates;
CREATE POLICY radiology_certificates_tenant_isolation ON radiology_certificates
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS radiology_certificate_md_name_active_unique
  ON radiology_certificates (tenant_id, master_data_id, name) WHERE deleted_at IS NULL;

-- ── radiology_certificates_issued ─────────────────────────────────────────────
ALTER TABLE radiology_certificates_issued ENABLE ROW LEVEL SECURITY;
ALTER TABLE radiology_certificates_issued FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS radiology_certificates_issued_tenant_isolation ON radiology_certificates_issued;
CREATE POLICY radiology_certificates_issued_tenant_isolation ON radiology_certificates_issued
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── sample_master_entries ─────────────────────────────────────────────────────
-- Sample Names / Sample Types managed in Accession Settings. Tenant-scoped, never global. The partial unique index is what
-- stops duplicates: the key ignores capitals, spacing and punctuation (see src/modules/sample-master/sample-key.util.ts).
ALTER TABLE sample_master_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample_master_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sample_master_entries_tenant_isolation ON sample_master_entries;
CREATE POLICY sample_master_entries_tenant_isolation ON sample_master_entries
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS sample_master_entries_key_active_unique
  ON sample_master_entries (tenant_id, kind, normalized_key) WHERE deleted_at IS NULL;

-- ── incidents ─────────────────────────────────────────────────────────────────
-- Incident Reporting & CAPA. Tenant-scoped; branch_id (nullable) narrows to the
-- branch an incident occurred at. The ref "INC-YYYY-NNNN" is unique per tenant
-- (plain unique index below spans soft-deleted rows too, so a ref is never reused).
ALTER TABLE incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE incidents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incidents_tenant_isolation ON incidents;
CREATE POLICY incidents_tenant_isolation ON incidents
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── incident_history ──────────────────────────────────────────────────────────
ALTER TABLE incident_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incident_history_tenant_isolation ON incident_history;
CREATE POLICY incident_history_tenant_isolation ON incident_history
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── incident_attachments ──────────────────────────────────────────────────────
ALTER TABLE incident_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_attachments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incident_attachments_tenant_isolation ON incident_attachments;
CREATE POLICY incident_attachments_tenant_isolation ON incident_attachments
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ── patient_wallets ────────────────────────────────────────────────────────────
-- Patient prepaid wallets (ports the legacy `wallet` table). Tenant-scoped;
-- branch_id (nullable) is the branch the wallet was registered at. The partial
-- unique index enforces exactly ONE active wallet per patient per tenant (a
-- soft-deleted wallet never blocks re-registration).
ALTER TABLE patient_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_wallets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_wallets_tenant_isolation ON patient_wallets;
CREATE POLICY patient_wallets_tenant_isolation ON patient_wallets
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
CREATE UNIQUE INDEX IF NOT EXISTS patient_wallets_tenant_patient_active_unique
  ON patient_wallets (tenant_id, patient_id) WHERE deleted_at IS NULL;

-- ── patient_wallet_transactions ────────────────────────────────────────────────
-- Append-only wallet ledger (ports `wallet_transaction`). Tenant-scoped +
-- branch-aware; each row carries the running balance after the entry.
ALTER TABLE patient_wallet_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_wallet_transactions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS patient_wallet_transactions_tenant_isolation ON patient_wallet_transactions;
CREATE POLICY patient_wallet_transactions_tenant_isolation ON patient_wallet_transactions
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
