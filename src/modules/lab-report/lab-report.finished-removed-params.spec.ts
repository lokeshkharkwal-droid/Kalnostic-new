import { LabReportStatus } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import type { LabReportResultParam } from './entities/lab-report.entity';

/**
 * A FINISHED report is shown from what was saved and frozen when it was validated (the printout already
 * is). A parameter removed from the test since then, or the whole test deleted, must still show its saved
 * result on screen: `GET /lab-reports/:id` adds those soft-deleted parameters of the report's OWN test,
 * marked `isRemoved`. Reports still being worked on keep the live list.
 */

const TENANT = 't1';
const TEST_ID = 'lt1';

const live = (id: string, sortOrder: number): LabReportResultParam =>
  ({
    id,
    parameterName: `Live ${id}`,
    sortOrder,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  }) as LabReportResultParam;

const removedRow = (id: string, sortOrder: number) => ({
  id,
  parameterName: `Removed ${id}`,
  sortOrder,
  createdAt: new Date('2026-01-01T00:00:00Z'),
});

function build(removedRows: unknown[] = []) {
  const prisma = {
    labReport: { findFirst: jest.fn() },
    labTestResultParam: {
      findMany: jest.fn().mockResolvedValue(removedRows),
    },
    labReportOverallResult: { findMany: jest.fn().mockResolvedValue([]) },
    labReportParameterNote: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  const getResultParams = jest.fn();
  Object.assign(svc, {
    prisma,
    getContentSections: jest.fn().mockResolvedValue({}),
    getResultParams,
  });
  return { svc, prisma, getResultParams };
}

const reportRow = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  tenantId: TENANT,
  status: LabReportStatus.APPROVED,
  labTestId: TEST_ID,
  usefulFor: null,
  interpretationOfResults: null,
  limitations: null,
  remarks: null,
  references: null,
  orderItem: { branchLabPanelId: null },
  resultValues: [{ resultParamId: 'a' }, { resultParamId: 'gone' }],
  ...over,
});

const detail = (svc: LabReportService) =>
  (
    svc as unknown as {
      loadReportDetail: (
        id: string,
        tenantId: string,
        branchId: string | null,
      ) => Promise<{ resultParams: LabReportResultParam[] }>;
    }
  ).loadReportDetail('r1', TENANT, 'b1');

describe('LabReportService.loadReportDetail - a finished report keeps its removed parameters', () => {
  it('adds a removed parameter that has a saved result on this report, marked isRemoved, in Master Data order', async () => {
    const { svc, prisma, getResultParams } = build([removedRow('gone', 2)]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    getResultParams.mockResolvedValue([live('a', 1), live('c', 3)]);
    const out = await detail(svc);
    expect(out.resultParams.map((p) => [p.id, p.isRemoved])).toEqual([
      ['a', undefined],
      ['gone', true],
      ['c', undefined],
    ]);
  });

  it("looks only among this report's own saved results, in this report's own test, and only soft-deleted rows", async () => {
    const { svc, prisma, getResultParams } = build([removedRow('gone', 2)]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    getResultParams.mockResolvedValue([live('a', 1)]);
    await detail(svc);
    expect(prisma.labTestResultParam.findMany).toHaveBeenCalledTimes(1);
    const where = (
      prisma.labTestResultParam.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where).toEqual({
      id: { in: ['gone'] }, // not 'a': it has a live parameter
      labTestId: TEST_ID, // a parameter of another test can never come in
      tenantId: TENANT,
      deletedAt: { not: null },
    });
  });

  it('makes no extra query when every saved result still has its live parameter', async () => {
    const { svc, prisma, getResultParams } = build();
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ resultValues: [{ resultParamId: 'a' }] }),
    );
    getResultParams.mockResolvedValue([live('a', 1)]);
    const out = await detail(svc);
    expect(prisma.labTestResultParam.findMany).not.toHaveBeenCalled();
    expect(out.resultParams.map((p) => p.id)).toEqual(['a']);
  });

  it.each([
    LabReportStatus.PENDING,
    LabReportStatus.PARTIAL_PENDING,
    LabReportStatus.VALIDATION_PENDING,
  ])(
    'does not add removed parameters to a report still being worked on (%s)',
    async (status) => {
      const { svc, prisma, getResultParams } = build([removedRow('gone', 2)]);
      prisma.labReport.findFirst.mockResolvedValue(reportRow({ status }));
      getResultParams.mockResolvedValue([live('a', 1)]);
      const out = await detail(svc);
      expect(prisma.labTestResultParam.findMany).not.toHaveBeenCalled();
      expect(out.resultParams.map((p) => p.id)).toEqual(['a']);
    },
  );

  it.each([
    LabReportStatus.RESULT_DONE,
    LabReportStatus.APPROVED,
    LabReportStatus.PUBLISHED,
  ])('adds them for a finished report (%s)', async (status) => {
    const { svc, prisma, getResultParams } = build([removedRow('gone', 2)]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow({ status }));
    getResultParams.mockResolvedValue([live('a', 1)]);
    const out = await detail(svc);
    expect(out.resultParams.map((p) => p.id)).toEqual(['a', 'gone']);
  });

  it('shows every parameter of a deleted test (no live parameters left)', async () => {
    const { svc, prisma, getResultParams } = build([
      removedRow('a', 1),
      removedRow('gone', 2),
    ]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    getResultParams.mockResolvedValue([]);
    const out = await detail(svc);
    expect(out.resultParams.map((p) => [p.id, p.isRemoved])).toEqual([
      ['a', true],
      ['gone', true],
    ]);
  });

  it('leaves a report without a catalogue test (panel / direct entry) unchanged', async () => {
    const { svc, prisma, getResultParams } = build([removedRow('gone', 2)]);
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ labTestId: null }),
    );
    getResultParams.mockResolvedValue([live('a', 1)]);
    const out = await detail(svc);
    expect(prisma.labTestResultParam.findMany).not.toHaveBeenCalled();
    expect(out.resultParams.map((p) => p.id)).toEqual(['a']);
  });

  it('returns the live list when the saved result has no removed row to match (nothing invented)', async () => {
    const { svc, prisma, getResultParams } = build([]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    getResultParams.mockResolvedValue([live('a', 1)]);
    const out = await detail(svc);
    expect(out.resultParams.map((p) => p.id)).toEqual(['a']);
  });
});
