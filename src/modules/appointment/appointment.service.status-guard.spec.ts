import { AppointmentStatus } from '@prisma/client';
import { AppointmentService } from './appointment.service';
import { AppointmentUseCheckinScreenException } from './exceptions/appointment.exceptions';
import {
  AppointmentCancelHoldsMoneyException,
  AppointmentCancelInvoicedException,
} from '../order/exceptions/order.exceptions';

const TENANT = 'tenant-1';
const PERSON = 'person-1';
const APPT = 'appt-1';

/**
 * The status route accepts CHECKED_IN only from a state that follows a real check-in (CHECKED_IN, IN_PROGRESS, COMPLETED),
 * which is what Revert sends. From a state before a check-in, or from CANCELLED, it is refused before anything is written.
 */
function build(
  currentStatus: AppointmentStatus,
  cancelGuard: {
    hasOrder?: boolean;
    orderStatus?: string;
    invoiced?: boolean;
    paid?: number;
  } = {},
) {
  const tx = {
    appointment: { update: jest.fn().mockResolvedValue({}) },
    appointmentStatusHistory: { create: jest.fn().mockResolvedValue({}) },
    order: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      // the cancel guard's reads: by default the appointment has no order, so the guard passes
      findFirst: jest.fn((args: { select?: { status?: boolean } }) =>
        Promise.resolve(
          cancelGuard.hasOrder
            ? args.select?.status
              ? {
                  status: cancelGuard.orderStatus ?? 'APPOINTMENT',
                  cancellationCharge: 0,
                }
              : { id: 'order-1' }
            : null,
        ),
      ),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    invoiceSourceOrder: {
      findFirst: jest
        .fn()
        .mockResolvedValue(cancelGuard.invoiced ? { id: 'link-1' } : null),
    },
    paymentDetails: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: {
          paidAmount: cancelGuard.paid ?? 0,
          refundAmount: 0,
          refundCharge: 0,
        },
      }),
    },
  };
  const prisma = {
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    withTenant: jest
      .fn()
      .mockImplementation(
        (_t: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      ),
  };
  const service = new AppointmentService(
    prisma as never,
    { releaseInTx: jest.fn(), reserveInTx: jest.fn() } as never,
    {} as never,
    {} as never,
  );
  const existing = {
    id: APPT,
    branchId: 'b1',
    status: currentStatus,
    statusHistory: [],
  };
  jest.spyOn(service, 'findById').mockResolvedValue(existing as never);
  return { service, tx, prisma };
}

const ALL = Object.values(AppointmentStatus);
const ALLOWED: AppointmentStatus[] = [
  AppointmentStatus.CHECKED_IN,
  AppointmentStatus.IN_PROGRESS,
  AppointmentStatus.COMPLETED,
];
const REFUSED = ALL.filter((s) => !ALLOWED.includes(s));

describe('AppointmentService.updateStatus: CHECKED_IN guard', () => {
  it('knows every status (a new status must be placed in one of the two lists below on purpose)', () => {
    expect([...ALLOWED, ...REFUSED].sort()).toEqual([...ALL].sort());
    expect(REFUSED).toEqual(
      expect.arrayContaining([
        AppointmentStatus.NEW,
        AppointmentStatus.CONFIRMED,
        AppointmentStatus.RESCHEDULED,
        AppointmentStatus.CANCELLED,
      ]),
    );
  });

  it.each(REFUSED)(
    'refuses CHECKED_IN from %s and writes nothing',
    async (from) => {
      const { service, tx } = build(from);
      await expect(
        service.updateStatus(APPT, TENANT, null, PERSON, {
          status: AppointmentStatus.CHECKED_IN,
        }),
      ).rejects.toBeInstanceOf(AppointmentUseCheckinScreenException);
      expect(tx.appointment.update).not.toHaveBeenCalled();
      expect(tx.appointmentStatusHistory.create).not.toHaveBeenCalled();
      expect(tx.order.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each(ALLOWED)('allows CHECKED_IN from %s (Revert)', async (from) => {
    const { service, tx } = build(from);
    await service.updateStatus(APPT, TENANT, null, PERSON, {
      status: AppointmentStatus.CHECKED_IN,
    });
    expect(tx.appointment.update).toHaveBeenCalledTimes(1);
    expect(tx.appointmentStatusHistory.create).toHaveBeenCalledTimes(1);
  });

  it('the refusal carries the screen message and the code the frontend can rely on', async () => {
    const { service } = build(AppointmentStatus.NEW);
    const err = (await service
      .updateStatus(APPT, TENANT, null, PERSON, {
        status: AppointmentStatus.CHECKED_IN,
      })
      .catch((e: unknown) => e)) as {
      errorCode: string;
      getStatus: () => number;
      getResponse: () => { error: { message: string } };
    };
    expect(err.errorCode).toBe('APPOINTMENT_USE_CHECKIN_SCREEN');
    expect(err.getResponse().error.message).toBe(
      'Use Check-In on the Appointments screen',
    );
    expect(err.getStatus()).toBe(409);
  });

  it.each(ALL.filter((s) => s !== AppointmentStatus.CHECKED_IN))(
    'does not restrict any other target: moving to %s from NEW works',
    async (to) => {
      const { service, tx } = build(AppointmentStatus.NEW);
      await service.updateStatus(APPT, TENANT, null, PERSON, { status: to });
      expect(tx.appointment.update).toHaveBeenCalledTimes(1);
    },
  );

  it('CHECKED_IN to CHECKED_IN is allowed (idempotent) and does not move the first check-in time', async () => {
    const { service, tx } = build(AppointmentStatus.CHECKED_IN);
    await service.updateStatus(APPT, TENANT, null, PERSON, {
      status: AppointmentStatus.CHECKED_IN,
    });
    const calls = tx.order.updateMany.mock.calls as unknown[][];
    const arg = calls[0]?.[0] as { where: { checkedInAt: null } };
    expect(arg.where.checkedInAt).toBeNull();
  });
});

describe('AppointmentService.updateStatus: cancel guard', () => {
  const cancel = (service: AppointmentService) =>
    service.updateStatus(APPT, TENANT, null, PERSON, {
      status: AppointmentStatus.CANCELLED,
    });

  it('cancels an appointment whose order holds nothing', async () => {
    const { service, tx } = build(AppointmentStatus.NEW, {
      hasOrder: true,
      paid: 0,
    });
    await cancel(service);
    expect(tx.appointment.update).toHaveBeenCalled();
  });

  it('cancels an appointment that has no order', async () => {
    const { service, tx } = build(AppointmentStatus.NEW);
    await cancel(service);
    expect(tx.appointment.update).toHaveBeenCalled();
  });

  it('refuses an appointment whose order holds money and writes nothing', async () => {
    const { service, tx } = build(AppointmentStatus.CHECKED_IN, {
      hasOrder: true,
      paid: 400,
    });
    await expect(cancel(service)).rejects.toBeInstanceOf(
      AppointmentCancelHoldsMoneyException,
    );
    expect(tx.appointment.update).not.toHaveBeenCalled();
    expect(tx.appointmentStatusHistory.create).not.toHaveBeenCalled();
  });

  it('refuses an invoiced appointment (even with no money) and writes nothing', async () => {
    const { service, tx } = build(AppointmentStatus.NEW, {
      hasOrder: true,
      invoiced: true,
    });
    await expect(cancel(service)).rejects.toBeInstanceOf(
      AppointmentCancelInvoicedException,
    );
    expect(tx.appointment.update).not.toHaveBeenCalled();
  });

  it('locks the order row before it writes anything', async () => {
    const { service, tx } = build(AppointmentStatus.NEW, { hasOrder: true });
    await cancel(service);
    const lockOrder = tx.$queryRaw.mock.invocationCallOrder[0] ?? Infinity;
    const writeOrder = tx.appointment.update.mock.invocationCallOrder[0] ?? 0;
    expect(lockOrder).toBeLessThan(writeOrder);
  });

  it('does not run the guard for a repeat cancel of an already cancelled appointment', async () => {
    const { service, tx } = build(AppointmentStatus.CANCELLED, {
      hasOrder: true,
      paid: 400,
    });
    await cancel(service);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    AppointmentStatus.CONFIRMED,
    AppointmentStatus.RESCHEDULED,
    AppointmentStatus.IN_PROGRESS,
    AppointmentStatus.COMPLETED,
    AppointmentStatus.NEW,
  ])(
    'does not run the guard when moving to %s, even with money on the order',
    async (to) => {
      const { service, tx } = build(AppointmentStatus.CHECKED_IN, {
        hasOrder: true,
        paid: 400,
      });
      await service.updateStatus(APPT, TENANT, null, PERSON, { status: to });
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.appointment.update).toHaveBeenCalled();
    },
  );
});
