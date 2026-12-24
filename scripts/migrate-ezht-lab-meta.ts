/**
 * EzHealthTrack → Kalnostics-New lab-meta migration CLI — a thin wrapper over
 * `LegacyImportService.importLegacyData` (the SAME code the SiteAdmin UI runs,
 * so there is exactly one migration implementation).
 *
 * Config (env vars):
 *   LEGACY_TENANT_ID   (required) source EzHealthTrack business id.
 *   TARGET_TENANT_ID   (optional) destination Kalnostics tenant UUID; omit to
 *                      resolve it via `tenants.legacy_tenant_id = LEGACY_TENANT_ID`.
 *   LEGACY_MYSQL_URL   or LEGACY_MYSQL_HOST/_PORT/_USER/_PASSWORD/_DATABASE.
 *   APPLY=1            actually write (default: dry run).
 *   MIGRATION_LAB_TEST_LIMIT  optional cap (trial run).
 *   EZHT_ACTOR_ID      version-history author label (default 'ezht-lab-meta-migration').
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
import { LegacyImportService } from '../src/modules/legacy-import/legacy-import.service';

const logger = new Logger('EzhtLabMetaMigration');

function req(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') throw new Error(`Missing required env var ${name}`);
  return v.trim();
}
function envFlag(name: string): boolean {
  const v = (process.env[name] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}
function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function main(): Promise<void> {
  const dryRun = !envFlag('APPLY');
  const legacyTenantId = Number(req('LEGACY_TENANT_ID'));
  if (!Number.isInteger(legacyTenantId)) {
    throw new Error('LEGACY_TENANT_ID must be an integer');
  }
  const explicitTarget = process.env.TARGET_TENANT_ID?.trim() || null;
  const limitRaw = process.env.MIGRATION_LAB_TEST_LIMIT;
  const limit = limitRaw ? Number(limitRaw) : null;
  const actorId = process.env.EZHT_ACTOR_ID?.trim() || 'ezht-lab-meta-migration';

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const service = app.get(LegacyImportService);
  try {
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
          `No tenant with legacy_tenant_id=${legacyTenantId}. Pass TARGET_TENANT_ID explicitly.`,
        );
      }
      tenantId = t.id;
    }

    const report = await service.importLegacyData(tenantId, legacyTenantId, actorId, {
      dryRun,
      limit,
      onProgress: (p) =>
        logger.log(
          `[${p.phase}] depts ${p.departmentsDone}/${p.departmentsTotal} | ` +
            `tests ${p.testsProcessed}/${p.testsTotal} | imported ${p.imported} ` +
            `skipped ${p.skipped} failed ${p.failed}`,
        ),
    });

    const dir = join(__dirname, 'out');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `ezht-lab-meta-report.${legacyTenantId}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
    logger.log(`Report written to ${file}`);

    const s = report.summary;
    logger.log(
      `${dryRun ? '[DRY RUN] ' : ''}departments: created ${s.departments.created}, reused ${s.departments.reused}; ` +
        `tests: ${dryRun ? 'would import' : 'imported'} ${s.tests.imported}, skipped ${s.tests.skipped} ` +
        `(existing ${s.tests.skippedExisting}, radiology ${s.tests.skippedRadiology}, panel ${s.tests.skippedPanel}), ` +
        `failed ${s.tests.failed} (of ${s.tests.total}); ` +
        `reference ranges: migrated ${s.referenceRanges.migrated}, skipped ${s.referenceRanges.skipped}.`,
    );
    if (dryRun) logger.log('Dry run — nothing written. Re-run with APPLY=1 to import.');
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  logger.error(messageOf(e), e instanceof Error ? e.stack : undefined);
  process.exit(1);
});
