import { LabReportStatus, ResultFlagOption, ResultType } from '@prisma/client';
import { TrendReportService } from './trend-report.service';
import type {
  TrendParameterResult,
  TrendResultsResponse,
} from './entities/trend-report.entity';
import {
  ActiveBranchRequiredException,
  LabReportNotFoundException,
} from './exceptions/lab-report.exceptions';
import {
  TrendReportNoTestException,
  TrendReportNotAvailableException,
} from './exceptions/trend-report.exceptions';

const mockPanelId = jest.fn<string | undefined, []>();
jest.mock('../../prisma/tenant-context', () => ({
  getReferralPanelId: () => mockPanelId(),
}));

/** The `where` of the first call of a mocked Prisma method, typed loosely for assertions. */
interface WhereArg {
  [key: string]: unknown;
  orderItem?: { order?: { referralPanelId?: string } };
  deletedAt?: unknown;
  id?: unknown;
  OR?: unknown;
}

/** A loosely typed object from a recorded Prisma `where` (assertions only). */
type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function firstWhere(fn: jest.Mock): WhereArg {
  return (fn.mock.calls[0] as [{ where: WhereArg }])[0].where;
}

/** The `where` of the value query that looks for REMOVED parameters (the only one with `distinct`): the template also reads
 * the opened report's frozen snapshots, so it is not the first value query. */
function removedLookupWhere(fn: jest.Mock): WhereArg {
  const call = (
    fn.mock.calls as Array<[{ where: WhereArg; distinct?: unknown }]>
  ).find(([arg]) => arg.distinct);
  if (!call) throw new Error('no removed-parameter lookup was made');
  return call[0].where;
}

/** The first parameter of a results response (fails the test when there is none). */
function firstParam(out: TrendResultsResponse): TrendParameterResult {
  const p = out.parameters[0];
  if (!p) throw new Error('expected at least one parameter');
  return p;
}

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
    labTestReferenceRange: { findMany: jest.fn() },
    orderSampleTest: { findMany: jest.fn() },
  };
  const tenantService = {
    getLocale: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }),
  };
  const service = new TrendReportService(
    prisma as never,
    tenantService as never,
  );
  return { service, prisma, tenantService };
}

const openedRow = (over: Record<string, unknown> = {}) => ({
  id: 'r-open',
  status: LabReportStatus.APPROVED,
  labTestId: TEST_ID,
  orderItem: {
    deletedAt: null,
    order: {
      patientId: 'p1',
      referralPanelId: null,
      patient: {
        salutation: 'MR',
        firstName: 'Asha',
        middleName: null,
        lastName: 'Rao',
        umId: 'UH-1',
      },
    },
  },
  ...over,
});

const param = (
  id: string,
  resultType: ResultType = ResultType.QUANTITATIVE,
) => ({
  id,
  parameterName: `Param ${id}`,
  parameterCode: id.toUpperCase(),
  groupName: null,
  resultType,
  reportingUnit: 'mg/dL',
  notes: null,
});

/** A soft-deleted parameter row as the trend reads it (the order columns let it merge into Master Data order). */
const removedParam = (
  id: string,
  sortOrder: number,
  resultType: ResultType = ResultType.QUANTITATIVE,
) => ({
  ...param(id, resultType),
  sortOrder,
  createdAt: new Date('2026-01-01T00:00:00Z'),
});

const historyRow = (id: string, orderCode: string, orderDate: string) => ({
  id,
  approvedAt: new Date(orderDate),
  orderItemId: `oi-${id}`,
  labTestId: TEST_ID,
  memberBranchLabTestId: null,
  orderItem: { order: { orderCode, orderDate: new Date(orderDate) } },
});

const value = (
  labReportId: string,
  resultParamId: string,
  observed1: string,
  over: Record<string, unknown> = {},
) => ({
  labReportId,
  resultParamId,
  observed1,
  observed2: null,
  unit: 'mg/dL',
  referenceDisplay: null,
  referenceRangeId: 'rng-1',
  flagOption: ResultFlagOption.DEFAULT,
  ...over,
});

describe('TrendReportService', () => {
  beforeEach(() => mockPanelId.mockReturnValue(undefined));

  describe('access rules (both endpoints)', () => {
    it('requires an active branch', async () => {
      const { service } = build();
      await expect(service.getResults('r', TENANT, null)).rejects.toThrow(
        ActiveBranchRequiredException,
      );
      await expect(service.getTemplate('r', TENANT, null)).rejects.toThrow(
        ActiveBranchRequiredException,
      );
    });

    it('looks the report up by tenant, active branch and not deleted', async () => {
      const { service, prisma } = build();
      prisma.labReport.findFirst.mockResolvedValue(null);
      await expect(service.getResults('r1', TENANT, BRANCH)).rejects.toThrow(
        LabReportNotFoundException,
      );
      expect(firstWhere(prisma.labReport.findFirst)).toEqual({
        id: 'r1',
        tenantId: TENANT,
        branchId: BRANCH,
        deletedAt: null,
      });
    });

    // CR-04 v4.0 (decision of 2026-12-16): Result Done and Provisionally Approved reports may also be opened.
    it.each(
      Object.values(LabReportStatus).filter(
        (s) =>
          s !== 'APPROVED' &&
          s !== 'PUBLISHED' &&
          s !== 'RESULT_DONE' &&
          s !== 'PROVISIONAL',
      ),
    )('refuses a %s report', async (status) => {
      const { service, prisma } = build();
      prisma.labReport.findFirst.mockResolvedValue(openedRow({ status }));
      await expect(service.getResults('r', TENANT, BRANCH)).rejects.toThrow(
        TrendReportNotAvailableException,
      );
    });

    it.each(['RESULT_DONE', 'PROVISIONAL', 'APPROVED', 'PUBLISHED'] as const)(
      'does not refuse a %s report (its Trend Report can be opened)',
      async (status) => {
        const { service, prisma } = build();
        prisma.labReport.findFirst.mockResolvedValue(openedRow({ status }));
        // The rest of the call may need more mocks than this access test sets up; only the status gate matters here.
        const error: unknown = await service
          .getTemplate('r', TENANT, BRANCH)
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(error).not.toBeInstanceOf(TrendReportNotAvailableException);
      },
    );

    it('refuses a report with no catalogue test', async () => {
      const { service, prisma } = build();
      prisma.labReport.findFirst.mockResolvedValue(
        openedRow({ labTestId: null }),
      );
      await expect(service.getTemplate('r', TENANT, BRANCH)).rejects.toThrow(
        TrendReportNoTestException,
      );
    });

    it("hides another panel's report from a B2B session as a 404", async () => {
      mockPanelId.mockReturnValue('panel-A');
      const { service, prisma } = build();
      const row = openedRow();
      row.orderItem.order.referralPanelId = 'panel-B' as never;
      prisma.labReport.findFirst.mockResolvedValue(row);
      await expect(service.getResults('r', TENANT, BRANCH)).rejects.toThrow(
        LabReportNotFoundException,
      );
    });
  });

  describe('getTemplate', () => {
    it('returns the test name, patient, time zone and parameters in order', async () => {
      const { service, prisma } = build();
      prisma.labReport.findFirst.mockResolvedValue(openedRow());
      prisma.labTest.findFirst.mockResolvedValue({
        testName: 'Lipid Profile',
        testDisplayName: null,
      });
      prisma.labTestResultParam.findMany.mockResolvedValue([
        param('a'),
        param('b', ResultType.QUALITATIVE),
      ]);
      const out = await service.getTemplate('r-open', TENANT, BRANCH);
      expect(out).toMatchObject({
        reportId: 'r-open',
        testName: 'Lipid Profile',
        patient: { name: 'Mr. Asha Rao', uhid: 'UH-1' },
        timezone: 'Asia/Kolkata',
      });
      expect(out.parameters.map((p) => [p.resultParamId, p.isNumeric])).toEqual(
        [
          ['a', true],
          ['b', false],
        ],
      );
      expect(firstWhere(prisma.labTestResultParam.findMany)).toEqual({
        labTestId: TEST_ID,
        tenantId: TENANT,
        deletedAt: null,
      });
    });

    describe('names as they were when the report was validated', () => {
      /** A valid print snapshot (version 1) that froze this name, group and order. */
      const snap = (name: string, group: string, order: number) => ({
        v: 1,
        o1: { style: null, label: null, abnormal: false },
        o2: { style: null, label: null, abnormal: false },
        name,
        group,
        order,
        type: 'QUANTITATIVE',
        note: null,
      });

      it('labels each row with its frozen name, group and order, not the live Master Data one', async () => {
        const { service, prisma } = build();
        prisma.labReport.findFirst.mockResolvedValue(openedRow());
        prisma.labTest.findFirst.mockResolvedValue({
          testName: 'Hemoglobin RENAMED TEST',
          testDisplayName: null,
        });
        prisma.labTestResultParam.findMany.mockResolvedValue([
          { ...param('a'), parameterName: 'Hemoglobin RENAMED', sortOrder: 1 },
          { ...param('b'), parameterName: 'Platelets', sortOrder: 2 },
        ]);
        prisma.labReportFrozenContent.findFirst.mockResolvedValue({
          testName: 'Hemoglobin Test',
          src: 'VALIDATE',
          frozenAt: new Date(),
        });
        prisma.labReportResultValue.findMany.mockResolvedValue([
          { resultParamId: 'a', printSnapshot: snap('Hemoglobin', 'CBC', 2) },
          { resultParamId: 'b', printSnapshot: snap('Platelets', 'CBC', 1) },
        ]);
        const out = await service.getTemplate('r-open', TENANT, BRANCH);
        expect(out.testName).toBe('Hemoglobin Test');
        // frozen order wins too: b (frozen order 1) now comes before a (frozen order 2)
        expect(
          out.parameters.map((p) => [p.resultParamId, p.name, p.groupName]),
        ).toEqual([
          ['b', 'Platelets', 'CBC'],
          ['a', 'Hemoglobin', 'CBC'],
        ]);
      });

      it('an old report with no frozen copy keeps the live names', async () => {
        const { service, prisma } = build();
        prisma.labReport.findFirst.mockResolvedValue(openedRow());
        prisma.labTest.findFirst.mockResolvedValue({
          testName: 'Live Test Name',
          testDisplayName: null,
        });
        prisma.labTestResultParam.findMany.mockResolvedValue([
          { ...param('a'), parameterName: 'Live Name' },
        ]);
        // no frozen-content row, and a reading with no snapshot
        prisma.labReportResultValue.findMany.mockResolvedValue([
          { resultParamId: 'a', printSnapshot: null },
        ]);
        const out = await service.getTemplate('r-open', TENANT, BRANCH);
        expect(out.testName).toBe('Live Test Name');
        expect(out.parameters.map((p) => p.name)).toEqual(['Live Name']);
      });

      it('an empty frozen test name falls back to the live name (a header with no name helps nobody)', async () => {
        const { service, prisma } = build();
        prisma.labReport.findFirst.mockResolvedValue(openedRow());
        prisma.labTest.findFirst.mockResolvedValue({
          testName: 'Live Test Name',
          testDisplayName: null,
        });
        prisma.labTestResultParam.findMany.mockResolvedValue([param('a')]);
        prisma.labReportFrozenContent.findFirst.mockResolvedValue({
          testName: null,
          src: 'VALIDATE',
          frozenAt: new Date(),
        });
        const out = await service.getTemplate('r-open', TENANT, BRANCH);
        expect(out.testName).toBe('Live Test Name');
      });

      it('only reads the OPENED report frozen content and readings (never another report)', async () => {
        const { service, prisma } = build();
        prisma.labReport.findFirst.mockResolvedValue(openedRow());
        prisma.labTest.findFirst.mockResolvedValue({
          testName: 'T',
          testDisplayName: null,
        });
        prisma.labTestResultParam.findMany.mockResolvedValue([param('a')]);
        await service.getTemplate('r-open', TENANT, BRANCH);
        expect(
          (
            prisma.labReportFrozenContent.findFirst.mock.calls[0] as [
              { where: WhereArg },
            ]
          )[0].where,
        ).toMatchObject({
          labReportId: 'r-open',
          tenantId: TENANT,
          deletedAt: null,
        });
        expect(
          (
            prisma.labReportResultValue.findMany.mock.calls[0] as [
              { where: WhereArg },
            ]
          )[0].where,
        ).toMatchObject({
          labReportId: 'r-open',
          tenantId: TENANT,
          deletedAt: null,
        });
      });
    });
  });

  describe('getResults', () => {
    function setup() {
      const ctx = build();
      ctx.prisma.labReport.findFirst.mockResolvedValue(openedRow());
      ctx.prisma.labTestResultParam.findMany.mockResolvedValue([param('a')]);
      ctx.prisma.orderSampleTest.findMany.mockResolvedValue([]);
      ctx.prisma.labReport.findMany.mockResolvedValue([
        historyRow('r-old', 'ORD-1', '2026-01-10T00:00:00Z'),
        historyRow('r-open', 'ORD-3', '2026-03-10T00:00:00Z'),
        historyRow('r-mid', 'ORD-2', '2026-02-10T00:00:00Z'),
      ]);
      ctx.prisma.labTestReferenceRange.findMany.mockResolvedValue([
        {
          id: 'rng-1',
          paramId: 'a',
          lowerLimit: '0',
          upperLimit: '200',
          unit: 'mg/dL',
        },
        {
          id: 'rng-2',
          paramId: 'a',
          lowerLimit: '0',
          upperLimit: '150',
          unit: 'mg/dL',
        },
        // another parameter's range: must never be used for parameter 'a'
        {
          id: 'rng-other',
          paramId: 'zzz',
          lowerLimit: '4.8',
          upperLimit: '8.3',
          unit: 'mg/dL',
        },
      ]);
      return ctx;
    }

    it('limits the history by tenant, branch, test copy, patient, status and live rows, and always keeps the opened report', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([]);
      await service.getResults('r-open', TENANT, BRANCH);
      const where = firstWhere(prisma.labReport.findMany);
      expect(where).toMatchObject({
        tenantId: TENANT,
        branchId: BRANCH,
        deletedAt: null,
      });
      const [openedOnly, history] = where.OR as Loose[];
      // the opened report is a column whatever happened to its order afterwards
      expect(openedOnly).toEqual({ id: 'r-open' });
      expect(history).toMatchObject({
        labTestId: TEST_ID,
        status: { in: ['APPROVED', 'PUBLISHED'] },
        orderItem: {
          deletedAt: null,
          order: {
            patientId: 'p1',
            deletedAt: null,
            status: { not: 'CANCELLED' },
          },
        },
      });
      expect(
        ((history?.orderItem as Loose).order as Loose).referralPanelId,
      ).toBeUndefined();
    });

    it('adds the panel to the history filter for a B2B session', async () => {
      mockPanelId.mockReturnValue('panel-A');
      const { service, prisma } = setup();
      const row = openedRow();
      row.orderItem.order.referralPanelId = 'panel-A' as never;
      prisma.labReport.findFirst.mockResolvedValue(row);
      prisma.labReportResultValue.findMany.mockResolvedValue([]);
      await service.getResults('r-open', TENANT, BRANCH);
      const [, history] = firstWhere(prisma.labReport.findMany).OR as Loose[];
      expect(
        ((history?.orderItem as Loose).order as Loose).referralPanelId,
      ).toBe('panel-A');
    });

    it('only live samples set the column date: deleted, cancelled, discarded and repeat samples are skipped', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([]);
      await service.getResults('r-open', TENANT, BRANCH);
      const where = firstWhere(prisma.orderSampleTest.findMany);
      expect(where).toMatchObject({
        deletedAt: null,
        sample: {
          is: {
            deletedAt: null,
            status: { notIn: ['CANCELLED', 'DISCARDED', 'REPEAT'] },
          },
        },
      });
    });

    it('orders columns newest first and marks this order', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(out.columns.map((c) => c.reportId)).toEqual([
        'r-open',
        'r-mid',
        'r-old',
      ]);
      expect(out.columns.map((c) => c.isThisOrder)).toEqual([
        true,
        false,
        false,
      ]);
      expect(out.columns[0]).toMatchObject({
        dateSource: 'ORDER_DATE',
        orderCode: 'ORD-3',
      });
    });

    it.each(['RESULT_DONE', 'PROVISIONAL', 'APPROVED'] as const)(
      'says which status the opened report has (%s), so the screen can tag the "This order" column',
      async (status) => {
        const { service, prisma } = setup();
        prisma.labReport.findFirst.mockResolvedValue(openedRow({ status }));
        prisma.labReportResultValue.findMany.mockResolvedValue([]);
        const out = await service.getResults('r-open', TENANT, BRANCH);
        expect(out.thisOrderStatus).toBe(status);
      },
    );

    it('uses the earliest sample collection time as the column date', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([]);
      prisma.orderSampleTest.findMany.mockResolvedValue([
        {
          orderItemId: 'oi-r-old',
          labTestId: TEST_ID,
          sample: { collectedAt: new Date('2026-01-12T05:00:00Z') },
        },
        {
          orderItemId: 'oi-r-old',
          labTestId: TEST_ID,
          sample: { collectedAt: new Date('2026-01-11T05:00:00Z') },
        },
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      const old = out.columns.find((c) => c.reportId === 'r-old');
      expect(old).toMatchObject({
        date: '2026-01-11T05:00:00.000Z',
        dateSource: 'COLLECTED',
      });
    });

    it('flags each point from its own saved range and marks a different range', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '212'), // range 0-200 -> High
        value('r-mid', 'a', '160', { referenceRangeId: 'rng-2' }), // 0-150 -> High, different range
        value('r-old', 'a', '160'), // 0-200 -> Normal, same range
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      const cells = firstParam(out).cells;
      expect(cells['r-open']).toMatchObject({
        flag: 'HIGH',
        rangeDiffers: false,
      });
      expect(cells['r-mid']).toMatchObject({
        flag: 'HIGH',
        rangeDiffers: true,
      });
      expect(cells['r-old']).toMatchObject({
        flag: 'NORMAL',
        rangeDiffers: false,
      });
      expect(firstParam(out).band).toEqual({
        lower: 0,
        upper: 200,
        unit: 'mg/dL',
      });
      expect(firstParam(out).bandNote).toBeNull();
    });

    it('leaves out a column that has no result for a parameter', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100'),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(Object.keys(firstParam(out).cells)).toEqual(['r-open']);
    });

    it('draws no band and no flag when the opened result has no saved range', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100', { referenceRangeId: null }),
        value('r-old', 'a', '100'),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(firstParam(out)).toMatchObject({
        band: null,
        bandNote: 'NO_RANGE',
      });
      expect(firstParam(out).cells['r-open']).toMatchObject({
        flag: null,
        flagNote: 'NO_RANGE',
      });
      // history still flags from its own saved range, but is not "different" (nothing to compare)
      expect(firstParam(out).cells['r-old']).toMatchObject({
        flag: 'NORMAL',
        rangeDiffers: false,
      });
    });

    it('does not plot a point whose unit differs from this order', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100'),
        value('r-old', 'a', '1', { unit: 'g/L', referenceRangeId: null }),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(firstParam(out).cells['r-old']).toMatchObject({
        plot: null,
        plotNote: 'DIFFERENT_UNIT',
      });
    });

    it('a result saved with no unit takes the unit of its saved range, never the current parameter unit', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100'),
        // no unit of its own, range saved with it states mg/dL
        value('r-old', 'a', '100', { unit: null }),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(firstParam(out).cells['r-old']).toMatchObject({
        unit: 'mg/dL',
        plot: { value: 100, bound: null },
      });
    });

    it('a result with no unit and no saved range has an unknown unit: it is not shown with the current parameter unit and not drawn next to results in a unit', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100'),
        value('r-old', 'a', '110', { unit: null, referenceRangeId: null }),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(firstParam(out).cells['r-old']).toMatchObject({
        unit: null,
        plot: null,
        plotNote: 'DIFFERENT_UNIT',
      });
    });

    it('ignores a saved range that belongs to another parameter: no flag, no band from it', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100', { referenceRangeId: 'rng-other' }),
        value('r-old', 'a', '100', { referenceRangeId: 'rng-other' }),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(firstParam(out)).toMatchObject({
        band: null,
        bandNote: 'NO_RANGE',
      });
      expect(firstParam(out).cells['r-open']).toMatchObject({
        flag: null,
        flagNote: 'NO_RANGE',
      });
      expect(firstParam(out).cells['r-old']).toMatchObject({
        flag: null,
        flagNote: 'NO_RANGE',
      });
    });

    it('keeps the technician choice as a tag without changing the flag', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100', {
          flagOption: ResultFlagOption.HIGHLIGHT,
        }),
      ]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      expect(firstParam(out).cells['r-open']).toMatchObject({
        flag: 'NORMAL',
        manual: 'HIGHLIGHT',
      });
    });

    it('reads a range by id without a deleted filter (an old range stays readable)', async () => {
      const { service, prisma } = setup();
      prisma.labReportResultValue.findMany.mockResolvedValue([
        value('r-open', 'a', '100'),
      ]);
      await service.getResults('r-open', TENANT, BRANCH);
      const where = firstWhere(prisma.labTestReferenceRange.findMany);
      expect(where.deletedAt).toBeUndefined();
      expect(where.id).toEqual({ in: ['rng-1'] });
    });

    it('skips the value query when the test has no parameters', async () => {
      const { service, prisma } = setup();
      prisma.labTestResultParam.findMany.mockResolvedValue([]);
      const out = await service.getResults('r-open', TENANT, BRANCH);
      // The only value query is the one that looks for removed parameters; the results query is skipped.
      const calls = prisma.labReportResultValue.findMany.mock.calls as Array<
        [{ where: Loose; select: Loose }]
      >;
      expect(calls.some(([arg]) => arg.select.observed1)).toBe(false);
      expect(out.parameters).toEqual([]);
      expect(out.columns).toHaveLength(3);
    });
  });
  describe('removed parameters keep their history (parameter removed, or the whole test deleted)', () => {
    function setupRemoved() {
      const ctx = build();
      ctx.prisma.labReport.findFirst.mockResolvedValue(openedRow());
      ctx.prisma.labTest.findFirst.mockResolvedValue({
        testName: 'Lipid Profile',
        testDisplayName: null,
      });
      ctx.prisma.orderSampleTest.findMany.mockResolvedValue([]);
      ctx.prisma.labReport.findMany.mockResolvedValue([
        historyRow('r-old', 'ORD-1', '2026-01-10T00:00:00Z'),
        historyRow('r-open', 'ORD-3', '2026-03-10T00:00:00Z'),
      ]);
      ctx.prisma.labTestReferenceRange.findMany.mockResolvedValue([]);
      return ctx;
    }

    /** The live query returns the live rows; the removed-parameter query returns `removed`. */
    function mockParams(
      prisma: ReturnType<typeof build>['prisma'],
      live: unknown[],
      removed: unknown[],
    ) {
      prisma.labTestResultParam.findMany.mockImplementation(
        (args: { where: { deletedAt: unknown } }) =>
          Promise.resolve(args.where.deletedAt === null ? live : removed),
      );
    }

    it('lists a removed parameter that this patient still has results for, marked removed and in Master Data order', async () => {
      const { service, prisma } = setupRemoved();
      mockParams(
        prisma,
        [
          { ...param('a'), sortOrder: 1, createdAt: new Date('2026-01-01') },
          { ...param('c'), sortOrder: 3, createdAt: new Date('2026-01-01') },
        ],
        [removedParam('b', 2)],
      );
      prisma.labReportResultValue.findMany.mockImplementation(
        (args: { distinct?: unknown }) =>
          Promise.resolve(
            args.distinct
              ? [{ resultParamId: 'b' }]
              : [value('r-old', 'b', '95')],
          ),
      );
      const out = await service.getTemplate('r-open', TENANT, BRANCH);
      expect(out.parameters.map((p) => [p.resultParamId, p.isRemoved])).toEqual(
        [
          ['a', false],
          ['b', true],
          ['c', false],
        ],
      );
    });

    it('looks for removed parameters only among saved results of the same history, and only in this test copy', async () => {
      const { service, prisma } = setupRemoved();
      mockParams(prisma, [{ ...removedParam('a', 1) }], [removedParam('b', 2)]);
      prisma.labReportResultValue.findMany.mockImplementation(
        (args: { distinct?: unknown }) =>
          Promise.resolve(args.distinct ? [{ resultParamId: 'b' }] : []),
      );
      await service.getTemplate('r-open', TENANT, BRANCH);
      const candidate = removedLookupWhere(
        prisma.labReportResultValue.findMany,
      ) as Loose;
      expect(candidate).toMatchObject({
        tenantId: TENANT,
        deletedAt: null,
        resultParamId: { notIn: ['a'] },
        labReport: {
          tenantId: TENANT,
          branchId: BRANCH,
          deletedAt: null,
          OR: [
            { id: 'r-open' },
            {
              labTestId: TEST_ID,
              status: {
                in: [LabReportStatus.APPROVED, LabReportStatus.PUBLISHED],
              },
              orderItem: {
                deletedAt: null,
                order: {
                  patientId: 'p1',
                  deletedAt: null,
                  status: { not: 'CANCELLED' },
                },
              },
            },
          ],
        },
      });
      const removedCall = prisma.labTestResultParam.findMany.mock.calls[1] as [
        { where: Loose },
      ];
      expect(removedCall[0].where).toEqual({
        id: { in: ['b'] },
        labTestId: TEST_ID, // a parameter of another test can never come in
        tenantId: TENANT,
        deletedAt: { not: null },
      });
    });

    it('does not list a removed parameter this patient has no result for (and makes no second query)', async () => {
      const { service, prisma } = setupRemoved();
      mockParams(prisma, [removedParam('a', 1)], []);
      prisma.labReportResultValue.findMany.mockResolvedValue([]);
      const out = await service.getTemplate('r-open', TENANT, BRANCH);
      expect(out.parameters.map((p) => p.resultParamId)).toEqual(['a']);
      expect(out.parameters[0]?.isRemoved).toBe(false);
      expect(prisma.labTestResultParam.findMany).toHaveBeenCalledTimes(1);
    });

    it('ignores a saved result that belongs to a live parameter (it is not a removed one)', async () => {
      const { service, prisma } = setupRemoved();
      mockParams(prisma, [removedParam('a', 1)], []);
      prisma.labReportResultValue.findMany.mockResolvedValue([
        { resultParamId: 'a' },
      ]);
      await service.getTemplate('r-open', TENANT, BRANCH);
      expect(prisma.labTestResultParam.findMany).toHaveBeenCalledTimes(1);
    });

    it('keeps the name and every parameter of a DELETED test (the test lookup has no deleted filter)', async () => {
      const { service, prisma } = setupRemoved();
      prisma.labTest.findFirst.mockResolvedValue({
        testName: 'Lipid Profile',
        testDisplayName: 'Lipids',
      });
      mockParams(prisma, [], [removedParam('a', 1), removedParam('b', 2)]);
      prisma.labReportResultValue.findMany.mockResolvedValue([
        { resultParamId: 'a' },
        { resultParamId: 'b' },
      ]);
      const out = await service.getTemplate('r-open', TENANT, BRANCH);
      expect(out.testName).toBe('Lipids');
      expect(out.parameters.map((p) => [p.resultParamId, p.isRemoved])).toEqual(
        [
          ['a', true],
          ['b', true],
        ],
      );
      expect(firstWhere(prisma.labTest.findFirst)).toEqual({
        id: TEST_ID,
        tenantId: TENANT,
      });
    });

    it('returns the old results of a removed parameter in the results response', async () => {
      const { service, prisma } = setupRemoved();
      mockParams(prisma, [], [removedParam('b', 1)]);
      prisma.labReportResultValue.findMany.mockImplementation(
        (args: { distinct?: unknown }) =>
          Promise.resolve(
            args.distinct
              ? [{ resultParamId: 'b' }]
              : [value('r-old', 'b', '95'), value('r-open', 'b', '102')],
          ),
      );
      const out = await service.getResults('r-open', TENANT, BRANCH);
      const row = firstParam(out);
      expect(row.resultParamId).toBe('b');
      expect(Object.keys(row.cells).sort()).toEqual(['r-old', 'r-open']);
      expect(row.cells['r-old']?.observed1).toBe('95');
    });

    it('keeps the B2B panel limit on the removed-parameter lookup', async () => {
      mockPanelId.mockReturnValue('panel-9');
      const { service, prisma } = setupRemoved();
      prisma.labReport.findFirst.mockResolvedValue(
        openedRow({
          orderItem: {
            deletedAt: null,
            order: {
              patientId: 'p1',
              referralPanelId: 'panel-9',
              patient: {
                salutation: 'MR',
                firstName: 'Asha',
                middleName: null,
                lastName: 'Rao',
                umId: 'UH-1',
              },
            },
          },
        }),
      );
      mockParams(prisma, [removedParam('a', 1)], []);
      await service.getTemplate('r-open', TENANT, BRANCH);
      const where = JSON.stringify(
        removedLookupWhere(prisma.labReportResultValue.findMany),
      );
      expect(where).toContain('"referralPanelId":"panel-9"');
    });
  });
});
