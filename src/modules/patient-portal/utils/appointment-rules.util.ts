import { AppointmentStatus, OrderStatus, Prisma } from '@prisma/client';

/**
 * Which appointments are "upcoming" and which are "history" for the patient.
 * ONE rule, used by the Appointments page AND the Home card, so the two screens
 * can never disagree.
 *
 * - Upcoming = New, Confirmed, Checked-in, In-progress. New and Confirmed stay
 *   upcoming only until the appointment TIME has passed (on the lab's real clock,
 *   not "until midnight"); Checked-in and In-progress stay until Completed.
 * - Tentative = New and Confirmed = Confirmed: both are filters INSIDE Upcoming.
 * - History = everything else (Completed, Cancelled, Rescheduled, and a New or
 *   Confirmed appointment whose time has passed without being completed).
 */
export type PatientAppointmentTab =
  | 'upcoming'
  | 'tentative'
  | 'confirmed'
  | 'history';

/** Statuses that count as upcoming while the appointment time is still ahead. */
const WAITING_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.NEW,
  AppointmentStatus.CONFIRMED,
];

/** Statuses that stay upcoming after the time has passed, until Completed. */
const LIVE_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.CHECKED_IN,
  AppointmentStatus.IN_PROGRESS,
];

/** The where-clause for an appointment that is still in the future and waiting. */
function waiting(
  statuses: AppointmentStatus[],
  now: Date,
): Prisma.OrderWhereInput {
  return {
    appointment: { deletedAt: null, status: { in: statuses } },
    appointmentAt: { gte: now },
  };
}

/**
 * The `Order` filter for one tab. It does NOT include the base conditions
 * (tenant, patient scope, `status = APPOINTMENT`, not deleted) — callers add those.
 * @param tab which tab
 * @param now the current instant (an absolute time, so it is the same on every clock)
 */
export function appointmentTabWhere(
  tab: PatientAppointmentTab,
  now: Date,
): Prisma.OrderWhereInput {
  switch (tab) {
    case 'tentative':
      return waiting([AppointmentStatus.NEW], now);
    case 'confirmed':
      return waiting([AppointmentStatus.CONFIRMED], now);
    case 'upcoming':
      return {
        OR: [
          waiting(WAITING_STATUSES, now),
          { appointment: { deletedAt: null, status: { in: LIVE_STATUSES } } },
        ],
      };
    case 'history':
      return {
        OR: [
          // An appointment record that is finished or called off.
          {
            appointment: {
              OR: [
                { deletedAt: { not: null } },
                {
                  status: {
                    in: [
                      AppointmentStatus.COMPLETED,
                      AppointmentStatus.CANCELLED,
                      AppointmentStatus.RESCHEDULED,
                    ],
                  },
                },
                // Waiting statuses whose time has passed (or was never set).
                {
                  status: { in: WAITING_STATUSES },
                  order: {
                    OR: [
                      { appointmentAt: { lt: now } },
                      { appointmentAt: null },
                    ],
                  },
                },
              ],
            },
          },
          // An appointment order with no appointment record at all.
          { appointmentId: null },
        ],
      };
  }
}

/** Base conditions every appointment read shares (tenant is added by the caller's scope). */
export function appointmentBaseWhere(
  tenantId: string,
  patientIds: string[],
): Prisma.OrderWhereInput {
  return {
    tenantId,
    patientId: { in: patientIds },
    deletedAt: null,
    status: OrderStatus.APPOINTMENT,
  };
}

/** Tabs that list soonest-first (the rest, History, lists newest-first). */
export function isAscendingTab(tab: PatientAppointmentTab): boolean {
  return tab !== 'history';
}
