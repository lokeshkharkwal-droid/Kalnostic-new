/**
 * EzHealthTrack → Kalnostics-New LAB TEST META migration runner.
 *
 * Migrates ONE legacy business's lab tests (the `lab_test` rows + their
 * `sample_meta` JSON: samples, parameters, reference ranges/values) into the
 * target tenant's **Tenant Master Data**, REUSING the real `LabTestService.create`
 * so every DTO rule, invariant check, RLS scope and version-history stamp behaves
 * exactly as in production. Transform logic + fidelity notes live in
 * `ezht-lab-meta/transform.ts`.
 *
 * SAFE BY DEFAULT: a plain run is a DRY RUN — it reads legacy data, builds the
 * DTOs, records every generated/inferred/approximated/dropped field, and writes a
 * JSON report, but writes NOTHING to Postgres. Pass `APPLY=1` to actually import.
 * The import is IDEMPOTENT: a test already carrying its `legacy_lab_test_id` for
 * this tenant is skipped, so a re-run only fills gaps.
 *
 * Prerequisite: run `pnpm seed:lab-meta-codes` first so the dropdown dictionaries
 * exist, and ensure the target tenant exists (either migrated via `migrate:ezht`,
 * so it is resolvable by `legacy_tenant_id`, or pass `TARGET_TENANT_ID`).
 *
 * Configuration (env vars — not validated by the app schema):
 *   LEGACY_TENANT_ID   (required) source `lab_test.tenant_id` (the business id).
 *   TARGET_TENANT_ID   (optional) destination Kalnostics tenant UUID. Omit to
 *                      resolve it via `tenants.legacy_tenant_id = LEGACY_TENANT_ID`.
 *   Legacy MySQL       `LEGACY_MYSQL_URL` or the discrete `LEGACY_MYSQL_*` parts.
 *   APPLY=1            actually write (default: dry run).
 *   EZHT_ACTOR_ID      version-history author label (default 'ezht-lab-meta-migration').
 *   MIGRATION_LAB_TEST_LIMIT  optional cap (trial run).
 *
 * Run:  pnpm migrate:ezht-lab-meta            (dry run → report only)
 *       APPLY=1 pnpm migrate:ezht-lab-meta    (import)
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { MasterDataService } from '../src/modules/master-data/master-data.service';
import { LabTestService } from '../src/modules/lab-test/lab-test.service';

import {
  connectLegacy,
  envFlag,
  envStr,
  intOrNull,
  messageOf,
  req,
  str,
  type LegacyRow,
} from './ezht-lab-meta/legacy-db';
import { transformLabTest } from './ezht-lab-meta/transform';
import type {
  FieldNote,
  LegacyLabTestRow,
  LegacySample,
  NoteLevel,
} from './ezht-lab-meta/sample-meta.types';

const logger = new Logger('EzhtLabMetaMigration');

interface TestOutcome {
  legacyId: number;
  testName: string;
  testCode: string;
  itemType: string;
  status: 'created' | 'skipped-existing' | 'skipped-radiology' | 'skipped-panel' | 'error';
  newId?: string;
  noteCounts: Record<NoteLevel, number>;
  notes: FieldNote[];
  error?: string;
}

interface RunReport {
  dryRun: boolean;
  legacyTenantId: number;
  targetTenantId: string | null;
  masterDataId: string | null;
  totals: {
    legacyRows: number;
    created: number;
    skippedExisting: number;
    skippedRadiology: number;
    skippedPanel: number;
    errors: number;
  };
  noteTotals: Record<NoteLevel, number>;
  tests: TestOutcome[];
}

/** Columns the transform would like from `lab_test`. The actual SELECT keeps only
 *  those that exist in this DB (EzHealthTrack column sets vary by version); any
 *  missing column simply reads as null via {@link coerceRow}. */
const DESIRED_COLUMNS = [
  'id', 'name', 'aka', 'code', 'primary_category', 'other_category',
  'completion_time_min', 'completion_time_min_type', 'completion_time_max', 'completion_time_max_type',
  'price_min', 'price_max', 'price_msrp', 'price_original', 'franchise_price',
  'lonic_code', 'tags', 'technical_info', 'patient_info', 'item_type',
  'is_public', 'is_dummy', 'is_bill_only', 'disable_discount', 'status', 'sample_meta',
];

function coerceRow(r: LegacyRow): LegacyLabTestRow {
  return {
    id: intOrNull(r.id) ?? 0,
    name: str(r.name),
    aka: str(r.aka),
    code: str(r.code),
    primary_category: str(r.primary_category),
    other_category: str(r.other_category),
    completion_time_min: str(r.completion_time_min),
    completion_time_min_type: str(r.completion_time_min_type),
    completion_time_max: str(r.completion_time_max),
    completion_time_max_type: str(r.completion_time_max_type),
    price_min: str(r.price_min),
    price_max: str(r.price_max),
    price_msrp: str(r.price_msrp),
    price_original: str(r.price_original),
    franchise_price: str(r.franchise_price),
    lonic_code: str(r.lonic_code),
    tags: str(r.tags),
    technical_info: str(r.technical_info),
    patient_info: str(r.patient_info),
    item_type: str(r.item_type),
    is_public: intOrNull(r.is_public),
    is_dummy: intOrNull(r.is_dummy),
    is_bill_only: intOrNull(r.is_bill_only),
    disable_discount: intOrNull(r.disable_discount),
    status: intOrNull(r.status),
  };
}

/** Parse the legacy `sample_meta` JSON into an array of samples (empty on blank
 *  or malformed input — malformed is reported by the caller). */
function decodeSampleMeta(raw: unknown): { samples: LegacySample[]; malformed: boolean } {
  const t = str(raw);
  if (!t) return { samples: [], malformed: false };
  try {
    const parsed: unknown = JSON.parse(t);
    if (Array.isArray(parsed)) return { samples: parsed as LegacySample[], malformed: false };
    return { samples: [], malformed: false };
  } catch {
    return { samples: [], malformed: true };
  }
}

function countNotes(notes: FieldNote[]): Record<NoteLevel, number> {
  const c: Record<NoteLevel, number> = { generated: 0, inferred: 0, approximated: 0, dropped: 0 };
  for (const n of notes) c[n.level] += 1;
  return c;
}

/** Heuristic: is this error a unique-conflict on test code/name? */
function isConflict(e: unknown): boolean {
  const code =
    typeof e === 'object' && e !== null && 'errorCode' in e
      ? String((e as { errorCode?: unknown }).errorCode)
      : '';
  const msg = messageOf(e).toLowerCase();
  return (
    /CONFLICT|EXISTS|DUPLICATE|UNIQUE/i.test(code) ||
    msg.includes('already') ||
    msg.includes('unique') ||
    msg.includes('exists')
  );
}

async function main(): Promise<void> {
  const dryRun = !envFlag('APPLY');
  const legacyTenantId = Number(req('LEGACY_TENANT_ID'));
  if (!Number.isInteger(legacyTenantId)) {
    throw new Error('LEGACY_TENANT_ID must be an integer');
  }
  const explicitTarget = envStr('TARGET_TENANT_ID');
  const actorId = envStr('EZHT_ACTOR_ID') ?? 'ezht-lab-meta-migration';
  const limit = intOrNull(process.env.MIGRATION_LAB_TEST_LIMIT);

  const mysql = await connectLegacy();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const masterDataService = app.get(MasterDataService);
  const labTestService = app.get(LabTestService);

  const report: RunReport = {
    dryRun,
    legacyTenantId,
    targetTenantId: null,
    masterDataId: null,
    totals: {
      legacyRows: 0,
      created: 0,
      skippedExisting: 0,
      skippedRadiology: 0,
      skippedPanel: 0,
      errors: 0,
    },
    noteTotals: { generated: 0, inferred: 0, approximated: 0, dropped: 0 },
    tests: [],
  };

  try {
    // ── Resolve the destination tenant ───────────────────────────────────────
    let tenantId: string;
    if (explicitTarget) {
      const t = await prisma.tenant.findFirst({
        where: { id: explicitTarget, deletedAt: null },
        select: { id: true },
      });
      if (!t) throw new Error(`TARGET_TENANT_ID ${explicitTarget} not found`);
      tenantId = t.id;
    } else {
      const t = await prisma.tenant.findFirst({
        where: { legacyTenantId, deletedAt: null },
        select: { id: true },
      });
      if (!t) {
        throw new Error(
          `No tenant with legacy_tenant_id=${legacyTenantId}. Run \`pnpm migrate:ezht\` ` +
            `for this business first, or pass TARGET_TENANT_ID explicitly.`,
        );
      }
      tenantId = t.id;
    }
    report.targetTenantId = tenantId;

    // ── Resolve the Tenant Master Data container ─────────────────────────────
    const masterData = await prisma.runWithTenant(tenantId, () =>
      masterDataService.getOrCreateTenantMasterData(tenantId),
    );
    report.masterDataId = masterData.id;

    // ── Which legacy ids are already migrated? (idempotency) ─────────────────
    const existing = await prisma.runWithTenant(tenantId, () =>
      prisma.labTest.findMany({
        where: { tenantId, masterDataId: masterData.id, legacyLabTestId: { not: null }, deletedAt: null },
        select: { legacyLabTestId: true },
      }),
    );
    const done = new Set(existing.map((e) => e.legacyLabTestId));

    // ── Read the legacy lab tests for this business ──────────────────────────
    // Keep only columns that actually exist in this DB (sets vary by version).
    const [colRows] = await mysql.query<LegacyRow[]>(
      "SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'lab_test'",
    );
    const have = new Set(colRows.map((r) => String(r.c ?? '').toLowerCase()));
    const cols = DESIRED_COLUMNS.filter((c) => have.has(c));
    const [rows] = await mysql.query<LegacyRow[]>(
      `SELECT ${cols.map((c) => `\`${c}\``).join(', ')} FROM lab_test
        WHERE tenant_id = ? AND status = 1
        ORDER BY id`,
      [legacyTenantId],
    );
    report.totals.legacyRows = rows.length;
    const targetRows = limit ? rows.slice(0, limit) : rows;

    for (const raw of targetRows) {
      const row = coerceRow(raw);
      const { samples, malformed } = decodeSampleMeta(raw.sample_meta);
      const { dto, notes, itemType } = transformLabTest(row, samples);
      if (malformed) {
        notes.push({ level: 'dropped', path: 'sample_meta', detail: 'sample_meta JSON was malformed; imported header only' });
      }

      const outcome: TestOutcome = {
        legacyId: row.id,
        testName: dto.testName,
        testCode: dto.testCode,
        itemType,
        status: 'created',
        noteCounts: countNotes(notes),
        notes,
      };

      // Route by legacy item_type — only diagnostic tests become LabTests here.
      const kind = itemType.toLowerCase();
      if (kind === 'radiology') {
        outcome.status = 'skipped-radiology';
        report.totals.skippedRadiology += 1;
        report.tests.push(outcome);
        continue;
      }
      if (kind === 'panel') {
        outcome.status = 'skipped-panel';
        report.totals.skippedPanel += 1;
        report.tests.push(outcome);
        continue;
      }
      if (done.has(row.id)) {
        outcome.status = 'skipped-existing';
        report.totals.skippedExisting += 1;
        report.tests.push(outcome);
        continue;
      }

      for (const n of notes) report.noteTotals[n.level] += 1;

      if (dryRun) {
        report.totals.created += 1; // "would create"
        report.tests.push(outcome);
        continue;
      }

      try {
        const created = await createWithCodeRetry(
          prisma,
          labTestService,
          masterData.id,
          tenantId,
          actorId,
          dto,
          row.id,
        );
        // Stamp provenance for idempotent re-runs (the DTO/service don't carry it).
        await prisma.runWithTenant(tenantId, () =>
          prisma.labTest.update({
            where: { id: created.id },
            data: { legacyLabTestId: row.id },
          }),
        );
        outcome.newId = created.id;
        report.totals.created += 1;
      } catch (e) {
        outcome.status = 'error';
        outcome.error = messageOf(e);
        report.totals.errors += 1;
      }
      report.tests.push(outcome);
    }
  } finally {
    await mysql.end();
    await app.close();
  }

  writeReport(report);
  const t = report.totals;
  logger.log(
    `${dryRun ? '[DRY RUN] ' : ''}lab tests: ${dryRun ? 'would create' : 'created'} ${t.created}, ` +
      `skipped existing ${t.skippedExisting}, radiology ${t.skippedRadiology}, panel ${t.skippedPanel}, ` +
      `errors ${t.errors} (of ${t.legacyRows} legacy rows). ` +
      `Notes: gen ${report.noteTotals.generated}, inf ${report.noteTotals.inferred}, ` +
      `approx ${report.noteTotals.approximated}, dropped ${report.noteTotals.dropped}.`,
  );
  if (dryRun) {
    logger.log('Dry run — nothing written. Re-run with APPLY=1 to import.');
  }
}

/**
 * Create the lab test, retrying once with a legacy-id-suffixed code/name if the
 * first attempt hits a unique conflict (a duplicate test code or name in the
 * target master data).
 */
async function createWithCodeRetry(
  prisma: PrismaService,
  labTestService: LabTestService,
  masterDataId: string,
  tenantId: string,
  actorId: string,
  dto: ReturnType<typeof transformLabTest>['dto'],
  legacyId: number,
): Promise<{ id: string }> {
  try {
    return await prisma.runWithTenant(tenantId, () =>
      labTestService.create(masterDataId, tenantId, actorId, dto),
    );
  } catch (e) {
    if (!isConflict(e)) throw e;
    const retry = {
      ...dto,
      testCode: `${dto.testCode.slice(0, 44)}-${legacyId}`.slice(0, 50),
      testName: `${dto.testName} (${legacyId})`.slice(0, 255),
    };
    return prisma.runWithTenant(tenantId, () =>
      labTestService.create(masterDataId, tenantId, actorId, retry),
    );
  }
}

function writeReport(report: RunReport): void {
  const dir = join(__dirname, 'out');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `ezht-lab-meta-report.${report.legacyTenantId}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
  logger.log(`Report written to ${file}`);
}

main().catch((e) => {
  logger.error(messageOf(e), e instanceof Error ? e.stack : undefined);
  process.exit(1);
});
