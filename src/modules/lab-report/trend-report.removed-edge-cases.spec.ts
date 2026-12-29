/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { LabReportStatus, ResultFlagOption, ResultType } from '@prisma/client';
import { TrendReportService } from './trend-report.service';
import type { TrendResultsResponse } from './entities/trend-report.entity';
import { ActiveBranchRequiredException } from './exceptions/lab-report.exceptions';

/**
 * Edge cases of the removed-parameter history (a parameter soft-deleted, or the whole test deleted, after
 * results were saved). Each case tries to make the trend show WRONG data: a parameter that is not this
 * patient's, a result glued to the wrong row, a parameter of another test, a crash on odd input.
 */

const mockPanelId = jest.fn<string | undefined, []>();
jest.mock('../../prisma/tenant-context', () => ({
  getReferralPanelId: () => mockPanelId(),
}));

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TENANT = 't1';
const BRANCH = 'b1';
const TEST_ID = 'test-1';

function build() {
  const prisma = {
    labReport: { findFirst: jest.fn(), findMany: jest.fn() },
    labTest: { findFirst: jest.fn() },
    labTestResultParam: { findMany: jest.fn() },
    labReportResultValue: { findMany: jest.fn().mockResolvedValue([]) },
    labReportFrozenContent: { findFirst: jest.fn().mockResolvedValue(null) },
    labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
    orderSampleTest: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const tenantService = {
    getLocale: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }),
  };
  const service = new TrendReportService(
    prisma as never,
    tenantService as never,
  );
  return { service, prisma };
}

const openedRow = () => ({
  id: 'r-open',
  status: LabReportStatus.APPROVED,
  labTestId: TEST_ID,
  orderItem: {
    deletedAt: null,
    order: {
      patientId: 'p1',
      referralPanelId: null as string | null,
      patient: {
        salutation: 'MR',
        firstName: 'Asha',
        middleName: null,
        lastName: 'Rao',
        umId: 'UH-1',
      },
    },
  },
});

/** A parameter row exactly as the trend selects it (live or removed alike). */
const row = (id: string, over: Loose = {}): Loose => ({
  id,
  parameterName: `Param ${id}`,
  parameterCode: id.toUpperCase(),
  groupName: null,
  resultType: ResultType.QUANTITATIVE,
  reportingUnit: 'mg/dL',
  sortOrder: 1,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

const hist = (id: string, orderCode: string, date: string) => ({
  id,
  approvedAt: new Date(date),
  orderItemId: `oi-${id}`,
  labTestId: TEST_ID,
  memberBranchLabTestId: null,
  orderItem: { order: { orderCode, orderDate: new Date(date) } },
});

const val = (
  labReportId: string,
  resultParamId: string,
  observed1: string,
  over: Loose = {},
) => ({
  labReportId,
  resultParamId,
  observed1,
  observed2: null,
  unit: 'mg/dL',
  referenceDisplay: null,
  referenceRangeId: null,
  flagOption: ResultFlagOption.DEFAULT,
  ...over,
});

/**
 * Wire the mocks: live rows for `deletedAt: null`, removed rows for the `deletedAt: {not: null}` lookup, the
 * ids `candidates` for the removed-parameter candidate query (the one with `distinct`), and `values` for
 * the results query.
 */
function wire(
  prisma: ReturnType<typeof build>['prisma'],
  o: {
    live: Loose[];
    removed?: Loose[];
    candidates?: string[];
    values?: Loose[];
  },
) {
  prisma.labReport.findFirst.mockResolvedValue(openedRow());
  prisma.labTest.findFirst.mockResolvedValue({
    testName: 'Lipid Profile',
    testDisplayName: null,
  });
  prisma.labReport.findMany.mockResolvedValue([
    hist('r-old', 'ORD-1', '2026-01-10T00:00:00Z'),
    hist('r-open', 'ORD-3', '2026-03-10T00:00:00Z'),
  ]);
  prisma.labTestResultParam.findMany.mockImplementation(
    (args: { where: { deletedAt: unknown } }) =>
      Promise.resolve(
        args.where.deletedAt === null ? o.live : (o.removed ?? []),
      ),
  );
  prisma.labReportResultValue.findMany.mockImplementation(
    (args: { distinct?: unknown }) =>
      Promise.resolve(
        args.distinct
          ? (o.candidates ?? []).map((id) => ({ resultParamId: id }))
          : (o.values ?? []),
      ),
  );
}

/** The value query that looks for REMOVED parameters (the only one with `distinct`); the template also reads the opened
 * report's frozen snapshots, so it is no longer the first value query. */
const removedValueCall = (prisma: ReturnType<typeof build>['prisma']) =>
  (
    prisma.labReportResultValue.findMany.mock.calls as Array<
      [{ where: Loose; distinct?: unknown }]
    >
  ).find(([arg]) => arg.distinct)!;

const cellsOf = (out: TrendResultsResponse, id: string) =>
  out.parameters.find((p) => p.resultParamId === id)?.cells ?? {};

describe('Trend Report: removed parameters, adversarial cases', () => {
  beforeEach(() => mockPanelId.mockReset());

  it('a candidate id whose parameter belongs to ANOTHER test never becomes a row (the lookup is limited to this test)', async () => {
    const { service, prisma } = build();
    // the values table names an id, but the parameter table (limited to this test) returns nothing for it
    wire(prisma, { live: [row('a')], removed: [], candidates: ['foreign'] });
    const out = await service.getTemplate('r-open', TENANT, BRANCH);
    expect(out.parameters.map((p) => p.resultParamId)).toEqual(['a']);
    const lookup = prisma.labTestResultParam.findMany.mock.calls[1] as [
      { where: Loose },
    ];
    expect(lookup[0].where.labTestId).toBe(TEST_ID);
  });

  it('a stray value row of a foreign parameter in the results query is ignored (the value query asks only for listed parameters)', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('a')],
      values: [val('r-open', 'a', '1')],
    });
    await service.getResults('r-open', TENANT, BRANCH);
    const calls = prisma.labReportResultValue.findMany.mock.calls as Array<
      [{ where: Loose; distinct?: unknown }]
    >;
    const resultsCall = calls.find(([arg]) => !arg.distinct)!;
    expect(resultsCall[0].where.resultParamId).toEqual({ in: ['a'] });
  });

  it('a live and a removed parameter with the SAME name and code stay two rows; no result jumps from one row to the other', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [
        row('new', {
          parameterName: 'Albumin',
          parameterCode: 'ALB',
          sortOrder: 1,
        }),
      ],
      removed: [
        row('old', {
          parameterName: 'Albumin',
          parameterCode: 'ALB',
          sortOrder: 1,
        }),
      ],
      candidates: ['old'],
      values: [val('r-old', 'old', '4.1'), val('r-open', 'new', '3.9')],
    });
    const tpl = await service.getTemplate('r-open', TENANT, BRANCH);
    expect(tpl.parameters.map((p) => [p.resultParamId, p.isRemoved])).toEqual([
      ['new', false],
      ['old', true],
    ]);
    const out = await service.getResults('r-open', TENANT, BRANCH);
    expect(Object.keys(cellsOf(out, 'old'))).toEqual(['r-old']);
    expect(Object.keys(cellsOf(out, 'new'))).toEqual(['r-open']);
    expect(cellsOf(out, 'old')['r-old']?.observed1).toBe('4.1');
    expect(cellsOf(out, 'new')['r-open']?.observed1).toBe('3.9');
  });

  it('a removed parameter that only an OLD report has: no cell in this order, no band, no crash', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('a')],
      removed: [row('gone')],
      candidates: ['gone'],
      values: [val('r-old', 'gone', '7')],
    });
    const out = await service.getResults('r-open', TENANT, BRANCH);
    const g = out.parameters.find((p) => p.resultParamId === 'gone')!;
    expect(Object.keys(g.cells)).toEqual(['r-old']);
    expect(g.band).toBeNull();
  });

  it("a removed parameter that only THIS order has still shows in this order's column", async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('a')],
      removed: [row('gone')],
      candidates: ['gone'],
      values: [val('r-open', 'gone', '7')],
    });
    const out = await service.getResults('r-open', TENANT, BRANCH);
    expect(Object.keys(cellsOf(out, 'gone'))).toEqual(['r-open']);
  });

  it('a removed QUALITATIVE parameter with number-like text is text: no flag, no plot', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [],
      removed: [row('gone', { resultType: ResultType.QUALITATIVE })],
      candidates: ['gone'],
      values: [val('r-old', 'gone', '12')],
    });
    const out = await service.getResults('r-open', TENANT, BRANCH);
    const cell = cellsOf(out, 'gone')['r-old']!;
    expect(cell.flag).toBeNull();
    expect(cell.plot).toBeNull();
  });

  it('a removed parameter result saved with no unit has an unknown unit (never the parameter unit)', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [],
      removed: [
        row('a', { reportingUnit: 'g/dL' }),
        row('b', { reportingUnit: '   ', sortOrder: 2 }),
      ],
      candidates: ['a', 'b'],
      values: [
        val('r-old', 'a', '5', { unit: null }),
        val('r-old', 'b', '5', { unit: null }),
      ],
    });
    const out = await service.getResults('r-open', TENANT, BRANCH);
    expect(cellsOf(out, 'a')['r-old']?.unit).toBeNull();
    expect(cellsOf(out, 'b')['r-old']?.unit).toBeNull();
  });

  it('a hard-deleted test row gives an empty name, not an error; the removed parameters still come', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [], removed: [row('a')], candidates: ['a'] });
    prisma.labTest.findFirst.mockResolvedValue(null);
    const out = await service.getTemplate('r-open', TENANT, BRANCH);
    expect(out.testName).toBe('');
    expect(out.parameters).toHaveLength(1);
  });

  it('a blank display name falls back to the test name', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [row('a')] });
    prisma.labTest.findFirst.mockResolvedValue({
      testName: 'Lipid Profile',
      testDisplayName: '   ',
    });
    expect((await service.getTemplate('r-open', TENANT, BRANCH)).testName).toBe(
      'Lipid Profile',
    );
  });

  it.each([null, undefined, ''])(
    'with no active branch (%p) both endpoints stop before reading any parameter or value',
    async (branch) => {
      const { service, prisma } = build();
      wire(prisma, { live: [row('a')] });
      await expect(
        service.getTemplate('r-open', TENANT, branch as never),
      ).rejects.toBeInstanceOf(ActiveBranchRequiredException);
      await expect(
        service.getResults('r-open', TENANT, branch as never),
      ).rejects.toBeInstanceOf(ActiveBranchRequiredException);
      expect(prisma.labTestResultParam.findMany).not.toHaveBeenCalled();
      expect(prisma.labReportResultValue.findMany).not.toHaveBeenCalled();
    },
  );

  it('template and results list the same parameters in the same order (live and removed mixed)', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('a', { sortOrder: 1 }), row('c', { sortOrder: 3 })],
      removed: [row('b', { sortOrder: 2 })],
      candidates: ['b'],
      values: [val('r-old', 'b', '1')],
    });
    const tpl = await service.getTemplate('r-open', TENANT, BRANCH);
    const out = await service.getResults('r-open', TENANT, BRANCH);
    expect(out.parameters.map((p) => p.resultParamId)).toEqual(
      tpl.parameters.map((p) => p.resultParamId),
    );
    expect(tpl.parameters.map((p) => p.resultParamId)).toEqual(['a', 'b', 'c']);
  });

  it('equal order keys keep live rows first, and the removed rows in the order the database gave them', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('live1'), row('live2')],
      removed: [row('rem1'), row('rem2')],
      candidates: ['rem1', 'rem2'],
    });
    const tpl = await service.getTemplate('r-open', TENANT, BRANCH);
    expect(tpl.parameters.map((p) => p.resultParamId)).toEqual([
      'live1',
      'live2',
      'rem1',
      'rem2',
    ]);
  });

  it('a removed parameter sorts by Master Data order even when it sat first or last', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('m', { sortOrder: 5 })],
      removed: [row('first', { sortOrder: 0 }), row('last', { sortOrder: 99 })],
      candidates: ['first', 'last'],
    });
    const tpl = await service.getTemplate('r-open', TENANT, BRANCH);
    expect(tpl.parameters.map((p) => p.resultParamId)).toEqual([
      'first',
      'm',
      'last',
    ]);
  });

  it('asks the database for removed parameters with exactly one value query and one parameter query, and only when something is missing', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [row('a')], candidates: [] });
    await service.getTemplate('r-open', TENANT, BRANCH);
    // the template reads the opened report's frozen snapshots (1) and looks for removed parameters (1)
    expect(prisma.labReportResultValue.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.labTestResultParam.findMany).toHaveBeenCalledTimes(1);

    const second = build();
    wire(second.prisma, {
      live: [row('a')],
      removed: [row('g')],
      candidates: ['g'],
    });
    await second.service.getTemplate('r-open', TENANT, BRANCH);
    expect(second.prisma.labReportResultValue.findMany).toHaveBeenCalledTimes(
      2,
    );
    expect(second.prisma.labTestResultParam.findMany).toHaveBeenCalledTimes(2);
  });

  it('every live id is excluded from the removed lookup (a live parameter is never reported as removed)', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [row('a'), row('b')], candidates: [] });
    await service.getTemplate('r-open', TENANT, BRANCH);
    const where = removedValueCall(prisma)[0].where;
    expect(where.resultParamId).toEqual({ notIn: ['a', 'b'] });
  });

  it('even if the database returned a live id as a candidate, it is not listed twice', async () => {
    const { service, prisma } = build();
    wire(prisma, {
      live: [row('a')],
      removed: [],
      candidates: ['a'], // would be a bug in the query; the code must still not double-list
    });
    const tpl = await service.getTemplate('r-open', TENANT, BRANCH);
    expect(tpl.parameters.filter((p) => p.resultParamId === 'a')).toHaveLength(
      1,
    );
  });

  it("the opened report is read with the caller's tenant and branch for the history of removed parameters", async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [], removed: [row('g')], candidates: ['g'] });
    await service.getTemplate('r-open', 'tenant-X', 'branch-Y');
    const where = removedValueCall(prisma)[0].where;
    expect(where.tenantId).toBe('tenant-X');
    expect(where.labReport.tenantId).toBe('tenant-X');
    expect(where.labReport.branchId).toBe('branch-Y');
  });

  it('a B2B panel session limits the history of removed parameters to its own panel but never hides its own opened report', async () => {
    mockPanelId.mockReturnValue('panel-9');
    const { service, prisma } = build();
    wire(prisma, { live: [], removed: [row('g')], candidates: ['g'] });
    const opened = openedRow();
    opened.orderItem.order.referralPanelId = 'panel-9';
    prisma.labReport.findFirst.mockResolvedValue(opened);
    await service.getTemplate('r-open', TENANT, BRANCH);
    const lr = removedValueCall(prisma)[0].where.labReport as Loose;
    expect(lr.OR[0]).toEqual({ id: 'r-open' });
    expect(JSON.stringify(lr.OR[1])).toContain('"referralPanelId":"panel-9"');
  });

  it('with no panel in the session the history is NOT limited to a panel', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [], removed: [row('g')], candidates: ['g'] });
    await service.getTemplate('r-open', TENANT, BRANCH);
    const lr = removedValueCall(prisma)[0].where.labReport as Loose;
    expect(JSON.stringify(lr.OR[1])).not.toContain('referralPanelId');
  });

  it('the history only counts reports that are finished and whose order is alive (Approved or Published; not cancelled, not deleted)', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [], removed: [row('g')], candidates: ['g'] });
    await service.getTemplate('r-open', TENANT, BRANCH);
    const lr = removedValueCall(prisma)[0].where.labReport as Loose;
    const history = lr.OR[1];
    expect(history.status.in.sort()).toEqual(['APPROVED', 'PUBLISHED']);
    expect(history.orderItem.deletedAt).toBeNull();
    expect(history.orderItem.order.deletedAt).toBeNull();
    expect(history.orderItem.order.status).toEqual({ not: 'CANCELLED' });
    expect(history.orderItem.order.patientId).toBe('p1');
    expect(history.labTestId).toBe(TEST_ID);
  });

  it('a soft-deleted saved value never makes a parameter appear (only live value rows count)', async () => {
    const { service, prisma } = build();
    wire(prisma, { live: [], removed: [], candidates: [] });
    await service.getTemplate('r-open', TENANT, BRANCH);
    const where = removedValueCall(prisma)[0].where;
    expect(where.deletedAt).toBeNull();
  });
});
