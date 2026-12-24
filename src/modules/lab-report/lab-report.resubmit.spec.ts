import { LabReportStatus, Prisma } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import {
  LAB_REPORT_ALLOWED_FROM,
  LAB_REPORT_RESULT_EDIT_STATUSES,
} from './entities/lab-report.entity';
import { InvalidLabReportTransitionException } from './exceptions/lab-report.exceptions';

/**
 * Resubmit (Technician › Reporting, the Error Reported and Result Rejected tabs) reopens the report for
 * correction: it lands in Saved, where its values can be changed again, and the normal Submit then sends
 * it to Validation Pending. It used to jump straight to Validation Pending, which put the same wrong
 * result back in front of the validator with no way to correct it.
 */
jest.setTimeout(30_000);

const T = 't1';

function build(opts: {
  status: LabReportStatus;
  /** The status found once the row lock is held (defaults to `status`). */
  lockedStatus?: LabReportStatus;
}) {
  const order: string[] = [];
  const tx = {
    labReport: {
      findUnique: jest.fn(() =>
        Promise.resolve({ status: opts.lockedStatus ?? opts.status }),
      ),
      update: jest.fn((a: unknown) => {
        order.push('status');
        return Promise.resolve(a);
      }),
    },
    labReportResultValue: {
      updateMany: jest.fn(() => {
        order.push('unfreeze');
        return Promise.resolve({ count: 0 });
      }),
    },
    // The frozen wording (test name + interpretation texts) is dropped with the frozen print, by the same helper.
    labReportFrozenContent: {
      updateMany: jest.fn(() => {
        order.push('unfreeze-content');
        return Promise.resolve({ count: 0 });
      }),
    },
  };
  const recordHistory = jest.fn().mockResolvedValue(undefined);
  const lockReportForWrite = jest.fn(() => {
    order.push('lock');
    return Promise.resolve();
  });
  const withTenant = jest.fn((_t: string, fn: (t: typeof tx) => unknown) =>
    fn(tx),
  );
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  Object.assign(svc, {
    requireBranch: (b: string) => b,
    requireReport: jest
      .fn()
      .mockResolvedValue({ id: 'r1', status: opts.status }),
    lockReportForWrite,
    recordHistory,
    prisma: { withTenant },
  });
  return { svc, tx, order, recordHistory, withTenant };
}

describe('resubmit() sends the report back to Saved for correction', () => {
  it.each([LabReportStatus.ERROR_REPORTED, LabReportStatus.RESULT_REJECTED])(
    'from %s the status becomes SAVED, recorded in the history as a resubmit',
    async (from) => {
      const { svc, tx, recordHistory } = build({ status: from });
      await svc.resubmit('r1', T, 'b1', 'actor');
      expect(tx.labReport.update).toHaveBeenCalledTimes(1);
      expect(tx.labReport.update).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { status: LabReportStatus.SAVED },
      });
      expect(recordHistory).toHaveBeenCalledWith(
        tx,
        T,
        'r1',
        from,
        LabReportStatus.SAVED,
        'resubmit',
        'actor',
      );
    },
  );

  it('does not stamp submittedAt / submittedBy (the later Submit does) and never sets Validation Pending', async () => {
    const { svc, tx } = build({ status: LabReportStatus.ERROR_REPORTED });
    await svc.resubmit('r1', T, 'b1', 'actor');
    const arg = tx.labReport.update.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(arg.data).not.toHaveProperty('submittedAt');
    expect(arg.data).not.toHaveProperty('submittedBy');
    expect(arg.data.status).not.toBe(LabReportStatus.VALIDATION_PENDING);
  });

  it('locks the row first, then drops any frozen print, then sets the status', async () => {
    const { svc, tx, order } = build({
      status: LabReportStatus.RESULT_REJECTED,
    });
    await svc.resubmit('r1', T, 'b1', 'actor');
    expect(order).toEqual(['lock', 'unfreeze', 'unfreeze-content', 'status']);
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith({
      where: {
        labReportId: { in: ['r1'] },
        tenantId: T,
        printSnapshot: { not: Prisma.DbNull },
      },
      data: { printSnapshot: Prisma.DbNull },
    });
  });

  it("also drops the frozen wording (soft-deleted), so the next Validate freezes that day's content afresh", async () => {
    const { svc, tx } = build({ status: LabReportStatus.ERROR_REPORTED });
    await svc.resubmit('r1', T, 'b1', 'actor');
    expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledWith({
      where: { labReportId: { in: ['r1'] }, tenantId: T, deletedAt: null },
      data: { deletedAt: expect.any(Date) as Date },
    });
  });

  it('a status that changed under the lock (a Re-run or another Resubmit won) is refused and NOTHING is written', async () => {
    const { svc, tx, recordHistory } = build({
      status: LabReportStatus.ERROR_REPORTED,
      lockedStatus: LabReportStatus.PENDING,
    });
    await expect(svc.resubmit('r1', T, 'b1', 'actor')).rejects.toBeInstanceOf(
      InvalidLabReportTransitionException,
    );
    expect(tx.labReport.update).not.toHaveBeenCalled();
    expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.updateMany).not.toHaveBeenCalled();
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it.each([
    LabReportStatus.SAVED,
    LabReportStatus.VALIDATION_PENDING,
    LabReportStatus.APPROVED,
    LabReportStatus.PUBLISHED,
    LabReportStatus.PENDING,
  ])('from %s it is refused before any transaction', async (from) => {
    const { svc, withTenant } = build({ status: from });
    await expect(svc.resubmit('r1', T, 'b1', 'actor')).rejects.toBeInstanceOf(
      InvalidLabReportTransitionException,
    );
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('the corrected report continues through the normal flow', () => {
  it('Saved is a status whose values can be edited', () => {
    expect(LAB_REPORT_RESULT_EDIT_STATUSES as readonly string[]).toContain(
      LabReportStatus.SAVED,
    );
  });

  it('Saved can be submitted (Saved -> Validation Pending)', () => {
    expect(LAB_REPORT_ALLOWED_FROM.submit as readonly string[]).toContain(
      LabReportStatus.SAVED,
    );
  });

  it('Resubmit is still allowed only from Result Rejected and Error Reported', () => {
    expect([...LAB_REPORT_ALLOWED_FROM.resubmit]).toEqual([
      LabReportStatus.RESULT_REJECTED,
      LabReportStatus.ERROR_REPORTED,
    ]);
  });
});
