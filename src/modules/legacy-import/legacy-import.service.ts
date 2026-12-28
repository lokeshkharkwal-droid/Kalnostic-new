import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BranchType,
  LegacyImportJob,
  LegacyImportJobStatus,
  Prisma,
} from '@prisma/client';
import { hostname } from 'node:os';
import type { Connection } from 'mysql2/promise';

import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';
import { DepartmentService } from '../department/department.service';
import { LabTestService } from '../lab-test/lab-test.service';
import {
  connectLegacy,
  intOrNull,
  messageOf,
  str,
  type LegacyRow,
} from './legacy-db';
import { transformLabTest } from './transform';
import type {
  FieldNote,
  LegacyLabTestRow,
  LegacySample,
} from './sample-meta.types';
import {
  LegacyImportAlreadyRunningException,
  LegacyImportJobNotFoundException,
  LegacyImportNoDataException,
  LegacyImportNotConfiguredException,
  LegacyImportTargetNotFoundException,
} from './exceptions/legacy-import.exceptions';

/** Live progress stored on the job row's `progress` JSON and polled by the UI. */
export interface LegacyImportProgress {
  phase: 'PREPARING' | 'DEPARTMENTS' | 'TESTS' | 'DONE' | 'FAILED';
  departmentsTotal: number;
  departmentsDone: number;
  testsTotal: number;
  testsProcessed: number;
  imported: number;
  skipped: number;
  failed: number;
}

/** A test intentionally NOT imported, with why (for the "Show Test" dialog). */
export interface SkippedTestInfo {
  legacyId: number;
  name: string;
  reason: string;
}

/** A test that genuinely failed to import (nothing was written), with the error. */
export interface FailedTestInfo {
  legacyId: number;
  name: string;
  error: string;
}

/**
 * Final summary (written to the job's `result` JSON on success). Counts reflect
 * ACTUAL outcomes: `imported` = rows that landed in the DB (a successful write is
 * never counted as a failure just because a later re-read/formatting step threw);
 * `failed` = genuine failures where nothing was written. Reference-range results
 * are tracked independently of lab-test results.
 */
export interface LegacyImportSummary {
  departments: { created: number; reused: number };
  tests: {
    total: number;
    imported: number;
    skipped: number;
    failed: number;
    skippedExisting: number;
    skippedRadiology: number;
    skippedPanel: number;
  };
  referenceRanges: {
    /** Reference ranges actually written (summed across imported tests). */
    migrated: number;
    /** Reference-range entries intentionally skipped during migration
     *  (invalid/overlapping/duplicate age bands). */
    skipped: number;
  };
  /** Names + reasons of the skipped tests (for the UI "Show Test" dialog). */
  skippedTests: SkippedTestInfo[];
  /** Names + error reasons of genuinely failed tests (for the UI dialog). */
  failedTests: FailedTestInfo[];
}

/** Per-test outcome (returned to the CLI; not stored on the job row). */
interface TestOutcome {
  legacyId: number;
  testName: string;
  status: string;
  error?: string;
  notes: FieldNote[];
}

/** Outcome of a single create attempt: a committed write is `imported` even when
 *  `create()`'s post-commit re-read threw (`committedAfterThrow`). */
interface CreateOutcome {
  status: 'imported' | 'failed';
  id?: string;
  error?: string;
  committedAfterThrow?: boolean;
}

/** Full report returned by {@link LegacyImportService.importLegacyData}. */
export interface LegacyImportReport {
  summary: LegacyImportSummary;
  departmentMap: Array<{
    legacyId: number;
    name: string;
    kalnosticsId: string | null;
  }>;
  tests: TestOutcome[];
}

/** Options for the core migration. */
export interface ImportOptions {
  dryRun?: boolean;
  limit?: number | null;
  onProgress?: (p: LegacyImportProgress) => void;
}

const DESIRED_COLUMNS = [
  'id',
  'name',
  'aka',
  'code',
  'primary_category',
  'other_category',
  'department_id',
  'completion_time_min',
  'completion_time_min_type',
  'completion_time_max',
  'completion_time_max_type',
  'price_min',
  'price_max',
  'price_msrp',
  'price_original',
  'franchise_price',
  'lonic_code',
  'tags',
  'technical_info',
  'patient_info',
  'item_type',
  'is_public',
  'is_dummy',
  'is_bill_only',
  'disable_discount',
  'status',
  'sample_meta',
];

/** This backend process slot (host#pm2-id); used to reclaim its own orphaned jobs. */
const RUNNER = `${hostname()}#${process.env.pm_id ?? process.pid}`;

/**
 * SiteAdmin "Import from Legacy Data" — migrates one EzHealthTrack business's lab
 * tests + departments into a Kalnostics tenant, reusing the real DepartmentService /
 * LabTestService (so all validation/RLS/audit behave as in production). Runs as a
 * background job the UI polls for progress. The pure transform lives in
 * `./transform`. Also used by the `migrate:ezht-lab-meta` CLI via
 * {@link importLegacyData}.
 */
@Injectable()
export class LegacyImportService implements OnModuleInit {
  private readonly logger = new Logger(LegacyImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly masterDataService: MasterDataService,
    private readonly departmentService: DepartmentService,
    private readonly labTestService: LabTestService,
  ) {}

  /** On boot, any job this process slot left RUNNING (a crash/redeploy) is dead. */
  async onModuleInit(): Promise<void> {
    try {
      const { count } = await this.prisma.legacyImportJob.updateMany({
        where: { status: LegacyImportJobStatus.RUNNING, runner: RUNNER },
        data: {
          status: LegacyImportJobStatus.INTERRUPTED,
          error: {
            code: 'INTERRUPTED',
            message: 'Backend restarted while running',
          },
          finishedAt: new Date(),
        },
      });
      if (count > 0) {
        this.logger.warn(
          `Marked ${count} legacy-import job(s) INTERRUPTED (leftover from a previous process)`,
        );
      }
    } catch (e) {
      this.logger.warn(`Orphaned-job reclaim skipped: ${messageOf(e)}`);
    }
  }

  /** Whether the EzHealthTrack MySQL source is configured on this server. */
  private isConfigured(): boolean {
    return (
      !!this.config.get<string>('LEGACY_MYSQL_URL') ||
      !!this.config.get<string>('LEGACY_MYSQL_HOST')
    );
  }

  /**
   * Start an import of EzHealthTrack tenant `legacyTenantId` into Kalnostics
   * business `targetTenantId`. Validates config + target + that no import is
   * already running, creates a RUNNING job row, kicks the migration off in the
   * background, and returns the job id immediately for the UI to poll.
   */
  async start(
    targetTenantId: string,
    legacyTenantId: number,
    startedBy: string | null,
  ): Promise<LegacyImportJob> {
    if (!this.isConfigured()) throw new LegacyImportNotConfiguredException();

    const tenant = await this.prisma.tenant.findFirst({
      where: { id: targetTenantId, deletedAt: null },
      select: { id: true },
    });
    if (!tenant) throw new LegacyImportTargetNotFoundException(targetTenantId);

    const running = await this.prisma.legacyImportJob.findFirst({
      where: { targetTenantId, status: LegacyImportJobStatus.RUNNING },
      select: { id: true },
    });
    if (running) throw new LegacyImportAlreadyRunningException(targetTenantId);

    const job = await this.prisma.legacyImportJob.create({
      data: {
        targetTenantId,
        legacyTenantId,
        status: LegacyImportJobStatus.RUNNING,
        progress: this.initialProgress() as unknown as Prisma.InputJsonValue,
        startedBy,
        runner: RUNNER,
      },
    });

    // Fire-and-forget: the HTTP response returns now; the UI polls `get`.
    void this.run(
      job.id,
      targetTenantId,
      legacyTenantId,
      startedBy ?? 'siteadmin',
    );
    return job;
  }

  /** Fetch a job by id for polling. */
  async get(jobId: string): Promise<LegacyImportJob> {
    const job = await this.prisma.legacyImportJob.findUnique({
      where: { id: jobId },
    });
    if (!job) throw new LegacyImportJobNotFoundException(jobId);
    return job;
  }

  private initialProgress(): LegacyImportProgress {
    return {
      phase: 'PREPARING',
      departmentsTotal: 0,
      departmentsDone: 0,
      testsTotal: 0,
      testsProcessed: 0,
      imported: 0,
      skipped: 0,
      failed: 0,
    };
  }

  /** The background run: drives the migration and records progress/outcome. */
  private async run(
    jobId: string,
    targetTenantId: string,
    legacyTenantId: number,
    actorId: string,
  ): Promise<void> {
    try {
      const report = await this.importLegacyData(
        targetTenantId,
        legacyTenantId,
        actorId,
        {
          onProgress: (p) => {
            // Best-effort progress write; a failed write must not kill the import.
            void this.prisma.legacyImportJob
              .updateMany({
                where: { id: jobId, status: LegacyImportJobStatus.RUNNING },
                data: { progress: p as unknown as Prisma.InputJsonValue },
              })
              .catch((e) =>
                this.logger.warn(
                  `Progress write failed for ${jobId}: ${messageOf(e)}`,
                ),
              );
          },
        },
      );
      await this.prisma.legacyImportJob.updateMany({
        where: { id: jobId, status: LegacyImportJobStatus.RUNNING },
        data: {
          status: LegacyImportJobStatus.SUCCEEDED,
          result: report.summary as unknown as Prisma.InputJsonValue,
          progress: {
            ...this.initialProgress(),
            phase: 'DONE',
          },
          finishedAt: new Date(),
        },
      });
    } catch (e) {
      this.logger.error(`Legacy import job ${jobId} failed: ${messageOf(e)}`);
      await this.prisma.legacyImportJob.updateMany({
        where: { id: jobId, status: LegacyImportJobStatus.RUNNING },
        data: {
          status: LegacyImportJobStatus.FAILED,
          error: {
            code: 'IMPORT_FAILED',
            message: messageOf(e),
          },
          finishedAt: new Date(),
        },
      });
    }
  }

  /**
   * Core migration (also the CLI entry point): departments first, then lab tests.
   * Reuses the real services so every validation/RLS/audit rule applies. Idempotent
   * — a test already stamped with its `legacyLabTestId` is skipped.
   */
  async importLegacyData(
    targetTenantId: string,
    legacyTenantId: number,
    actorId: string,
    opts: ImportOptions = {},
  ): Promise<LegacyImportReport> {
    const { dryRun = false, limit = null, onProgress } = opts;
    const progress = this.initialProgress();
    const emit = (): void => onProgress?.({ ...progress });

    const mysql = await connectLegacy();
    try {
      // ── Resolve the Tenant Master Data container ───────────────────────────
      const masterData = await this.prisma.runWithTenant(targetTenantId, () =>
        this.masterDataService.getOrCreateTenantMasterData(targetTenantId),
      );

      // ── Phase 0: Departments ───────────────────────────────────────────────
      progress.phase = 'DEPARTMENTS';
      emit();
      const {
        deptMap,
        summary: deptSummary,
        map,
      } = await this.migrateDepartments(
        mysql,
        legacyTenantId,
        targetTenantId,
        dryRun,
        (done, total) => {
          progress.departmentsDone = done;
          progress.departmentsTotal = total;
          emit();
        },
      );

      // ── Idempotency: which legacy ids are already imported? ─────────────────
      const existing = await this.prisma.runWithTenant(targetTenantId, () =>
        this.prisma.labTest.findMany({
          where: {
            tenantId: targetTenantId,
            masterDataId: masterData.id,
            legacyLabTestId: { not: null },
            deletedAt: null,
          },
          select: { legacyLabTestId: true },
        }),
      );
      const done = new Set(existing.map((e) => e.legacyLabTestId));

      // ── Read the legacy lab tests for this business ─────────────────────────
      const [colRows] = await mysql.query<LegacyRow[]>(
        "SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'lab_test'",
      );
      const have = new Set(colRows.map((r) => String(r.c ?? '').toLowerCase()));
      const cols = DESIRED_COLUMNS.filter((c) => have.has(c));
      const [rows] = await mysql.query<LegacyRow[]>(
        `SELECT ${cols.map((c) => `\`${c}\``).join(', ')} FROM lab_test
          WHERE tenant_id = ? AND status = 1 ORDER BY id`,
        [legacyTenantId],
      );
      const targetRows = limit ? rows.slice(0, limit) : rows;
      if (
        targetRows.length === 0 &&
        deptSummary.created === 0 &&
        deptSummary.reused === 0
      ) {
        throw new LegacyImportNoDataException(legacyTenantId);
      }

      progress.phase = 'TESTS';
      progress.testsTotal = targetRows.length;
      emit();

      const summary: LegacyImportSummary = {
        departments: deptSummary,
        tests: {
          total: targetRows.length,
          imported: 0,
          skipped: 0,
          failed: 0,
          skippedExisting: 0,
          skippedRadiology: 0,
          skippedPanel: 0,
        },
        referenceRanges: { migrated: 0, skipped: 0 },
        skippedTests: [],
        failedTests: [],
      };
      const tests: TestOutcome[] = [];

      for (const [i, raw] of targetRows.entries()) {
        const row = this.coerceRow(raw);
        const { samples } = this.decodeSampleMeta(raw.sample_meta);
        const { dto, notes, itemType } = transformLabTest(
          row,
          samples,
          deptMap,
        );

        const outcome: TestOutcome = {
          legacyId: row.id,
          testName: dto.testName,
          status: 'imported',
          notes,
        };
        // Reference-range stats are tracked independently of the test outcome.
        const rangeCount = (dto.resultParams ?? []).reduce(
          (n, p) => n + (p.referenceRanges?.length ?? 0),
          0,
        );
        const rangeSkips = notes.filter((n) => this.isRangeSkipNote(n)).length;
        /** Count a test's migrated/skipped reference ranges (only when it lands). */
        const countRanges = (): void => {
          summary.referenceRanges.migrated += rangeCount;
          summary.referenceRanges.skipped += rangeSkips;
        };

        const kind = itemType.toLowerCase();
        if (kind === 'radiology') {
          outcome.status = 'skipped-radiology';
          summary.tests.skippedRadiology += 1;
          summary.skippedTests.push({
            legacyId: row.id,
            name: dto.testName,
            reason: 'Radiology item — not a diagnostic lab test',
          });
        } else if (kind === 'panel') {
          outcome.status = 'skipped-panel';
          summary.tests.skippedPanel += 1;
          summary.skippedTests.push({
            legacyId: row.id,
            name: dto.testName,
            reason: 'Panel item — imported via the panel flow, not as a test',
          });
        } else if (done.has(row.id)) {
          outcome.status = 'skipped-existing';
          summary.tests.skippedExisting += 1;
          summary.skippedTests.push({
            legacyId: row.id,
            name: dto.testName,
            reason: 'Already imported previously',
          });
        } else if (dryRun) {
          outcome.status = 'would-create';
          summary.tests.imported += 1;
          countRanges();
        } else {
          const res = await this.createOne(
            masterData.id,
            targetTenantId,
            actorId,
            dto,
            row.id,
          );
          if (res.status === 'imported') {
            outcome.status = 'imported';
            summary.tests.imported += 1;
            countRanges();
            if (res.committedAfterThrow) {
              // The row WAS written; create() threw on its post-commit re-read.
              // Record it as a note, NOT a failure (the key reporting fix).
              outcome.notes.push({
                level: 'approximated',
                path: 'create',
                detail: `imported — a post-write step reported an error that did not affect the saved record: ${res.error ?? ''}`,
              });
            }
          } else {
            outcome.status = 'error';
            outcome.error = res.error;
            summary.tests.failed += 1;
            summary.failedTests.push({
              legacyId: row.id,
              name: dto.testName,
              error: res.error ?? 'Unknown error',
            });
          }
        }
        tests.push(outcome);

        summary.tests.skipped =
          summary.tests.skippedExisting +
          summary.tests.skippedRadiology +
          summary.tests.skippedPanel;
        progress.testsProcessed = i + 1;
        progress.imported = summary.tests.imported;
        progress.skipped = summary.tests.skipped;
        progress.failed = summary.tests.failed;
        if ((i + 1) % 25 === 0 || i + 1 === targetRows.length) emit();
      }

      progress.phase = 'DONE';
      emit();
      return { summary, departmentMap: map, tests };
    } finally {
      await mysql.end();
    }
  }

  // ── Department migration (same rules as the CLI: name match, type→module) ───
  private async migrateDepartments(
    mysql: Connection,
    legacyTenantId: number,
    tenantId: string,
    dryRun: boolean,
    onProgress: (done: number, total: number) => void,
  ): Promise<{
    deptMap: Map<number, string>;
    summary: { created: number; reused: number };
    map: Array<{ legacyId: number; name: string; kalnosticsId: string | null }>;
  }> {
    const [rows] = await mysql.query<LegacyRow[]>(
      `SELECT DISTINCT d.id AS id, d.name AS name, d.type AS type
         FROM lab_test lt JOIN department d ON d.id = lt.department_id
        WHERE lt.tenant_id = ? AND lt.status = 1
          AND lt.department_id IS NOT NULL AND lt.department_id <> 0`,
      [legacyTenantId],
    );

    const existing = await this.prisma.runWithTenant(tenantId, () =>
      this.prisma.department.findMany({
        where: { tenantId, deletedAt: null },
        select: { id: true, name: true },
      }),
    );
    const byLower = new Map<string, string>();
    for (const d of existing) byLower.set(d.name.toLowerCase(), d.id);

    const deptMap = new Map<number, string>();
    const map: Array<{
      legacyId: number;
      name: string;
      kalnosticsId: string | null;
    }> = [];
    const summary = { created: 0, reused: 0 };

    for (const [i, r] of rows.entries()) {
      const legacyId = intOrNull(r.id);
      const name = str(r.name);
      const type = (str(r.type) ?? '').toLowerCase();
      if (legacyId === null || !name) continue;

      const found = byLower.get(name.toLowerCase());
      if (found) {
        deptMap.set(legacyId, found);
        summary.reused += 1;
        map.push({ legacyId, name, kalnosticsId: found });
      } else if (dryRun) {
        map.push({ legacyId, name, kalnosticsId: null });
      } else {
        const moduleMapping =
          type === 'radiology'
            ? [BranchType.RADIOLOGY]
            : [BranchType.DIAGNOSTIC];
        const created = await this.prisma.runWithTenant(tenantId, () =>
          this.departmentService.create(tenantId, {
            name,
            moduleMapping,
          }),
        );
        byLower.set(name.toLowerCase(), created.id);
        deptMap.set(legacyId, created.id);
        summary.created += 1;
        map.push({ legacyId, name, kalnosticsId: created.id });
      }
      onProgress(i + 1, rows.length);
    }
    return { deptMap, summary, map };
  }

  /** Whether a transform {@link FieldNote} marks a WHOLE reference range being
   *  skipped during migration (invalid/overlapping/duplicate age band). Partial
   *  critical-side skips and other notes are excluded. */
  private isRangeSkipNote(n: FieldNote): boolean {
    return n.level === 'dropped' && /reference range skipped/i.test(n.detail);
  }

  /**
   * Create one lab test and report the ACTUAL outcome, retrying once with a
   * legacy-id-suffixed code/name on a duplicate-code conflict.
   *
   * The critical bit (issue 2): `LabTestService.create()` writes everything in a
   * transaction that COMMITS, then does a separate `findById` re-read to build its
   * return value. If that re-read (or any post-commit step) throws, `create()`
   * throws even though the row is already saved. So on any throw we VERIFY whether
   * the row actually landed (`findCommitted`) and, if it did, count it as imported
   * — a successful DB write is never reported as a failure.
   */
  private async createOne(
    masterDataId: string,
    tenantId: string,
    actorId: string,
    dto: ReturnType<typeof transformLabTest>['dto'],
    legacyId: number,
  ): Promise<CreateOutcome> {
    // Attempt 1 — original code/name.
    try {
      const created = await this.createOnce(
        masterDataId,
        tenantId,
        actorId,
        dto,
      );
      await this.stampLegacyId(tenantId, created.id, legacyId);
      return { status: 'imported', id: created.id };
    } catch (e1) {
      const committed = await this.findCommitted(
        masterDataId,
        tenantId,
        dto.testCode,
      );
      if (committed) {
        await this.stampLegacyId(tenantId, committed.id, legacyId);
        return {
          status: 'imported',
          id: committed.id,
          committedAfterThrow: true,
          error: messageOf(e1),
        };
      }
      if (!this.isConflict(e1)) {
        return { status: 'failed', error: messageOf(e1) };
      }
      // Duplicate code/name → retry once with a legacy-id suffix.
      const retry = {
        ...dto,
        testCode: `${dto.testCode.slice(0, 44)}-${legacyId}`.slice(0, 50),
        testName: `${dto.testName} (${legacyId})`.slice(0, 255),
      };
      try {
        const created = await this.createOnce(
          masterDataId,
          tenantId,
          actorId,
          retry,
        );
        await this.stampLegacyId(tenantId, created.id, legacyId);
        return { status: 'imported', id: created.id };
      } catch (e2) {
        const committed2 = await this.findCommitted(
          masterDataId,
          tenantId,
          retry.testCode,
        );
        if (committed2) {
          await this.stampLegacyId(tenantId, committed2.id, legacyId);
          return {
            status: 'imported',
            id: committed2.id,
            committedAfterThrow: true,
            error: messageOf(e2),
          };
        }
        return { status: 'failed', error: messageOf(e2) };
      }
    }
  }

  /** One `LabTestService.create` call under the tenant's RLS context. */
  private async createOnce(
    masterDataId: string,
    tenantId: string,
    actorId: string,
    dto: ReturnType<typeof transformLabTest>['dto'],
  ): Promise<{ id: string }> {
    return this.prisma.runWithTenant(tenantId, () =>
      // Copied from the old system: a Sample Name / Type the tenant does not have yet is added to its lists.
      this.labTestService.create(
        masterDataId,
        tenantId,
        actorId,
        dto,
        'ADD_MISSING',
      ),
    );
  }

  /**
   * Find a just-created, not-yet-stamped lab test by its test code — used to tell
   * a committed-but-post-read-failed `create()` from a genuine failure. The test
   * is stamped with `legacyLabTestId` only AFTER it is confirmed, so a row still
   * missing its stamp with this exact code is the one we just wrote.
   */
  private async findCommitted(
    masterDataId: string,
    tenantId: string,
    testCode: string,
  ): Promise<{ id: string } | null> {
    return this.prisma.runWithTenant(tenantId, () =>
      this.prisma.labTest.findFirst({
        where: {
          masterDataId,
          tenantId,
          testCode,
          legacyLabTestId: null,
          deletedAt: null,
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      }),
    );
  }

  /**
   * Best-effort stamp of the legacy id (the idempotency key). A stamp failure must
   * NEVER turn a successful import into a failure — it only risks the test being
   * re-created on a future import; it is logged, not thrown.
   */
  private async stampLegacyId(
    tenantId: string,
    id: string,
    legacyId: number,
  ): Promise<void> {
    try {
      await this.prisma.runWithTenant(tenantId, () =>
        this.prisma.labTest.update({
          where: { id },
          data: { legacyLabTestId: legacyId },
        }),
      );
    } catch (e) {
      this.logger.warn(
        `Imported lab test ${id} but failed to stamp legacyLabTestId ${legacyId}: ${messageOf(e)}`,
      );
    }
  }

  private isConflict(e: unknown): boolean {
    const code =
      typeof e === 'object' && e !== null && 'errorCode' in e
        ? String((e as { errorCode?: unknown }).errorCode)
        : '';
    const msg = messageOf(e).toLowerCase();
    return (
      /CONFLICT|EXISTS|DUPLICATE|UNIQUE/i.test(code) ||
      msg.includes('already') ||
      msg.includes('exists') ||
      msg.includes('unique')
    );
  }

  private coerceRow(r: LegacyRow): LegacyLabTestRow {
    return {
      id: intOrNull(r.id) ?? 0,
      name: str(r.name),
      aka: str(r.aka),
      code: str(r.code),
      primary_category: str(r.primary_category),
      other_category: str(r.other_category),
      department_id: intOrNull(r.department_id),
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

  private decodeSampleMeta(raw: unknown): { samples: LegacySample[] } {
    const t = str(raw);
    if (!t) return { samples: [] };
    try {
      const parsed: unknown = JSON.parse(t);
      return {
        samples: Array.isArray(parsed) ? (parsed as LegacySample[]) : [],
      };
    } catch {
      return { samples: [] };
    }
  }
}
