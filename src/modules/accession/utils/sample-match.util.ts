import { ContainerType, Prisma, SampleStatus } from '@prisma/client';
import { sampleKey } from '../../sample-master/sample-key.util';

/** The sample a lab test asks for now (one row of its Samples in Master Data). */
export interface RequiredSample {
  labTestSampleId: string;
  sampleNameId: string | null;
  sampleName: string | null;
  sampleTypeId: string | null;
  sampleType: string | null;
  containerType: ContainerType | null;
}

/** A tube that no longer matches its test: the test's Sample Name was changed after the tube was ordered / collected. */
export interface SampleMismatch {
  sampleId: string;
  accessionNo: string;
  barcode: string | null;
  testName: string | null;
  /** The Sample Name printed on the tube. */
  oldName: string;
  /** What the test asks for now. */
  required: RequiredSample;
}

const TUBE_SELECT = {
  id: true,
  accessionNo: true,
  barcode: true,
  branchId: true,
  orderId: true,
  labTestId: true,
  status: true,
  sampleNameId: true,
  sampleName: true,
  tests: {
    where: { deletedAt: null },
    select: { orderItemId: true, testName: true },
  },
} satisfies Prisma.OrderSampleSelect;
type Tube = Prisma.OrderSampleGetPayload<{ select: typeof TUBE_SELECT }>;

interface Named {
  sampleNameId: string | null;
  sampleName: string | null;
}

/**
 * Which of these tubes no longer match the Sample Name their test asks for now.
 *
 * Compared by the entry of the Sample Names list (Accession Settings) when both sides point at a live one, otherwise by the
 * text, ignoring capitals, spaces and punctuation. So a rename or a merge of an entry is NOT a mismatch (it is still the same
 * sample); choosing a different Sample Name on the test is. The definition ROW ids are of no use here: every save of a lab
 * test writes its sample rows again.
 *
 * Also not a mismatch: a tube with no Sample Name, a test that was deleted or has no named sample, a change of the Sample Type
 * only, and a tube the test simply does not need any more (each sample it asks for now has its own tube). A test that needs
 * several samples is checked tube by tube.
 * @param tx the caller's (tenant-scoped) transaction
 * @returns sample id -> mismatch; a tube that matches is absent
 */
export async function findSampleMismatches(
  tx: Prisma.TransactionClient,
  tenantId: string,
  sampleIds: string[],
): Promise<Map<string, SampleMismatch>> {
  const found = new Map<string, SampleMismatch>();
  if (sampleIds.length === 0) return found;
  const tubes = await tx.orderSample.findMany({
    where: {
      id: { in: sampleIds },
      tenantId,
      deletedAt: null,
      labTestId: { not: null },
    },
    select: TUBE_SELECT,
  });
  const labTestIds = [...new Set(tubes.map((t) => t.labTestId!))];
  if (labTestIds.length === 0) return found;

  const liveTests = await tx.labTest.findMany({
    where: { id: { in: labTestIds }, tenantId, deletedAt: null },
    select: { id: true },
  });
  const definitions = await tx.labTestSample.findMany({
    where: {
      labTestId: { in: liveTests.map((t) => t.id) },
      tenantId,
      deletedAt: null,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (definitions.length === 0) return found;

  // Every tube of the same tests at the same branch: which of the samples a test asks for already have their own tube.
  const mates = await tx.orderSample.findMany({
    where: {
      tenantId,
      deletedAt: null,
      status: { not: SampleStatus.CANCELLED },
      orderId: { in: [...new Set(tubes.map((t) => t.orderId))] },
      labTestId: { in: labTestIds },
    },
    select: TUBE_SELECT,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const entryIds = [...definitions, ...mates, ...tubes]
    .map((s) => s.sampleNameId)
    .filter((id): id is string => !!id);
  const live = new Set(
    entryIds.length === 0
      ? []
      : (
          await tx.sampleMasterEntry.findMany({
            where: {
              id: { in: [...new Set(entryIds)] },
              tenantId,
              deletedAt: null,
            },
            select: { id: true },
          })
        ).map((e) => e.id),
  );
  const same = (a: Named, b: Named): boolean =>
    a.sampleNameId &&
    b.sampleNameId &&
    live.has(a.sampleNameId) &&
    live.has(b.sampleNameId)
      ? a.sampleNameId === b.sampleNameId
      : sampleKey(a.sampleName) === sampleKey(b.sampleName);
  const servesSameTest = (a: Tube, b: Tube): boolean =>
    a.orderId === b.orderId &&
    a.branchId === b.branchId &&
    a.labTestId === b.labTestId &&
    a.tests.some((t) =>
      b.tests.some((other) => other.orderItemId === t.orderItemId),
    );

  for (const tube of tubes) {
    if (!sampleKey(tube.sampleName)) continue;
    const asked = definitions.filter(
      (d) => d.labTestId === tube.labTestId && sampleKey(d.sampleName),
    );
    if (asked.length === 0 || asked.some((d) => same(d, tube))) continue;
    const group = mates.filter((m) => servesSameTest(m, tube));
    const open = asked.filter((d) => !group.some((m) => same(d, m)));
    if (open.length === 0) continue;
    // Several tubes out of date at once: each takes its own of the samples still without a tube.
    const outdated = group.filter(
      (m) => sampleKey(m.sampleName) && !asked.some((d) => same(d, m)),
    );
    const at = Math.max(
      outdated.findIndex((m) => m.id === tube.id),
      0,
    );
    const required = open[at] ?? open[0]!;
    found.set(tube.id, {
      sampleId: tube.id,
      accessionNo: tube.accessionNo,
      barcode: tube.barcode,
      testName: tube.tests[0]?.testName ?? null,
      oldName: tube.sampleName!.trim(),
      required: {
        labTestSampleId: required.id,
        sampleNameId: required.sampleNameId,
        sampleName: required.sampleName,
        sampleTypeId: required.sampleTypeId,
        sampleType: required.sampleType,
        containerType: required.containerType,
      },
    });
  }
  return found;
}

/** The sample row fields that change when a tube is drawn for `required`. */
export function identityOf(required: RequiredSample) {
  return {
    labTestSampleId: required.labTestSampleId,
    sampleNameId: required.sampleNameId,
    sampleName: required.sampleName,
    sampleTypeId: required.sampleTypeId,
    sampleType: required.sampleType,
    containerType: required.containerType,
    sampleGroupLabel:
      required.sampleName ??
      required.sampleType ??
      required.containerType ??
      'General',
  };
}

/** A tube that is, or was, drawn: a sample still waiting for its (first or repeated) collection has nothing to compare yet. */
export const NOT_DRAWN_STATUSES: readonly SampleStatus[] = [
  SampleStatus.NEW,
  SampleStatus.REPEAT,
  SampleStatus.CANCELLED,
];

const AWAY_STATUSES: readonly SampleStatus[] = [
  SampleStatus.SENT_INTERNAL,
  SampleStatus.FORWARD_EXTERNAL,
  SampleStatus.OUTSOURCED,
];

/** A tube at, or received from, another branch or lab: its barcode is locked, so no new sample can be assigned to it here. */
export const isAway = (tube: {
  status: SampleStatus;
  sourceTransferId: string | null;
}): boolean => !!tube.sourceTransferId || AWAY_STATUSES.includes(tube.status);

/**
 * The live tubes a report is worked from, at the branch that holds it: those serving its order line (and, for a panel member,
 * its test).
 */
export async function findReportTubes(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportId: string,
): Promise<
  { id: string; status: SampleStatus; sourceTransferId: string | null }[]
> {
  const report = await tx.labReport.findFirst({
    where: { id: reportId, tenantId, deletedAt: null },
    select: {
      branchId: true,
      orderItemId: true,
      memberBranchLabTestId: true,
      labTestId: true,
    },
  });
  if (!report) return [];
  return tx.orderSample.findMany({
    where: {
      tenantId,
      deletedAt: null,
      branchId: report.branchId,
      tests: {
        some: {
          orderItemId: report.orderItemId,
          deletedAt: null,
          ...(report.memberBranchLabTestId
            ? { labTestId: report.labTestId }
            : {}),
        },
      },
    },
    select: { id: true, status: true, sourceTransferId: true },
    orderBy: { id: 'asc' },
  });
}
