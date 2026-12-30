import { LabReportLockedException } from './exceptions/lab-report.exceptions';
import { DeltaCheckService } from './delta-check.service';
import { MultiStepProcessService } from './multi-step-process.service';
import { OutOfRangeService } from './out-of-range.service';
import { ScheduledTestService } from './scheduled-test.service';

/** A locked test takes no new flag, schedule or process, and its process cannot be advanced (D-02). */
const locked = { id: 'r1', branchId: 'b1', isLocked: true, status: 'SAVED' };
const make = <T>(Service: new (...a: never[]) => T) => {
  const withTenant = jest.fn();
  const prisma = {
    labReport: { findFirst: jest.fn().mockResolvedValue(locked) },
    withTenant,
  };
  const Ctor = Service as unknown as new (...a: unknown[]) => T;
  return { service: new Ctor(prisma, {}, {}, {}), withTenant };
};

describe('a locked report', () => {
  const cases: Array<
    [string, () => { run: Promise<unknown>; withTenant: jest.Mock }]
  > = [
    [
      'out of range',
      () => {
        const { service, withTenant } = make(OutOfRangeService);
        return {
          run: service.raise('r1', 't1', 'b1', 'u1', { notes: 'x' }),
          withTenant,
        };
      },
    ],
    [
      'delta check',
      () => {
        const { service, withTenant } = make(DeltaCheckService);
        return {
          run: service.raise('r1', 't1', 'b1', 'u1', { notes: 'x' }),
          withTenant,
        };
      },
    ],
    [
      'schedule',
      () => {
        const { service, withTenant } = make(ScheduledTestService);
        return {
          run: service.schedule('r1', 't1', 'b1', 'u1', {
            scheduledAt: '2026-12-30T10:00:00Z',
          }),
          withTenant,
        };
      },
    ],
    [
      'multi-step assign',
      () => {
        const { service, withTenant } = make(MultiStepProcessService);
        return {
          run: service.assign('r1', 't1', 'b1', 'u1', {
            processType: 'CYTOLOGY_WORKFLOW',
          } as never),
          withTenant,
        };
      },
    ],
    [
      'multi-step advance',
      () => {
        const { service, withTenant } = make(MultiStepProcessService);
        return {
          run: service.advance('r1', 't1', 'b1', 'u1', {} as never),
          withTenant,
        };
      },
    ],
  ];

  it.each(cases)('refuses %s and writes nothing', async (_name, call) => {
    const { run, withTenant } = call();
    await expect(run).rejects.toBeInstanceOf(LabReportLockedException);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
