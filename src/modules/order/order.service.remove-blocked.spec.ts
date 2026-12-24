import { LabReportStatus, SampleStatus } from '@prisma/client';
import { OrderService } from './order.service';

/**
 * Which order lines the edit form must lock. Same rule as the update guard and as the
 * Delete choice in Sync price: a line cannot be removed once the lab has started on it,
 * that is an accepted sample or any live report (even Saved / Validation Pending), and
 * never once a report is approved or published. Exposed on the get-one response.
 */
describe('OrderService - removeBlockedItemIds (edit form lock)', () => {
  const prisma = {
    labReport: { findMany: jest.fn() },
    orderSampleTest: { findMany: jest.fn() },
  };
  const deps = Array(14).fill(undefined) as unknown[];
  deps[0] = prisma;
  const service = new OrderService(
    ...(deps as ConstructorParameters<typeof OrderService>),
  );
  const blocked = (ids: string[]) =>
    (
      service as unknown as {
        removeBlockedItemIds: (t: string, ids: string[]) => Promise<string[]>;
      }
    ).removeBlockedItemIds('t1', ids);
  const report = (
    orderItemId: string,
    status: LabReportStatus,
    lastReleasedVersionId: string | null = null,
  ) => ({ orderItemId, status, lastReleasedVersionId });

  beforeEach(() => {
    prisma.labReport.findMany.mockReset().mockResolvedValue([]);
    prisma.orderSampleTest.findMany.mockReset().mockResolvedValue([]);
  });
  const sample = (orderItemId: string, status: SampleStatus) => ({
    orderItemId,
    sample: { status },
  });

  it('queries nothing for an order with no lines', async () => {
    expect(await blocked([])).toEqual([]);
    expect(prisma.labReport.findMany).not.toHaveBeenCalled();
  });

  it('locks every line that has a live report, whatever its state, and leaves lines with none', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.RESULT_DONE),
      report('i2', LabReportStatus.PENDING),
      report('i3', LabReportStatus.APPROVED),
      report('i4', LabReportStatus.PROVISIONAL),
      report('i5', LabReportStatus.PUBLISHED),
      report('i6', LabReportStatus.ERROR_REPORTED),
      report('i7', LabReportStatus.SAVED),
      report('i8', LabReportStatus.RESULT_REJECTED),
    ]);
    expect(
      await blocked(['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'i9']),
    ).toEqual(['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8']);
  });

  it('a line with no report and no sample yet stays removable', async () => {
    expect(await blocked(['i1'])).toEqual([]);
  });

  it.each([
    SampleStatus.ACCEPTED,
    SampleStatus.ACQUIRED,
    SampleStatus.HALT,
    SampleStatus.ERROR,
    SampleStatus.STORED,
    SampleStatus.SENT_INTERNAL,
    SampleStatus.FORWARD_EXTERNAL,
    SampleStatus.OUTSOURCED,
    SampleStatus.RETURNED,
    SampleStatus.DISCARDED,
  ])(
    'a line whose sample is %s is locked even with no report',
    async (status) => {
      prisma.orderSampleTest.findMany.mockResolvedValue([sample('i1', status)]);
      expect(await blocked(['i1'])).toEqual(['i1']);
    },
  );

  it.each([
    SampleStatus.NEW,
    SampleStatus.COLLECTED,
    SampleStatus.HOLD,
    SampleStatus.REPEAT,
    SampleStatus.CANCELLED,
  ])(
    'a line whose sample is only %s (not taken in) stays removable',
    async (status) => {
      prisma.orderSampleTest.findMany.mockResolvedValue([sample('i1', status)]);
      expect(await blocked(['i1'])).toEqual([]);
    },
  );

  it('a panel line is locked when ANY member sample is accepted', async () => {
    prisma.orderSampleTest.findMany.mockResolvedValue([
      sample('i1', SampleStatus.COLLECTED),
      sample('i1', SampleStatus.ACCEPTED),
      sample('i2', SampleStatus.COLLECTED),
    ]);
    expect(await blocked(['i1', 'i2'])).toEqual(['i1']);
  });

  it('reads samples of this tenant only, live samples only', async () => {
    await blocked(['i1']);
    const arg = (
      prisma.orderSampleTest.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0];
    expect(arg.where).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      orderItemId: { in: ['i1'] },
      sample: { deletedAt: null },
    });
  });

  it('a live provisional copy locks the line even when the working copy went back to Saved', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.SAVED, 'ver-1'),
    ]);
    expect(await blocked(['i1'])).toEqual(['i1']);
  });

  it('one released member of a panel line locks the whole line', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.PENDING),
      report('i1', LabReportStatus.PROVISIONAL),
    ]);
    expect(await blocked(['i1'])).toEqual(['i1']);
  });

  it('reads reports of this tenant only, not deleted', async () => {
    await blocked(['i1']);
    const arg = (
      prisma.labReport.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0];
    expect(arg.where).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      orderItemId: { in: ['i1'] },
    });
  });
  describe('every report state x every sample state, against an independently written rule', () => {
    // The rule, written out by hand (not by calling deleteEligibility): locked when ANY live report exists, or a
    // sample the lab has taken in. Anything else (no report, tube not taken in) can be removed.
    const TAKEN_IN = new Set<SampleStatus>([
      SampleStatus.ACCEPTED,
      SampleStatus.ACQUIRED,
      SampleStatus.HALT,
      SampleStatus.ERROR,
      SampleStatus.STORED,
      SampleStatus.SENT_INTERNAL,
      SampleStatus.FORWARD_EXTERNAL,
      SampleStatus.OUTSOURCED,
      SampleStatus.RETURNED,
      SampleStatus.DISCARDED,
    ]);
    const reports: Array<LabReportStatus | null> = [
      null,
      ...Object.values(LabReportStatus),
    ];
    const samples: Array<SampleStatus | null> = [
      null,
      ...Object.values(SampleStatus),
    ];

    it('covers every enum value (a new status cannot slip in unnoticed)', () => {
      expect(reports.length).toBe(Object.values(LabReportStatus).length + 1);
      expect(samples.length).toBe(Object.values(SampleStatus).length + 1);
    });

    it('the lock list matches the hand-written rule for all combinations', async () => {
      const mismatches: string[] = [];
      for (const r of reports) {
        for (const sm of samples) {
          prisma.labReport.findMany.mockResolvedValue(
            r ? [report('i1', r)] : [],
          );
          prisma.orderSampleTest.findMany.mockResolvedValue(
            sm ? [sample('i1', sm)] : [],
          );
          const got = (await blocked(['i1'])).length === 1;
          const want = r !== null || (sm !== null && TAKEN_IN.has(sm));
          if (got !== want)
            mismatches.push(
              `${r ?? 'no-report'} + ${sm ?? 'no-sample'}: got ${got}, want ${want}`,
            );
        }
      }
      expect(mismatches).toEqual([]);
    });
  });

  it('facts of one line never leak into another (reports and samples of i1 do not lock i2)', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.SAVED),
    ]);
    prisma.orderSampleTest.findMany.mockResolvedValue([
      sample('i3', SampleStatus.ACCEPTED),
    ]);
    expect(await blocked(['i1', 'i2', 'i3'])).toEqual(['i1', 'i3']);
  });

  it('a provisional copy still out locks the line even when the sample is not taken in', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.SAVED, 'ver-9'),
    ]);
    prisma.orderSampleTest.findMany.mockResolvedValue([
      sample('i1', SampleStatus.COLLECTED),
    ]);
    expect(await blocked(['i1'])).toEqual(['i1']);
  });

  it('keeps the order of the ids it was given (the screen matches by id, but a stable order avoids flicker)', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i3', LabReportStatus.SAVED),
      report('i1', LabReportStatus.SAVED),
    ]);
    expect(await blocked(['i1', 'i2', 'i3'])).toEqual(['i1', 'i3']);
  });

  it('1000 lines are looked up with one query per table, not one per line', async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `i${i}`);
    await blocked(ids);
    expect(prisma.labReport.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.orderSampleTest.findMany).toHaveBeenCalledTimes(1);
  });
});
