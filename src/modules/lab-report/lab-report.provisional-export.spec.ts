import { LabReportService } from './lab-report.service';

/**
 * Export All (CR-04 doc section 11): each worklist row carries the time of the report's latest
 * Provisional release. `attachProvisionalInfo` is private, so it is called through a cast.
 */
describe('LabReportService.attachProvisionalInfo - last provisional release time', () => {
  const T1 = new Date('2026-12-05T10:00:00Z');
  const T2 = new Date('2026-12-06T11:30:00Z');

  const report = (
    id: string,
    provisionalCount: number,
    live: string | null,
  ) => ({
    id,
    memberBranchLabTestId: null,
    lastReleasedVersionId: live,
    provisionalCount,
    performingEntry: { allowProvisionalReport: true, sourceLabTestId: null },
    orderItem: { branchLabPanelId: null, branchLabTest: null },
  });

  function build(
    reports: Array<ReturnType<typeof report>>,
    groups: Array<{ labReportId: string; _max: { releasedAt: Date | null } }>,
  ) {
    const groupBy = jest.fn().mockResolvedValue(groups);
    const prisma = {
      labReport: { findMany: jest.fn().mockResolvedValue(reports) },
      branchLabTest: { findMany: jest.fn().mockResolvedValue([]) },
      labReportVersion: { groupBy },
    };
    const service = Object.create(
      LabReportService.prototype,
    ) as LabReportService;
    (service as unknown as { prisma: unknown }).prisma = prisma;
    (
      service as unknown as { masterProvisionalFlags: jest.Mock }
    ).masterProvisionalFlags = jest.fn().mockResolvedValue(new Map());
    const run = (rows: Array<{ id: string }>) =>
      (
        service as unknown as {
          attachProvisionalInfo: (
            t: string,
            r: unknown[],
          ) => Promise<Array<Record<string, unknown>>>;
        }
      ).attachProvisionalInfo('t1', rows);
    return { run, groupBy };
  }

  it('gives each row its own latest release time, and null when nothing was ever released', async () => {
    const { run, groupBy } = build(
      [report('r1', 1, 'v1'), report('r2', 2, null), report('r3', 0, null)],
      [
        { labReportId: 'r1', _max: { releasedAt: T1 } },
        { labReportId: 'r2', _max: { releasedAt: T2 } },
      ],
    );
    const out = await run([{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }]);
    expect(out.map((r) => r.lastProvisionalReleasedAt)).toEqual([T1, T2, null]);
    // only reports that ever released are looked up, and soft-deleted versions are ignored
    const where = (
      groupBy.mock.calls[0] as [{ where: Record<string, unknown> }]
    )[0].where;
    expect(where.labReportId).toEqual({ in: ['r1', 'r2'] });
    expect(where.deletedAt).toBeNull();
    expect(where.tenantId).toBe('t1');
  });

  it('a withdrawn release (live pointer cleared) still shows its release time', async () => {
    const { run } = build(
      [report('r2', 2, null)],
      [{ labReportId: 'r2', _max: { releasedAt: T2 } }],
    );
    const [row] = await run([{ id: 'r2' }]);
    expect(row!.hasLiveProvisional).toBe(false);
    expect(row!.provisionalCount).toBe(2);
    expect(row!.lastProvisionalReleasedAt).toEqual(T2);
  });

  it('makes no version lookup when no report ever released one', async () => {
    const { run, groupBy } = build([report('r3', 0, null)], []);
    const [row] = await run([{ id: 'r3' }]);
    expect(groupBy).not.toHaveBeenCalled();
    expect(row!.lastProvisionalReleasedAt).toBeNull();
  });
});
