import { OrderStatus } from '@prisma/client';
import { OrderService } from './order.service';
import { AppointmentSectionRequiredException } from './exceptions/order.exceptions';

/**
 * An APPOINTMENT order needs a scheduled section with BOTH a date and a time.
 * A date-only `appointmentAt` (no time component) is rejected so a request that
 * bypasses the UI can't silently book midnight.
 */
type Sections = {
  diagnostics?: { appointmentAt?: string };
  opd?: { appointmentAt?: string };
  radiology?: { appointmentAt?: string };
};

describe('OrderService — assertAppointmentSection (appointment time)', () => {
  const service = new OrderService(
    ...(Array(13).fill(undefined) as ConstructorParameters<
      typeof OrderService
    >),
  );

  const run = (status: OrderStatus | undefined, dto: Sections) =>
    (
      service as unknown as {
        assertAppointmentSection: (s: unknown, d: unknown) => void;
      }
    ).assertAppointmentSection(status, dto);

  it('accepts an appointment with date and time', () => {
    expect(() =>
      run(OrderStatus.APPOINTMENT, {
        diagnostics: { appointmentAt: '2026-12-05T09:30:00.000Z' },
      }),
    ).not.toThrow();
  });

  it('rejects a date-only appointmentAt (no time)', () => {
    expect(() =>
      run(OrderStatus.APPOINTMENT, {
        diagnostics: { appointmentAt: '2026-12-05' },
      }),
    ).toThrow(AppointmentSectionRequiredException);
  });

  it('rejects when no section carries an appointmentAt', () => {
    expect(() => run(OrderStatus.APPOINTMENT, { diagnostics: {} })).toThrow(
      AppointmentSectionRequiredException,
    );
  });

  it('rejects a date-only value on any section, even if another is complete', () => {
    expect(() =>
      run(OrderStatus.APPOINTMENT, {
        diagnostics: { appointmentAt: '2026-12-05T09:30:00.000Z' },
        opd: { appointmentAt: '2026-12-05' },
      }),
    ).toThrow(AppointmentSectionRequiredException);
  });

  it.each([OrderStatus.ORDER, OrderStatus.DRAFT, OrderStatus.QUOTE])(
    'does not apply to a %s order',
    (status) => {
      expect(() =>
        run(status, { diagnostics: { appointmentAt: '2026-12-05' } }),
      ).not.toThrow();
    },
  );
});
