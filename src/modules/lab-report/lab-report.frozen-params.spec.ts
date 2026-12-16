import { AbnormalFlag, LabReportStatus, ResultType } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import { buildResultPrintSnapshot } from './utils/print-snapshot.util';
import { overlayFrozenParams } from './utils/frozen-content.util';
import { PRINTABLE_REPORT_STATUSES } from './utils/print-visibility.util';

/**
 * Follow-up to W4: a FINISHED report's screen shows each parameter as it was at validation (name, group, order,
 * configured Note), the same fields the printout reads from the snapshot. These tests drive the REAL
 * `loadReportDetail` with Master Data changed since validation.
 */
const TENANT = 't1';
const T0 = new Date('2026-01-01T00:00:00.000Z');

/** Today's Master Data parameter (renamed, regrouped, re-ordered and re-noted since the report was validated). */
const liveParam = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  parameterName: `TODAY ${id}`,
  parameterCode: id.toUpperCase(),
  resultType: ResultType.QUANTITATIVE,
  sortOrder: 90,
  createdAt: T0,
  groupName: 'TODAY group',
  notes: 'TODAY note',
  calculationFormula: null,
  decimalPlaces: 1,
  ...over,
});

const snapshotOf = (
  name: string,
  group: string,
  order: number,
  note: string | null,
) =>
  buildResultPrintSnapshot(
    {
      parameterName: name,
      groupName: group,
      sortOrder: order,
      resultType: ResultType.QUANTITATIVE,
      abnormalFlagLogic: AbnormalFlag.BOLD_ONLY,
      notes: note,
    },
    {
      observed1: '5',
      observed2: null,
      flagOption: 'DEFAULT',
      highlightLogic: null,
    },
    undefined,
  );

const value = (resultParamId: string, printSnapshot: unknown) => ({
  id: `v-${resultParamId}`,
  resultParamId,
  printSnapshot,
});

function build(params: unknown[]) {
  const prisma = {
    labReport: { findFirst: jest.fn() },
    labTest: { findFirst: jest.fn().mockResolvedValue(null) },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue([]) },
    labReportOverallResult: { findMany: jest.fn().mockResolvedValue([]) },
    labReportParameterNote: { findMany: jest.fn().mockResolvedValue([]) },
    labReportFrozenContent: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  Object.assign(svc, {
    prisma,
    getResultParams: jest.fn().mockResolvedValue(params),
  });
  return { svc, prisma };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  tenantId: TENANT,
  status: LabReportStatus.RESULT_DONE,
  labTestId: 'lt1',
  usefulFor: null,
  interpretationOfResults: null,
  limitations: null,
  remarks: null,
  references: null,
  orderItem: { branchLabPanelId: null },
  resultValues: [],
  ...over,
});

interface Param {
  id: string;
  parameterName: string;
  groupName: string | null;
  sortOrder: number;
  notes: string | null;
  resultType: ResultType;
  isRemoved?: boolean;
}
const detail = (svc: LabReportService) =>
  (
    svc as unknown as {
      loadReportDetail: (
        id: string,
        t: string,
        b: string | null,
      ) => Promise<{ resultParams: Param[]; definitionFingerprint: string }>;
    }
  ).loadReportDetail('r1', TENANT, 'b1');

describe('a finished report: parameter rows come from the frozen snapshot', () => {
  it("shows the name, group, order and configured Note the report was validated with, not today's Master Data", async () => {
    const { svc, prisma } = build([liveParam('p1'), liveParam('p2')]);
    prisma.labReport.findFirst.mockResolvedValue(
      row({
        resultValues: [
          value(
            'p1',
            snapshotOf('Glucose (at validation)', 'Chemistry', 1, 'fasting'),
          ),
          value('p2', snapshotOf('Urea (at validation)', 'Chemistry', 2, null)),
        ],
      }),
    );
    const out = await detail(svc);
    expect(
      out.resultParams.map((p) => [
        p.id,
        p.parameterName,
        p.groupName,
        p.sortOrder,
        p.notes,
      ]),
    ).toEqual([
      ['p1', 'Glucose (at validation)', 'Chemistry', 1, 'fasting'],
      ['p2', 'Urea (at validation)', 'Chemistry', 2, null],
    ]);
  });

  it('uses the frozen ORDER: a parameter moved up in Master Data after validation stays where it was', async () => {
    // today the live order is p1, p2 (p1 first); at validation p2 was first
    const { svc, prisma } = build([
      liveParam('p1', { sortOrder: 1 }),
      liveParam('p2', { sortOrder: 2 }),
    ]);
    prisma.labReport.findFirst.mockResolvedValue(
      row({
        resultValues: [
          value('p1', snapshotOf('A', 'G', 5, null)),
          value('p2', snapshotOf('B', 'G', 4, null)),
        ],
      }),
    );
    const out = await detail(svc);
    expect(out.resultParams.map((p) => p.id)).toEqual(['p2', 'p1']);
  });

  it('keeps the LIVE parameter when its reading has no snapshot (an old report is unchanged)', async () => {
    const { svc, prisma } = build([liveParam('p1'), liveParam('p2')]);
    prisma.labReport.findFirst.mockResolvedValue(
      row({
        resultValues: [value('p1', null), value('p2', { v: 99, junk: true })],
      }),
    );
    const out = await detail(svc);
    expect(out.resultParams.map((p) => p.parameterName)).toEqual([
      'TODAY p1',
      'TODAY p2',
    ]);
    expect(out.resultParams[0]!.groupName).toBe('TODAY group');
    expect(out.resultParams[0]!.notes).toBe('TODAY note');
  });

  it('overlays only the parameters that have a snapshot; the others stay live', async () => {
    const { svc, prisma } = build([
      liveParam('p1', { sortOrder: 1 }),
      liveParam('p2', { sortOrder: 2 }),
    ]);
    prisma.labReport.findFirst.mockResolvedValue(
      row({
        resultValues: [value('p1', snapshotOf('Frozen one', 'G', 1, null))],
      }),
    );
    const out = await detail(svc);
    expect(out.resultParams.map((p) => p.parameterName)).toEqual([
      'Frozen one',
      'TODAY p2',
    ]);
  });

  it('does NOT touch the result type (the grid section follows the live type) or the W8 fingerprint', async () => {
    const live = [liveParam('p1')];
    const a = build(live);
    a.prisma.labReport.findFirst.mockResolvedValue(
      row({ resultValues: [value('p1', snapshotOf('X', 'Y', 1, null))] }),
    );
    const b = build(live);
    b.prisma.labReport.findFirst.mockResolvedValue(row({ resultValues: [] }));
    const withSnap = await detail(a.svc);
    const without = await detail(b.svc);
    expect(withSnap.resultParams[0]!.resultType).toBe(ResultType.QUANTITATIVE);
    expect(withSnap.definitionFingerprint).toBe(without.definitionFingerprint);
  });

  it('an unfinished report is never overlaid, even if a stale snapshot is left on a value', async () => {
    const unfinished = Object.values(LabReportStatus).filter(
      (s) => !PRINTABLE_REPORT_STATUSES.has(s),
    );
    expect(unfinished.length).toBeGreaterThan(0);
    for (const status of unfinished) {
      const { svc, prisma } = build([liveParam('p1')]);
      prisma.labReport.findFirst.mockResolvedValue(
        row({
          status,
          resultValues: [value('p1', snapshotOf('STALE', 'G', 1, null))],
        }),
      );
      const out = await detail(svc);
      expect(out.resultParams[0]!.parameterName).toBe('TODAY p1');
    }
  });

  it('every printable status overlays', async () => {
    for (const status of PRINTABLE_REPORT_STATUSES) {
      const { svc, prisma } = build([liveParam('p1')]);
      prisma.labReport.findFirst.mockResolvedValue(
        row({
          status,
          resultValues: [value('p1', snapshotOf('FROZEN', 'G', 1, null))],
        }),
      );
      const out = await detail(svc);
      expect(out.resultParams[0]!.parameterName).toBe('FROZEN');
    }
  });

  it('a removed parameter shows its frozen name too (as the printout does)', async () => {
    const { svc, prisma } = build([liveParam('p1')]);
    prisma.labTestResultParam.findMany.mockResolvedValue([
      liveParam('gone', { sortOrder: 2 }),
    ]);
    prisma.labReport.findFirst.mockResolvedValue(
      row({
        resultValues: [
          value('p1', snapshotOf('Live one', 'G', 1, null)),
          value('gone', snapshotOf('Removed one (frozen)', 'G', 2, null)),
        ],
      }),
    );
    const out = await detail(svc);
    const gone = out.resultParams.find((p) => p.id === 'gone')!;
    expect(gone.isRemoved).toBe(true);
    expect(gone.parameterName).toBe('Removed one (frozen)');
  });
});

describe('overlayFrozenParams (pure)', () => {
  const p = (id: string, sortOrder: number) => ({
    id,
    parameterName: `live ${id}`,
    groupName: 'live group' as string | null,
    sortOrder,
    notes: 'live note' as string | null,
    createdAt: T0,
  });

  it('returns the input untouched when no reading has a snapshot', () => {
    const params = [p('a', 1)];
    expect(
      overlayFrozenParams(
        params,
        [{ resultParamId: 'a', printSnapshot: null }],
        { sortByFrozenOrder: true },
      ),
    ).toBe(params);
  });

  it('never mutates the rows it was given', () => {
    const params = [p('a', 1)];
    const before = JSON.stringify(params);
    overlayFrozenParams(
      params,
      [{ resultParamId: 'a', printSnapshot: snapshotOf('N', 'G', 7, null) }],
      { sortByFrozenOrder: true },
    );
    expect(JSON.stringify(params)).toBe(before);
  });

  it('an empty frozen group becomes no group (null), as the live rows use null for none', () => {
    const out = overlayFrozenParams(
      [p('a', 1)],
      [{ resultParamId: 'a', printSnapshot: snapshotOf('N', '', 1, null) }],
      { sortByFrozenOrder: true },
    );
    expect(out[0]!.groupName).toBeNull();
  });

  it('a panel report keeps its member order (no global re-sort), but still takes the frozen name', () => {
    const params = [p('t1-a', 5), p('t2-a', 1)]; // member test 1 first, then member test 2
    const out = overlayFrozenParams(
      params,
      [
        {
          resultParamId: 't1-a',
          printSnapshot: snapshotOf('one', 'G', 5, null),
        },
        {
          resultParamId: 't2-a',
          printSnapshot: snapshotOf('two', 'G', 1, null),
        },
      ],
      { sortByFrozenOrder: false },
    );
    expect(out.map((x) => x.id)).toEqual(['t1-a', 't2-a']);
    expect(out.map((x) => x.parameterName)).toEqual(['one', 'two']);
  });

  it('ties on the frozen order fall back to creation order', () => {
    const a = { ...p('a', 1), createdAt: new Date('2026-02-01T00:00:00Z') };
    const b = { ...p('b', 1), createdAt: new Date('2026-01-01T00:00:00Z') };
    const out = overlayFrozenParams(
      [a, b],
      [
        { resultParamId: 'a', printSnapshot: snapshotOf('A', 'G', 3, null) },
        { resultParamId: 'b', printSnapshot: snapshotOf('B', 'G', 3, null) },
      ],
      { sortByFrozenOrder: true },
    );
    expect(out.map((x) => x.id)).toEqual(['b', 'a']);
  });
});
