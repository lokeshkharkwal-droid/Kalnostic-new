/**
 * READ-ONLY audit of Sample Names and Sample Types, per tenant. Changes nothing: every query runs in a READ ONLY transaction.
 *
 * Works before the migration `20261228100100_add_sample_master_entries` (what is typed on tests and orders) and after it (the
 * lists of Accession Settings as well), so run it on production once before the deploy and once after.
 *
 * For each tenant it prints, for Sample Names and Sample Types:
 *   - every value in use, with how many lab tests, order samples and unpublished reports use it, and its status in the list;
 *   - SAME NAME, SEVERAL SPELLINGS: differ only in capitals, spaces or punctuation (the migration gives lab tests one spelling);
 *   - LOOKALIKES: may mean the same sample ("Serum" / "Serum (SST)"). Nothing merges them: a person decides, with Merge in
 *     Business Admin > Business Settings > Accession Settings;
 *   - after the migration: listed values nothing uses, and rows that are not linked to a list entry.
 *
 * Run:
 *   pnpm audit:sample-master                          (every tenant that has lab tests or order samples)
 *   pnpm audit:sample-master -- --tenant <id>
 *   pnpm audit:sample-master -- --unused              (also names the unused entries, not only their number)
 */
import { Prisma, PrismaClient } from '@prisma/client';
import {
  sampleKey,
  sampleKeySql,
} from '../src/modules/sample-master/sample-key.util';

const prisma = new PrismaClient();
const out = (line = ''): void => console.log(line);

interface Used {
  value: string;
  tests: number;
  samples: number;
  unpublished: number;
}
interface Entry {
  name: string;
  key: string;
  active: boolean;
}
const KINDS = [
  {
    kind: 'SAMPLE_NAME',
    title: 'Sample Names',
    text: 'sample_name',
    id: 'sample_name_id',
  },
  {
    kind: 'SAMPLE_TYPE',
    title: 'Sample Types',
    text: 'sample_type',
    id: 'sample_type_id',
  },
] as const;

function argument(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** All words of one are in the other: "Serum" and "Serum (SST)". */
function lookalike(a: string, b: string): boolean {
  const x = new Set(sampleKey(a).split(' '));
  const y = new Set(sampleKey(b).split(' '));
  const [few, many] = x.size <= y.size ? [x, y] : [y, x];
  return [...few].every((w) => many.has(w));
}

async function auditTenant(
  tenant: { id: string; name: string },
  migrated: boolean,
  showUnused: boolean,
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenant.id}, true)`;
      const lines: string[] = [];
      for (const k of KINDS) {
        const col = Prisma.raw(k.text);
        const used = await tx.$queryRaw<Used[]>`
          WITH t AS (
            SELECT s.${col} AS value, count(DISTINCT t.id)::int AS n
            FROM lab_test_samples s JOIN lab_test t ON t.id = s.lab_test_id AND t.deleted_at IS NULL
            WHERE s.tenant_id = ${tenant.id} AND s.deleted_at IS NULL AND btrim(coalesce(s.${col}, '')) <> '' GROUP BY 1
          ), o AS (
            SELECT s.${col} AS value, count(DISTINCT s.id)::int AS n,
              count(DISTINCT (st.order_item_id, st.lab_test_id)) FILTER (
                WHERE st.id IS NOT NULL AND ord.status::text <> 'CANCELLED' AND s.status::text <> 'CANCELLED'
                  AND NOT EXISTS (SELECT 1 FROM lab_reports r WHERE r.order_item_id = st.order_item_id AND r.deleted_at IS NULL
                    AND (r.member_branch_lab_test_id IS NULL OR r.lab_test_id = st.lab_test_id) AND r.status::text = 'PUBLISHED')
              )::int AS open
            FROM order_samples s
            JOIN orders ord ON ord.id = s.order_id AND ord.deleted_at IS NULL
            LEFT JOIN order_sample_tests st ON st.sample_id = s.id AND st.deleted_at IS NULL
            WHERE s.tenant_id = ${tenant.id} AND s.deleted_at IS NULL AND btrim(coalesce(s.${col}, '')) <> '' GROUP BY 1
          )
          SELECT coalesce(t.value, o.value) AS value, coalesce(t.n, 0) AS tests, coalesce(o.n, 0) AS samples,
            coalesce(o.open, 0) AS unpublished
          FROM t FULL JOIN o ON o.value = t.value ORDER BY 2 DESC, 3 DESC, 1`;
        const entries = migrated
          ? await tx.$queryRaw<Entry[]>`
              SELECT name, normalized_key AS key, is_active AS active FROM sample_master_entries
              WHERE tenant_id = ${tenant.id} AND kind::text = ${k.kind} AND deleted_at IS NULL ORDER BY name`
          : [];
        const byKey = new Map(entries.map((e) => [e.key, e]));
        const status = (value: string): string => {
          if (!migrated) return '';
          const e = byKey.get(sampleKey(value));
          return !e ? 'NOT LISTED' : e.active ? 'enabled' : 'disabled';
        };

        lines.push(
          '',
          `  ${k.title}: ${used.length} in use${migrated ? `, ${entries.length} listed (${entries.filter((e) => e.active).length} enabled)` : ''}`,
        );
        for (const u of used) {
          lines.push(
            `    ${u.value.padEnd(34)} ${String(u.tests).padStart(5)} tests ${String(u.samples).padStart(7)} order samples ${String(u.unpublished).padStart(6)} unpublished  ${status(u.value)}`,
          );
        }

        const spellings = new Map<string, string[]>();
        for (const u of used) {
          const key = sampleKey(u.value);
          spellings.set(key, [...(spellings.get(key) ?? []), u.value]);
        }
        const variants = [...spellings.values()].filter((v) => v.length > 1);
        if (variants.length > 0) {
          lines.push('    SAME NAME, SEVERAL SPELLINGS:');
          for (const v of variants)
            lines.push(`      ${v.map((x) => `"${x}"`).join(' = ')}`);
        }
        const names = [...spellings.values()].map((v) => v[0]!);
        const pairs = names.flatMap((a, i) =>
          names.slice(i + 1).flatMap((b) => (lookalike(a, b) ? [[a, b]] : [])),
        );
        if (pairs.length > 0) {
          lines.push('    LOOKALIKES (a person decides):');
          for (const [a, b] of pairs) lines.push(`      "${a}" ~ "${b}"`);
        }

        if (!migrated) continue;
        const inUse = new Set(spellings.keys());
        const unused = entries.filter((e) => !inUse.has(e.key));
        lines.push(
          `    listed but not used: ${unused.length}${showUnused && unused.length > 0 ? ` (${unused.map((e) => e.name).join(', ')})` : ''}`,
        );
        // A row is linked when its id points at a live entry; a blank text needs no link.
        const [loose] = await tx.$queryRaw<
          { tests: number; samples: number }[]
        >`
          SELECT
            (SELECT count(*)::int FROM lab_test_samples s WHERE s.tenant_id = ${tenant.id} AND s.deleted_at IS NULL
              AND ${sampleKeySql(Prisma.sql`coalesce(s.${col}, '')`)} <> '' AND s.${Prisma.raw(k.id)} IS NULL) AS tests,
            (SELECT count(*)::int FROM order_samples s WHERE s.tenant_id = ${tenant.id} AND s.deleted_at IS NULL
              AND ${sampleKeySql(Prisma.sql`coalesce(s.${col}, '')`)} <> '' AND s.${Prisma.raw(k.id)} IS NULL) AS samples`;
        lines.push(
          `    not linked to an entry: ${loose!.tests} test samples, ${loose!.samples} order samples`,
        );
      }
      out(`\n=== ${tenant.name} (${tenant.id})`);
      lines.forEach((l) => out(l));
    },
    { maxWait: 10_000, timeout: 120_000 },
  );
}

async function main(): Promise<void> {
  const only = argument('--tenant');
  const [table] = await prisma.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass('sample_master_entries') IS NOT NULL AS found`;
  const tenants = await prisma.tenant.findMany({
    where: { deletedAt: null, ...(only ? { id: only } : {}) },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
  out(
    `${tenants.length} tenant(s); the Sample Names / Types lists ${table!.found ? 'exist' : 'do NOT exist yet (before the migration)'}`,
  );
  for (const t of tenants)
    await auditTenant(t, table!.found, process.argv.includes('--unused'));
}

main()
  .catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
