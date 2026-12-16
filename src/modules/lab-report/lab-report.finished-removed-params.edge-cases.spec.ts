import { LabReportStatus } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import type { LabReportResultParam } from './entities/lab-report.entity';
import { isReportPrintable } from './utils/print-visibility.util';

/**
 * Edge cases of "a finished report keeps showing a removed parameter's saved result".
 * Each case tries to make the detail response show a wrong set of rows.
 */

const TENANT = 't1';
const TEST_ID = 'lt1';

const live = (id: string, sortOrder = 1): LabReportResultParam =>
  ({
    id,
    parameterName: `Live ${id}`,
    sortOrder,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  }) as LabReportResultParam;

const removedRow = (id: string, sortOrder = 1) => ({
  id,
  parameterName: `Removed ${id}`,
  sortOrder,
  createdAt: new Date('2026-01-01T00:00:00Z'),
});

function build(removedRows: unknown[] = []) {
  const prisma = {
    labReport: { findFirst: jest.fn() },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue(removedRows) },
    labReportOverallResult: { findMany: jest.fn().mockResolvedValue([]) },
    labReportParameterNote: { findMany: jest.fn().mockResolvedValue([]) },
    // W3: a finished report reads its frozen content (none here = an old report that follows Master Data)
    labReportFrozenContent: { findFirst: jest.fn().mockResolvedValue(null) },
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
  resultValues: [{ resultParamId: 'gone' }],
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

describe('finished report: removed parameters, adversarial cases', () => {
  it.each(Object.values(LabReportStatus))(
    'status %s: a removed parameter with a saved result is listed (W1: finished AND unfinished reports), marked isRemoved',
    async (status) => {
      const { svc, prisma, getResultParams } = build([removedRow('gone')]);
      prisma.labReport.findFirst.mockResolvedValue(reportRow({ status }));
      getResultParams.mockResolvedValue([live('a')]);
      const out = await detail(svc);
      const gone = out.resultParams.find((p) => p.id === 'gone');
      expect(gone?.isRemoved).toBe(true);
      // The live parameter is never marked.
      expect(
        out.resultParams.find((p) => p.id === 'a')?.isRemoved,
      ).toBeUndefined();
    },
  );

  it('the printable statuses are exactly Result Done, Provisional, Approved and Published (a change must be a conscious one)', () => {
    expect(
      Object.values(LabReportStatus)
        .filter((s) => isReportPrintable(s))
        .sort(),
    ).toEqual(['APPROVED', 'PROVISIONAL', 'PUBLISHED', 'RESULT_DONE']);
  });

  it('two saved results of the same parameter id ask the database for that id once', async () => {
    const { svc, prisma, getResultParams } = build([removedRow('gone')]);
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({
        resultValues: [{ resultParamId: 'gone' }, { resultParamId: 'gone' }],
      }),
    );
    getResultParams.mockResolvedValue([]);
    await detail(svc);
    const where = (
      prisma.labTestResultParam.findMany.mock.calls[0] as [
        { where: { id: { in: string[] } } },
      ]
    )[0].where;
    expect(where.id.in).toEqual(['gone']);
  });

  it('no saved results at all: no extra query and the live list comes back untouched', async () => {
    const { svc, prisma, getResultParams } = build([removedRow('gone')]);
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ resultValues: [] }),
    );
    const liveList = [live('a')];
    getResultParams.mockResolvedValue(liveList);
    const out = await detail(svc);
    expect(prisma.labTestResultParam.findMany).not.toHaveBeenCalled();
    expect(out.resultParams).toBe(liveList);
  });

  it('a live parameter is never marked removed and keeps its own object (no mutation)', async () => {
    const { svc, prisma, getResultParams } = build([removedRow('gone')]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    const a = live('a');
    getResultParams.mockResolvedValue([a]);
    const out = await detail(svc);
    expect(out.resultParams.find((p) => p.id === 'a')).toBe(a);
    expect(a.isRemoved).toBeUndefined();
    expect(out.resultParams.find((p) => p.id === 'gone')?.isRemoved).toBe(true);
  });

  it('a race where the same parameter comes back both live and removed is listed once, as live', async () => {
    // the live list was read first; the parameter was restored (live) before the removed lookup
    const { svc, prisma, getResultParams } = build([removedRow('a')]);
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ resultValues: [{ resultParamId: 'gone' }] }),
    );
    getResultParams.mockResolvedValue([live('a')]);
    // the lookup (asked for 'gone') mistakenly also returns 'a'
    prisma.labTestResultParam.findMany.mockResolvedValue([
      removedRow('a'),
      removedRow('gone'),
    ]);
    const out = await detail(svc);
    expect(out.resultParams.filter((p) => p.id === 'a')).toHaveLength(1);
    expect(
      out.resultParams.find((p) => p.id === 'a')?.isRemoved,
    ).toBeUndefined();
  });

  it('removed rows sort into Master Data order between live rows, ties go live first', async () => {
    const { svc, prisma, getResultParams } = build([
      removedRow('r1', 1),
      removedRow('r2', 3),
    ]);
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({
        resultValues: [{ resultParamId: 'r1' }, { resultParamId: 'r2' }],
      }),
    );
    getResultParams.mockResolvedValue([
      live('a', 1),
      live('b', 2),
      live('c', 3),
    ]);
    const out = await detail(svc);
    expect(out.resultParams.map((p) => p.id)).toEqual([
      'a',
      'r1',
      'b',
      'c',
      'r2',
    ]);
  });

  it('only parameters with a saved result are added: a removed parameter nobody entered stays out', async () => {
    // the database (mocked) is only ever asked for the ids that have a saved result
    const { svc, prisma, getResultParams } = build([removedRow('gone')]);
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    getResultParams.mockResolvedValue([live('a')]);
    await detail(svc);
    const where = (
      prisma.labTestResultParam.findMany.mock.calls[0] as [
        { where: { id: { in: string[] } } },
      ]
    )[0].where;
    expect(where.id.in).toEqual(['gone']);
  });

  it('a failing extra lookup is not hidden: the error reaches the caller instead of a silently shorter list', async () => {
    const { svc, prisma, getResultParams } = build();
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    getResultParams.mockResolvedValue([live('a')]);
    prisma.labTestResultParam.findMany.mockRejectedValue(new Error('db down'));
    await expect(detail(svc)).rejects.toThrow('db down');
  });

  it('a very large number of saved results still asks one question', async () => {
    const { svc, prisma, getResultParams } = build();
    const many = Array.from({ length: 2000 }, (_, i) => ({
      resultParamId: `p${i}`,
    }));
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ resultValues: many }),
    );
    getResultParams.mockResolvedValue(
      Array.from({ length: 1990 }, (_, i) => live(`p${i}`)),
    );
    await detail(svc);
    expect(prisma.labTestResultParam.findMany).toHaveBeenCalledTimes(1);
    const where = (
      prisma.labTestResultParam.findMany.mock.calls[0] as [
        { where: { id: { in: string[] } } },
      ]
    )[0].where;
    expect(where.id.in).toHaveLength(10);
  });
});
