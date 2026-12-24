/**
 * Seed the lab-test metadata dictionary (`LabMetaCode`) from the legacy
 * EzHealthTrack `lab_master_codes` table — the Master Data editor's dropdown
 * option lists (methods, result units, sample types, result values, and the
 * gender/range/age option lists).
 *
 * PLATFORM-LEVEL reference data: one global table, no tenant scope. The seed is
 * IDEMPOTENT — it upserts on `(type, code)`, so a re-run refreshes labels/flags
 * and fills gaps without duplicating. Two legacy dictionaries map to one of ours
 * (`lab_test_sample` + `lab_test_typical_sample_type` → `SAMPLE_TYPE`); the first
 * occurrence of a `(type, code)` wins.
 *
 * Configuration (env vars — not validated by the app schema):
 *   Legacy MySQL — `LEGACY_MYSQL_URL` or the discrete `LEGACY_MYSQL_HOST/_PORT/
 *   _USER/_PASSWORD/_DATABASE` parts (same as `migrate-ezhealthtrack.ts`).
 *   DRY_RUN=1  — read + classify only; write nothing; still prints the report.
 *
 * Run:  pnpm seed:lab-meta-codes           (writes)
 *       DRY_RUN=1 pnpm seed:lab-meta-codes  (preview only)
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { LabMetaCodeType } from '@prisma/client';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  connectLegacy,
  envFlag,
  intOrNull,
  messageOf,
  str,
  type LegacyRow,
} from '../src/modules/legacy-import/legacy-db';

const logger = new Logger('LabMetaCodeSeed');

/**
 * Legacy `lab_master_codes.type` → our dictionary enum. A type not listed here is
 * counted and skipped (reported under `skippedTypes`), never guessed.
 */
const TYPE_MAP: Record<string, LabMetaCodeType> = {
  lab_test_method: LabMetaCodeType.METHOD,
  lab_test_result_unit: LabMetaCodeType.RESULT_UNIT,
  lab_test_sample: LabMetaCodeType.SAMPLE_TYPE,
  lab_test_typical_sample_type: LabMetaCodeType.SAMPLE_TYPE,
  lab_test_result_value: LabMetaCodeType.RESULT_VALUE,
  lab_test_gender: LabMetaCodeType.GENDER,
  lab_test_gender_option: LabMetaCodeType.GENDER_OPTION,
  lab_test_age_range: LabMetaCodeType.AGE_RANGE_UNIT,
  lab_test_age_range_option: LabMetaCodeType.AGE_RANGE_OPTION,
  lab_test_range_option: LabMetaCodeType.RANGE_OPTION,
  lab_test_completion_time: LabMetaCodeType.COMPLETION_TIME_UNIT,
};

interface SeedReport {
  dryRun: boolean;
  totalLegacyRows: number;
  byType: Record<string, { created: number; updated: number }>;
  skippedTypes: Record<string, number>;
  skippedBlank: number;
  duplicateCollapsed: number;
}

async function main(): Promise<void> {
  const dryRun = envFlag('DRY_RUN');

  const mysql = await connectLegacy();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);

  const report: SeedReport = {
    dryRun,
    totalLegacyRows: 0,
    byType: {},
    skippedTypes: {},
    skippedBlank: 0,
    duplicateCollapsed: 0,
  };

  try {
    const [rows] = await mysql.query<LegacyRow[]>(
      `SELECT id, type, code_id, code_name, code_type, status
         FROM lab_master_codes
        ORDER BY type, id`,
    );
    report.totalLegacyRows = rows.length;

    // Per-type running position, so the dictionary keeps its legacy display order.
    const sortCounters = new Map<LabMetaCodeType, number>();
    // (type, code) already handled this run — collapses the merged dictionaries.
    const seen = new Set<string>();

    for (const r of rows) {
      const legacyType = str(r.type);
      if (!legacyType) continue;

      const mapped = TYPE_MAP[legacyType];
      if (!mapped) {
        report.skippedTypes[legacyType] =
          (report.skippedTypes[legacyType] ?? 0) + 1;
        continue;
      }

      // `code_id` is the stable form value, `code_name` the display label; fall
      // back to whichever is present when one is blank.
      const code = str(r.code_id) ?? str(r.code_name);
      const label = str(r.code_name) ?? str(r.code_id);
      if (!code || !label) {
        report.skippedBlank += 1;
        continue;
      }

      const key = `${mapped}|${code}`;
      if (seen.has(key)) {
        report.duplicateCollapsed += 1;
        continue;
      }
      seen.add(key);

      const sortOrder = sortCounters.get(mapped) ?? 0;
      sortCounters.set(mapped, sortOrder + 1);

      const codeType = str(r.code_type);
      const legacyId = intOrNull(r.id);
      // EzHealthTrack marks a removed code with status 2; everything else is live.
      const isActive = intOrNull(r.status) !== 2;

      const bucket = (report.byType[mapped] ??= { created: 0, updated: 0 });

      // Resolve created-vs-updated for an accurate report (read-only in dry run).
      const existing = await prisma.labMetaCode.findUnique({
        where: { type_code: { type: mapped, code } },
        select: { id: true },
      });

      if (existing) {
        if (!dryRun) {
          await prisma.labMetaCode.update({
            where: { id: existing.id },
            data: { label, codeType, sortOrder, isActive, legacyId, deletedAt: null },
          });
        }
        bucket.updated += 1;
      } else {
        if (!dryRun) {
          await prisma.labMetaCode.create({
            data: { type: mapped, code, label, codeType, sortOrder, isActive, legacyId },
          });
        }
        bucket.created += 1;
      }
    }
  } finally {
    await mysql.end();
    await app.close();
  }

  writeReport(report);
  const totals = Object.values(report.byType).reduce(
    (a, b) => ({ created: a.created + b.created, updated: a.updated + b.updated }),
    { created: 0, updated: 0 },
  );
  logger.log(
    `${dryRun ? '[DRY RUN] ' : ''}lab-meta-codes: +${totals.created} created, ` +
      `${totals.updated} updated across ${Object.keys(report.byType).length} dictionaries ` +
      `(skippedTypes ${Object.keys(report.skippedTypes).length}, ` +
      `blank ${report.skippedBlank}, dupes ${report.duplicateCollapsed}).`,
  );
}

function writeReport(report: SeedReport): void {
  const dir = join(__dirname, 'out');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'lab-meta-codes-seed-report.json');
  writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
  logger.log(`Report written to ${file}`);
}

main().catch((e) => {
  logger.error(messageOf(e), e instanceof Error ? e.stack : undefined);
  process.exit(1);
});
