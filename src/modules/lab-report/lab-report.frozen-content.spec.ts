import { LabReportFreezeSource, LabReportStatus } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import { PRINTABLE_REPORT_STATUSES } from './utils/print-visibility.util';

/**
 * W3 + W4: a FINISHED report shows (and prints) the test name and the five interpretation texts it was validated
 * with. These tests drive the REAL `loadReportDetail` and the REAL `getContentSections`, with the Master Data test
 * changed since validation, and check what the detail API returns:
 *  - frozen texts, never the master; a text empty at validation stays empty;
 *  - the technician's own text still wins; technician Notes stay live;
 *  - a report finished before W3 (no record) follows the master and says so (`contentFrozen: false`);
 *  - only a printable report reads the record.
 */
const TENANT = 't1';
const FROZEN_AT = new Date('2026-12-15T06:30:00.000Z');

const MASTER = {
  usefulFor: 'TODAY master useful',
  interpretationOfResults: 'TODAY master interpretation',
  limitations: 'TODAY master limitations',
  remarks: 'TODAY master remarks',
  references: 'TODAY master references',
};

const record = (over: Record<string, unknown> = {}) => ({
  testName: 'Glucose Fasting (as validated)',
  usefulFor: 'FROZEN useful',
  interpretationOfResults: 'FROZEN interpretation',
  limitations: null,
  remarks: 'FROZEN remarks',
  references: 'FROZEN references',
  src: LabReportFreezeSource.VALIDATE,
  frozenAt: FROZEN_AT,
  ...over,
});

function build(opts: { frozen?: unknown; parameterNotes?: unknown[] } = {}) {
  const prisma = {
    labReport: { findFirst: jest.fn() },
    labTest: { findFirst: jest.fn().mockResolvedValue(MASTER) },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue([]) },
    labReportOverallResult: { findMany: jest.fn().mockResolvedValue([]) },
    labReportParameterNote: {
      findMany: jest.fn().mockResolvedValue(opts.parameterNotes ?? []),
    },
    labReportFrozenContent: {
      findFirst: jest.fn().mockResolvedValue(opts.frozen ?? null),
    },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  Object.assign(svc, {
    prisma,
    getResultParams: jest.fn().mockResolvedValue([]),
  });
  return { svc, prisma };
}

const reportRow = (over: Record<string, unknown> = {}) => ({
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

interface Detail {
  contentSections: Record<string, string | null>;
  contentFrozen: boolean;
  contentFrozenAt: string | null;
  frozenTestName: string | null;
  parameterNotes: Array<{ resultParamId: string; content: string }>;
}
const detail = (svc: LabReportService) =>
  (
    svc as unknown as {
      loadReportDetail: (
        id: string,
        tenantId: string,
        branchId: string | null,
      ) => Promise<Detail>;
    }
  ).loadReportDetail('r1', TENANT, 'b1');

describe('a finished report with frozen content (validated after W3)', () => {
  it('shows the frozen texts and test name, not the edited Master Data, and says it is frozen', async () => {
    const { svc, prisma } = build({ frozen: record() });
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    const out = await detail(svc);
    expect(out.contentSections).toEqual({
      usefulFor: 'FROZEN useful',
      interpretation: 'FROZEN interpretation',
      limitations: null,
      remarks: 'FROZEN remarks',
      references: 'FROZEN references',
    });
    expect(out.contentFrozen).toBe(true);
    expect(out.contentFrozenAt).toBe('2026-12-15T06:30:00.000Z');
    expect(out.frozenTestName).toBe('Glucose Fasting (as validated)');
  });

  it('never reads the master test at all (so a master edit or delete cannot reach it)', async () => {
    const { svc, prisma } = build({ frozen: record() });
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    await detail(svc);
    expect(prisma.labTest.findFirst).not.toHaveBeenCalled();
  });

  it('a text that was empty at validation stays empty even though the master now has text', async () => {
    const { svc, prisma } = build({ frozen: record() });
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    const out = await detail(svc);
    expect(MASTER.limitations).toBeTruthy(); // the master DOES have one today
    expect(out.contentSections.limitations).toBeNull();
  });

  it("the technician's own text still wins over the frozen text, field by field", async () => {
    const { svc, prisma } = build({ frozen: record() });
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ usefulFor: 'my own useful', references: 'my own refs' }),
    );
    const out = await detail(svc);
    expect(out.contentSections).toMatchObject({
      usefulFor: 'my own useful',
      references: 'my own refs',
      interpretation: 'FROZEN interpretation',
    });
  });

  it('a frozen test name that was empty reads as an empty name, not as "not frozen"', async () => {
    const { svc, prisma } = build({ frozen: record({ testName: null }) });
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    const out = await detail(svc);
    expect(out.contentFrozen).toBe(true);
    expect(out.frozenTestName).toBe('');
  });

  it('technician Notes stay LIVE: the notes the technician wrote after validation are returned as they are, never frozen', async () => {
    const notes = [{ resultParamId: 'p1', content: '<p>written today</p>' }];
    const { svc, prisma } = build({ frozen: record(), parameterNotes: notes });
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    const out = await detail(svc);
    expect(out.parameterNotes).toEqual(notes);
    expect(prisma.labReportParameterNote.findMany).toHaveBeenCalledTimes(1);
  });

  it('asks only for the live record of this report in this tenant', async () => {
    const { svc, prisma } = build({ frozen: record() });
    prisma.labReport.findFirst.mockResolvedValue(reportRow());
    await detail(svc);
    expect(prisma.labReportFrozenContent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { labReportId: 'r1', tenantId: TENANT, deletedAt: null },
      }),
    );
  });
});

describe('a report finished before W3 (no frozen record, never back-filled)', () => {
  it.each([...PRINTABLE_REPORT_STATUSES])(
    '%s: shows the CURRENT master texts and says the content is not frozen',
    async (status) => {
      const { svc, prisma } = build({ frozen: null });
      prisma.labReport.findFirst.mockResolvedValue(reportRow({ status }));
      const out = await detail(svc);
      expect(out.contentFrozen).toBe(false);
      expect(out.contentFrozenAt).toBeNull();
      expect(out.frozenTestName).toBeNull();
      expect(out.contentSections).toEqual({
        usefulFor: MASTER.usefulFor,
        interpretation: MASTER.interpretationOfResults,
        limitations: MASTER.limitations,
        remarks: MASTER.remarks,
        references: MASTER.references,
      });
    },
  );

  it("the technician's own text still wins over the master for such a report", async () => {
    const { svc, prisma } = build({ frozen: null });
    prisma.labReport.findFirst.mockResolvedValue(
      reportRow({ remarks: 'mine' }),
    );
    expect((await detail(svc)).contentSections.remarks).toBe('mine');
  });
});

describe('only a printable report reads the frozen record', () => {
  const unfinished = Object.values(LabReportStatus).filter(
    (s) => !PRINTABLE_REPORT_STATUSES.has(s),
  );
  it.each(unfinished)(
    '%s: the record is not even looked up, the screen follows the live master, contentFrozen is false',
    async (status) => {
      // A record left behind (a clear that was missed) must never be shown on an unfinished report.
      const { svc, prisma } = build({ frozen: record() });
      prisma.labReport.findFirst.mockResolvedValue(reportRow({ status }));
      const out = await detail(svc);
      expect(prisma.labReportFrozenContent.findFirst).not.toHaveBeenCalled();
      expect(out.contentFrozen).toBe(false);
      expect(out.frozenTestName).toBeNull();
      expect(out.contentSections.usefulFor).toBe(MASTER.usefulFor);
    },
  );

  it('the printable statuses are exactly Result Done, Provisional, Approved and Published', () => {
    expect([...PRINTABLE_REPORT_STATUSES].sort()).toEqual(
      [
        LabReportStatus.APPROVED,
        LabReportStatus.PROVISIONAL,
        LabReportStatus.PUBLISHED,
        LabReportStatus.RESULT_DONE,
      ].sort(),
    );
  });
});
