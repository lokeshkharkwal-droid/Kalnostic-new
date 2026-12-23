import { AppointmentStatus, PaymentStatus } from '@prisma/client';
import { AppointmentService } from './appointment.service';
import { AppointmentPaymentRequiredException } from '../order/exceptions/order.exceptions';

/**
 * "Allow Check-in for Paid Appointments Only" also guards a plain status change
 * (PATCH /appointments/:id/status), not just the Check-In form.
 */
describe('AppointmentService.updateStatus — paid-only check-in', () => {
  const setup = (
    paidOnly: boolean,
    paymentStatus: PaymentStatus,
    checkedInAt: Date | null = null,
  ) => {
    const prisma = {
      appointment: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'a', branchId: 'b', status: 'CONFIRMED' }),
      },
      order: {
        findFirst: jest.fn().mockResolvedValue({
          branchId: 'b',
          checkedInAt,
          paymentStatus,
          netAmount: 500,
          paidAmount: 200,
          diagnostics: null,
        }),
      },
      withTenant: jest.fn().mockResolvedValue(undefined),
    };
    const settings = {
      getForBranch: jest.fn().mockResolvedValue({
        Appointment_AllowCheckInForPaidAppointmentsOnly: paidOnly,
      }),
    };
    const service = new AppointmentService(
      ...([
        prisma,
        undefined,
        undefined,
        settings,
      ] as unknown as ConstructorParameters<typeof AppointmentService>),
    );
    const change = (status: AppointmentStatus) =>
      service.updateStatus('a', 't', 'b', 'p', { status });
    return { prisma, change };
  };

  it.each([PaymentStatus.NOT_PAID, PaymentStatus.PARTIALLY_PAID])(
    'refuses a first check-in that is %s, and changes nothing',
    async (paymentStatus) => {
      const { prisma, change } = setup(true, paymentStatus);
      await expect(change(AppointmentStatus.CHECKED_IN)).rejects.toThrow(
        AppointmentPaymentRequiredException,
      );
      expect(prisma.withTenant).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['paid', setup(true, PaymentStatus.PAID), AppointmentStatus.CHECKED_IN],
    [
      'setting off',
      setup(false, PaymentStatus.NOT_PAID),
      AppointmentStatus.CHECKED_IN,
    ],
    [
      'checked in before',
      setup(true, PaymentStatus.NOT_PAID, new Date()),
      AppointmentStatus.CHECKED_IN,
    ],
    [
      'another status',
      setup(true, PaymentStatus.NOT_PAID),
      AppointmentStatus.CANCELLED,
    ],
  ])('allows it: %s', async (_why, { prisma, change }, status) => {
    await expect(change(status)).resolves.toBeDefined();
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
  });
});
