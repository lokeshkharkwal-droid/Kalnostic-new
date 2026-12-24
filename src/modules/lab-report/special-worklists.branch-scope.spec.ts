import { reportDateWhere } from './utils/worklist-report-filters.util';
import { LabReportStatus } from '@prisma/client';
import type { WorklistBranchScope } from './access/worklist-branch-scope';
import { CriticalAlertService } from './critical-alert.service';
import { DeltaCheckService } from './delta-check.service';
import { OutOfRangeService } from './out-of-range.service';
import { ReRunService } from './re-run.service';
import { ScheduledTestService } from './scheduled-test.service';

type Where = Record<string, unknown>;

/**
 * Every special worklist (one per Technician tab) must apply the SAME per-branch
 * rule as the main worklist: a branch contributes only the report statuses ITS
 * permissions grant, and an unauthorised branch contributes nothing.
 */
const CASES: Array<{
  name: string;
  Service: { prototype: object };
  model: string;
}> = [
  {
    name: 'Critical Alerts',
    Service: CriticalAlertService,
    model: 'criticalAlert',
  },
  { name: 'Re-run', Service: ReRunService, model: 'reRunRequest' },
  { name: 'Out of Range', Service: OutOfRangeService, model: 'outOfRangeFlag' },
  { name: 'Delta Check', Service: DeltaCheckService, model: 'deltaCheck' },
  {
    name: 'Scheduled Tests',
    Service: ScheduledTestService,
    model: 'scheduledTest',
  },
];

async function listWhere(
  c: (typeof CASES)[number],
  scope: WorklistBranchScope,
  dates?: { dateFrom?: string; dateTo?: string },
): Promise<Where> {
  const findMany = jest.fn().mockResolvedValue([]);
  const svc = Object.create(c.Service.prototype) as {
    findAll: (
      tenantId: string,
      scope: WorklistBranchScope,
      dates?: { dateFrom?: string; dateTo?: string },
    ) => Promise<unknown>;
  };
  Object.assign(svc, {
    prisma: new Proxy(
      { [c.model]: { findMany } },
      {
        get: (t, k: string) =>
          k in t
            ? (t as Record<string, unknown>)[k]
            : { findMany: jest.fn().mockResolvedValue([]) },
      },
    ),
  });
  await svc.findAll('t1', scope, dates);
  return (findMany.mock.calls[0] as [{ where: Where }])[0].where;
}

describe.each(CASES)('$name worklist — branch scope', (c) => {
  it('own branch only: every row of that branch, nothing else', async () => {
    const w = await listWhere(c, {
      rules: [{ branchId: 'A', statuses: 'ALL' }],
    });
    expect(w).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      OR: [{ labReport: { is: { branchId: 'A' } } }],
    });
  });

  it('All Branches: each branch keeps its own visible statuses (permissions not merged)', async () => {
    const w = await listWhere(c, {
      rules: [
        { branchId: 'A', statuses: 'ALL' },
        { branchId: 'B', statuses: new Set([LabReportStatus.PENDING]) },
        { branchId: 'C', statuses: new Set([LabReportStatus.APPROVED]) },
      ],
    });
    expect(w.OR).toEqual([
      { labReport: { is: { branchId: 'A' } } },
      {
        labReport: {
          is: { branchId: 'B', status: { in: [LabReportStatus.PENDING] } },
        },
      },
      {
        labReport: {
          is: { branchId: 'C', status: { in: [LabReportStatus.APPROVED] } },
        },
      },
    ]);
  });

  it('a branch that grants no statuses is excluded', async () => {
    const w = await listWhere(c, {
      rules: [
        { branchId: 'A', statuses: 'ALL' },
        { branchId: 'D', statuses: new Set() },
      ],
    });
    expect(w.OR).toEqual([{ labReport: { is: { branchId: 'A' } } }]);
  });

  it('an empty scope matches nothing', async () => {
    const w = await listWhere(c, { rules: [] });
    expect(w.OR).toEqual([]);
  });
});

/**
 * The Reporting screen's date filter applies to every special worklist too, on
 * the ORDER date (the same column as the main worklist), alongside the branch
 * scope — never replacing it.
 */
describe.each(CASES)('$name worklist — order-date filter', (c) => {
  const own: WorklistBranchScope = {
    rules: [{ branchId: 'A', statuses: 'ALL' }],
  };

  it('no dates: no date condition (unchanged behaviour)', async () => {
    const w = await listWhere(c, own);
    expect(w).not.toHaveProperty('labReport');
    const w2 = await listWhere(c, own, {});
    expect(w2).not.toHaveProperty('labReport');
  });

  it('a range limits rows by the SAME rule as the main worklist (collection day, else order date), on the lab clock', async () => {
    const w = await listWhere(
      c,
      { ...own, timeZone: 'Asia/Kolkata' },
      { dateFrom: '2026-11-04', dateTo: '2026-11-10' },
    );
    expect(w).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      OR: [{ labReport: { is: { branchId: 'A' } } }],
    });
    expect(w).toHaveProperty(
      'labReport.is',
      reportDateWhere('2026-11-04', '2026-11-10', 'Asia/Kolkata'),
    );
  });

  it('without a time zone the days are UTC days (the older behaviour)', async () => {
    const w = await listWhere(c, own, {
      dateFrom: '2026-11-04',
      dateTo: '2026-11-10',
    });
    expect(w).toHaveProperty(
      'labReport.is',
      reportDateWhere('2026-11-04', '2026-11-10'),
    );
  });
});
