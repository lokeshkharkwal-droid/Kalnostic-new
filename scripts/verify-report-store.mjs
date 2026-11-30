/**
 * Verification probe for the usage-report snapshot store. Connects as the DB
 * superuser (bypasses RLS) and reports CURRENT-month coverage so we can prove the
 * cron wrote complete data for every tenant. Read-only.
 *
 * The "current month" is the most-recent date_transaction bucket. All timestamp
 * work stays inside SQL (the column is `timestamp without time zone`, so binding a
 * JS Date param compares through the session tz and misses — we avoid that).
 *
 * Usage: node scripts/verify-report-store.mjs
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const totalTenants = await prisma.tenant.count({ where: { deletedAt: null } });

  const agg = await prisma.$queryRawUnsafe(`
    WITH cur AS (
      SELECT max(date_transaction) AS m
      FROM business_subscription_report WHERE report_type = 'monthly'
    )
    SELECT
      to_char((SELECT m FROM cur), 'YYYY-MM-DD HH24:MI:SS')        AS bucket,
      count(DISTINCT tenant_id) FILTER (WHERE status = 1)          AS tenants_active,
      count(*)                  FILTER (WHERE status = 1)          AS rows_active,
      count(*)                  FILTER (WHERE status = 0)          AS rows_inactive,
      count(DISTINCT feature_code) FILTER (WHERE status = 1)       AS distinct_features_active,
      to_char(max(created_at) FILTER (WHERE status = 1), 'YYYY-MM-DD HH24:MI:SS') AS max_created_active,
      to_char(min(created_at) FILTER (WHERE status = 1), 'YYYY-MM-DD HH24:MI:SS') AS min_created_active
    FROM business_subscription_report
    WHERE report_type = 'monthly' AND date_transaction = (SELECT m FROM cur)`);

  const dist = await prisma.$queryRawUnsafe(`
    WITH cur AS (
      SELECT max(date_transaction) AS m
      FROM business_subscription_report WHERE report_type = 'monthly'
    )
    SELECT active_rows, count(*)::int AS num_tenants
    FROM (
      SELECT tenant_id, count(*)::int AS active_rows
      FROM business_subscription_report
      WHERE report_type = 'monthly' AND status = 1
        AND date_transaction = (SELECT m FROM cur)
      GROUP BY tenant_id
    ) t
    GROUP BY active_rows
    ORDER BY active_rows`);

  const a = agg[0];
  console.log(`── Snapshot store — current month (bucket ${a.bucket}) ──`);
  console.log(`tenants in system (not deleted): ${totalTenants}`);
  console.log(`tenants with ACTIVE current-month rows: ${a.tenants_active}`);
  console.log(`active rows: ${a.rows_active} | superseded (status=0) rows: ${a.rows_inactive}`);
  console.log(`distinct feature codes (active): ${a.distinct_features_active}`);
  console.log(`active-row created_at range: ${a.min_created_active}  →  ${a.max_created_active}`);
  console.log(`per-tenant active-row count distribution:`);
  for (const r of dist) {
    console.log(`   ${r.active_rows} rows  ×  ${r.num_tenants} tenants`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
