import { createHash } from 'crypto';
import { LabReportFreezeSource, Prisma } from '@prisma/client';
import {
  ResultPrintSnapshot,
  buildResultPrintSnapshot,
  parseResultPrintSnapshot,
} from './print-snapshot.util';
import {
  FrozenContentRecord,
  printedTestNameOf,
  resolveLiveContent,
} from './frozen-content.util';
import { unfrozenSignatoryFields } from './frozen-signatories.util';

/**
 * ONE lifecycle for everything a finished report freezes (W2 + W3): the print snapshot on each result
 * reading, and the frozen test name and interpretation texts of the report. `LabReportService` calls only
 * these two functions to freeze and to clear, so the two kinds of frozen data cannot drift apart.
 *
 * Invariant I1: for a printable report, the content record exists exactly when the snapshots do, except for
 * reports finished before W3, which have snapshots (or not) and deliberately no record (no back-fill).
 *
 * Both functions run inside the caller's tenant transaction, under the report's row lock.
 */

/** How {@link freezeReport} treats what is already frozen. */
export type FreezeMode =
  /** Rewrite every snapshot and the content record from today's definitions (Validate, Provisional from Validation Pending). */
  | 'refresh'
  /**
   * Keep what was frozen at the earlier validation (Provisional release from Result Done): readings that already
   * have a valid snapshot are NOT rewritten, and the content record is left exactly as it is (absent stays absent:
   * creating one now would store today's wording for a report validated earlier). Only a reading with no usable
   * snapshot (an old report that was never back-filled) is frozen now.
   */
  | 'keep';

export interface FreezeOptions {
  src: LabReportFreezeSource;
  mode: FreezeMode;
  /** Injected for tests; defaults to now. */
  now?: Date;
  logger?: { warn(message: string): void };
  /**
   * Called with the {@link freezeDigest} of what is about to be written, BEFORE anything is written. Throwing from it
   * aborts the freeze (and so the caller's transaction) with nothing stored. The Provisional release uses it to refuse
   * when Master Data changed between building the released copy and this freeze.
   */
  guard?: (digest: string) => void;
}

/** The content record a freeze writes (the report's test name and five texts as shown right now). */
export interface FrozenContentFields {
  testName: string;
  usefulFor: string | null;
  interpretationOfResults: string | null;
  limitations: string | null;
  remarks: string | null;
  references: string | null;
}

/** Everything a freeze is about to write, worked out without writing anything. */
export interface FreezePlan {
  /** One snapshot per reading that gets (re)frozen, keyed by the reading's id. */
  readings: Array<{ id: string; snapshot: ResultPrintSnapshot }>;
  /** The content record; null in `keep` mode (the record is left exactly as it is). */
  content: FrozenContentFields | null;
}

/** The read-only part of the database a plan needs; the Prisma client and a transaction both fit. */
export type FreezeReader = Pick<
  Prisma.TransactionClient,
  | 'labReportResultValue'
  | 'labTestResultParam'
  | 'labTestReferenceRange'
  | 'labReport'
  | 'labTest'
>;

/**
 * Freeze a report: its result snapshots and (in `refresh` mode) its test name and interpretation texts.
 * `updated_at` of the readings is left untouched: freezing is bookkeeping, not an edit.
 *
 * @param tx the caller's tenant transaction
 * @param tenantId tenant scope
 * @param reportId the report being frozen
 * @param opts what is freezing it, and whether to rewrite or keep what exists
 */
export async function freezeReport(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportId: string,
  opts: FreezeOptions,
): Promise<void> {
  const now = opts.now ?? new Date();
  const plan = await planFreeze(tx, tenantId, reportId, {
    src: opts.src,
    at: now,
    mode: opts.mode,
    logger: opts.logger,
  });
  opts.guard?.(freezeDigest(plan));
  await writeSnapshots(tx, tenantId, plan);
  if (plan.content) {
    await writeContent(tx, tenantId, reportId, plan.content, opts.src, now);
  }
}

/**
 * Work out what a freeze would write, from today's definitions, WITHOUT writing: the snapshot of every reading and
 * (in `refresh` mode) the content record. Read-only, so it also runs outside a transaction (the Provisional release
 * takes a digest of it before building the released copy).
 *
 * @param db the Prisma client or a transaction
 * @param tenantId tenant scope
 * @param reportId the report
 * @param opts the provenance written into each snapshot, the mode and an optional logger
 * @returns the plan
 */
export async function planFreeze(
  db: FreezeReader,
  tenantId: string,
  reportId: string,
  opts: {
    src: LabReportFreezeSource;
    at: Date;
    mode: FreezeMode;
    logger?: { warn(message: string): void };
  },
): Promise<FreezePlan> {
  const readings = await planSnapshots(db, tenantId, reportId, {
    src: opts.src,
    at: opts.at,
    onlyMissing: opts.mode === 'keep',
    logger: opts.logger,
  });
  const content =
    opts.mode === 'refresh' ? await planContent(db, tenantId, reportId) : null;
  return { readings, content };
}

/**
 * A fingerprint of what a freeze would write: the content record and every reading's snapshot, WITHOUT the
 * provenance (`src`, `at`), which differs between two plans taken at different moments. Two plans with the same digest
 * freeze exactly the same wording and the same print decisions.
 *
 * @param plan a plan from {@link planFreeze}
 * @returns a hex digest
 */
export function freezeDigest(plan: FreezePlan): string {
  const readings = [...plan.readings]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, snapshot }) => {
      const { src, at, ...rest } = snapshot;
      void src;
      void at;
      return [id, rest];
    });
  return createHash('sha256')
    .update(JSON.stringify({ readings, content: plan.content }))
    .digest('hex');
}

/**
 * Drop everything a report froze, because it is reopened, rejected, flagged as errored, returned or re-run:
 * the snapshots of every reading and the content record (soft-deleted; the next freeze revives the same row).
 * Technician notes, overrides and values are not touched here.
 *
 * @param tx the caller's tenant transaction
 * @param tenantId tenant scope
 * @param reportIds the reports to clear
 */
export async function clearReportFreeze(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportIds: string[],
): Promise<void> {
  if (reportIds.length === 0) return;
  await tx.labReportResultValue.updateMany({
    where: {
      labReportId: { in: reportIds },
      tenantId,
      printSnapshot: { not: Prisma.DbNull },
    },
    data: { printSnapshot: Prisma.DbNull },
  });
  await tx.labReportFrozenContent.updateMany({
    where: { labReportId: { in: reportIds }, tenantId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
}

/**
 * Read a report's frozen content. Callers must read it ONLY while the report is printable (a record left on an
 * unfinished report is harmless but must never be shown).
 *
 * @param db the Prisma client or a transaction
 * @param tenantId tenant scope
 * @param reportId the report
 * @returns the record, or null when the report is not frozen (including every report finished before W3)
 */
export async function loadFrozenContent(
  db: Pick<Prisma.TransactionClient, 'labReportFrozenContent'>,
  tenantId: string,
  reportId: string,
): Promise<FrozenContentRecord | null> {
  return db.labReportFrozenContent.findFirst({
    where: { labReportId: reportId, tenantId, deletedAt: null },
    select: {
      testName: true,
      usefulFor: true,
      interpretationOfResults: true,
      limitations: true,
      remarks: true,
      references: true,
      src: true,
      frozenAt: true,
    },
  });
}

/** Work out how every reading prints (see `print-snapshot.util.ts`). A reading whose parameter is gone is left unfrozen. */
async function planSnapshots(
  db: FreezeReader,
  tenantId: string,
  reportId: string,
  opts: {
    src: LabReportFreezeSource;
    at: Date;
    onlyMissing: boolean;
    logger?: { warn(message: string): void };
  },
): Promise<FreezePlan['readings']> {
  const all = await db.labReportResultValue.findMany({
    where: { labReportId: reportId, tenantId, deletedAt: null },
    select: {
      id: true,
      resultParamId: true,
      observed1: true,
      observed2: true,
      flagOption: true,
      highlightLogic: true,
      referenceRangeId: true,
      printSnapshot: true,
    },
  });
  const values = opts.onlyMissing
    ? all.filter((v) => parseResultPrintSnapshot(v.printSnapshot) === null)
    : all;
  if (values.length === 0) return [];
  const params = await db.labTestResultParam.findMany({
    where: { id: { in: [...new Set(values.map((v) => v.resultParamId))] } },
    select: {
      id: true,
      parameterName: true,
      parameterCode: true,
      parameterType: true,
      groupName: true,
      sortOrder: true,
      resultType: true,
      abnormalFlagLogic: true,
      notes: true,
    },
  });
  const paramById = new Map(params.map((p) => [p.id, p]));
  const rangeIds = [
    ...new Set(
      values
        .map((v) => v.referenceRangeId)
        .filter((r): r is string => r != null),
    ),
  ];
  const ranges =
    rangeIds.length === 0
      ? []
      : await db.labTestReferenceRange.findMany({
          where: { id: { in: rangeIds } },
          select: { id: true, lowerLimit: true, upperLimit: true },
        });
  const rangeById = new Map(ranges.map((r) => [r.id, r]));
  const readings: FreezePlan['readings'] = [];
  for (const v of values) {
    const param = paramById.get(v.resultParamId);
    if (!param) {
      opts.logger?.warn(
        `Report ${reportId}: parameter ${v.resultParamId} no longer exists, its reading was not frozen`,
      );
      continue;
    }
    readings.push({
      id: v.id,
      snapshot: buildResultPrintSnapshot(
        param,
        v,
        v.referenceRangeId ? rangeById.get(v.referenceRangeId) : undefined,
        { src: opts.src, at: opts.at },
      ),
    });
  }
  return readings;
}

/** Store the planned snapshots. */
async function writeSnapshots(
  tx: Prisma.TransactionClient,
  tenantId: string,
  plan: FreezePlan,
): Promise<void> {
  if (plan.readings.length === 0) return;
  const ids = plan.readings.map((r) => r.id);
  const snapshots = plan.readings.map((r) => JSON.stringify(r.snapshot));
  // ONE statement for every reading: a report can have hundreds of parameters, and one round trip each
  // inside this transaction (5 s limit) would make a Validate fail on a slow or remote database. A raw UPDATE
  // does not touch `updated_at`, so freezing stays bookkeeping and not an edit of the reading.
  await tx.$executeRaw`UPDATE lab_report_result_values AS v
      SET print_snapshot = d.snap::jsonb
      FROM unnest(${ids}::text[], ${snapshots}::text[]) AS d(id, snap)
      WHERE v.id = d.id AND v.tenant_id = ${tenantId}`;
}

/**
 * Work out the report's test name and the five texts as the report shows them right now: the technician's own
 * text if there is one, else the master text, else empty (stays empty for good).
 */
async function planContent(
  db: FreezeReader,
  tenantId: string,
  reportId: string,
): Promise<FrozenContentFields | null> {
  const report = await db.labReport.findFirst({
    where: { id: reportId, tenantId },
    select: {
      labTestId: true,
      usefulFor: true,
      interpretationOfResults: true,
      limitations: true,
      remarks: true,
      references: true,
      orderItem: {
        select: {
          direct: true,
          branchLabTest: { select: { testName: true } },
          branchLabPanel: { select: { panelName: true } },
        },
      },
    },
  });
  if (!report) return null;
  // Same lookup as the live screen: the linked test by id, not deleted (a deleted master test has no text to freeze).
  const master = report.labTestId
    ? await db.labTest.findFirst({
        where: { id: report.labTestId, deletedAt: null },
        select: {
          usefulFor: true,
          interpretationOfResults: true,
          limitations: true,
          remarks: true,
          references: true,
        },
      })
    : null;
  return {
    testName: printedTestNameOf(report.orderItem),
    ...resolveLiveContent(report, master),
  };
}

/** Store the planned content record: upsert on the unique report id, reviving a row that an earlier clear soft-deleted. */
async function writeContent(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportId: string,
  content: FrozenContentFields,
  src: LabReportFreezeSource,
  now: Date,
): Promise<void> {
  // A (re)validated report is not approved yet: a revived row must not carry the signatories of an earlier approval.
  const fields = {
    ...content,
    src,
    frozenAt: now,
    deletedAt: null,
    ...unfrozenSignatoryFields(),
  };
  await tx.labReportFrozenContent.upsert({
    where: { labReportId: reportId },
    create: { tenantId, labReportId: reportId, ...fields },
    update: fields,
  });
}
