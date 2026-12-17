import { LabReportStatus } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import { InvalidLabReportTransitionException } from './exceptions/lab-report.exceptions';

/**
 * W7, the people side: Save, Submit, Edit Report, Reject, Resubmit and Error Reported check the allowed transition on a read made
 * BEFORE the row lock. Another tab (or user) may Submit / Validate in between, and the unconditional update that followed
 * applied this action on top of theirs. Each now looks at the status again under the lock (as Validate always did) and refuses
 * with the usual "not allowed from this status" error, writing nothing.
 *
 * Shape of every case: the up-front read says the action is allowed; the status under the lock is a different one.
 */
type Action =
  | 'save'
  | 'submit'
  | 'editReport'
  | 'reject'
  | 'resubmit'
  | 'errorReported';

const CASES: Array<{
  action: Action;
  call: (s: LabReportService) => Promise<unknown>;
  upFront: LabReportStatus;
  underLock: LabReportStatus;
}> = [
  {
    action: 'save',
    call: (s) => s.save('r1', 't1', 'b1', 'p1'),
    upFront: LabReportStatus.PENDING,
    underLock: LabReportStatus.VALIDATION_PENDING, // submitted in another tab
  },
  {
    action: 'submit',
    call: (s) => s.submit('r1', 't1', 'b1', 'p1'),
    upFront: LabReportStatus.SAVED,
    underLock: LabReportStatus.VALIDATION_PENDING, // double click / second tab
  },
  {
    action: 'editReport',
    call: (s) => s.editReport('r1', 't1', 'b1', 'p1'),
    upFront: LabReportStatus.VALIDATION_PENDING,
    underLock: LabReportStatus.SAVED, // Edit Report already done in another tab
  },
  {
    action: 'reject',
    call: (s) => s.reject('r1', 't1', 'b1', 'p1', 'bad'),
    upFront: LabReportStatus.VALIDATION_PENDING,
    underLock: LabReportStatus.SAVED, // sent back to Saved by Edit Report meanwhile
  },
  {
    action: 'resubmit',
    call: (s) => s.resubmit('r1', 't1', 'b1', 'p1'),
    upFront: LabReportStatus.RESULT_REJECTED,
    underLock: LabReportStatus.VALIDATION_PENDING, // resubmitted already
  },
  {
    action: 'errorReported',
    call: (s) => s.errorReported('r1', 't1', 'b1', 'p1', 'wrong'),
    upFront: LabReportStatus.APPROVED,
    underLock: LabReportStatus.ERROR_REPORTED, // already reported
  },
];

function build(upFront: LabReportStatus, underLock: LabReportStatus) {
  const tx = {
    labReport: {
      findUnique: jest.fn().mockResolvedValue({ status: underLock }),
      update: jest.fn().mockResolvedValue({ id: 'r1' }),
    },
    labReportNote: { create: jest.fn() },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  Object.assign(svc, {
    prisma: {
      withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    },
    requireBranch: (b: string) => b,
    requireReport: jest.fn().mockResolvedValue({ status: upFront }),
    requireAtLeastOneResultValue: jest.fn().mockResolvedValue(undefined),
    // The stale-group check has its own spec (lab-report.stale-groups.spec.ts); this one is about the status under the lock.
    assertNoStaleGroupSelection: jest.fn().mockResolvedValue(undefined),
    lockReportForWrite: jest.fn().mockResolvedValue(undefined),
    clearReportFreeze: jest.fn().mockResolvedValue(undefined),
    endLiveVersion: jest.fn().mockResolvedValue(undefined),
    recordHistory: jest.fn().mockResolvedValue(undefined),
  });
  return { svc, tx };
}

describe('person-driven status changes re-check the status under the row lock (W7)', () => {
  it.each(CASES)(
    '$action: allowed up front ($upFront) but $underLock under the lock -> refused, nothing written',
    async ({ call, upFront, underLock, action }) => {
      const { svc, tx } = build(upFront, underLock);
      const failure: unknown = await call(svc).then(
        () => null,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(InvalidLabReportTransitionException);
      expect(tx.labReport.update).not.toHaveBeenCalled();
      expect(tx.labReportNote.create).not.toHaveBeenCalled();
      expect(
        (svc as unknown as { recordHistory: jest.Mock }).recordHistory,
      ).not.toHaveBeenCalled();
      expect(action).toBeTruthy();
    },
  );

  it.each(CASES)(
    '$action: when the status under the lock is the one seen up front, it is applied as before',
    async ({ call, upFront }) => {
      const { svc, tx } = build(upFront, upFront);
      await call(svc);
      expect(tx.labReport.update).toHaveBeenCalledTimes(1);
    },
  );

  it.each(CASES)(
    '$action: the status is read AFTER the row is locked',
    async ({ call, upFront }) => {
      const { svc, tx } = build(upFront, upFront);
      await call(svc);
      const lock = (svc as unknown as { lockReportForWrite: jest.Mock })
        .lockReportForWrite;
      expect(lock.mock.invocationCallOrder[0]!).toBeLessThan(
        tx.labReport.findUnique.mock.invocationCallOrder[0]!,
      );
    },
  );
});
