import { AppointmentStatus, OrderStatus } from '@prisma/client';
import {
  appointmentBaseWhere,
  appointmentTabWhere,
  isAscendingTab,
  type PatientAppointmentTab,
} from './appointment-rules.util';

/**
 * A tiny interpreter for the parts of a Prisma `where` the rules use, so the
 * tests check what each tab MEANS for real rows, not just the shape of the clause.
 */
interface Row {
  appointmentAt: Date | null;
  /** `null` = an order with no appointment record. */
  appointment: { status: AppointmentStatus; deletedAt: Date | null } | null;
}

type Where = Record<string, unknown>;

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') {
      return (cond as Where[]).some((w) => matches(row, w));
    }
    if (key === 'appointmentId') {
      return cond === null ? row.appointment === null : true;
    }
    if (key === 'appointmentAt') {
      return matchDate(row.appointmentAt, cond);
    }
    if (key === 'appointment') {
      return row.appointment !== null && matchAppointment(row, cond as Where);
    }
    throw new Error(`unsupported key in test interpreter: ${key}`);
  });
}

function matchDate(value: Date | null, cond: unknown): boolean {
  if (cond === null) return value === null;
  const c = cond as { gte?: Date; lt?: Date };
  if (value === null) return false;
  if (c.gte && !(value >= c.gte)) return false;
  if (c.lt && !(value < c.lt)) return false;
  return true;
}

function matchAppointment(row: Row, cond: Where): boolean {
  const a = row.appointment as NonNullable<Row['appointment']>;
  return Object.entries(cond).every(([key, c]) => {
    if (key === 'OR') {
      return (c as Where[]).some((w) => matchAppointment(row, w));
    }
    if (key === 'deletedAt') {
      return c === null
        ? a.deletedAt === null
        : (c as { not: null }).not === null && a.deletedAt !== null;
    }
    if (key === 'status') {
      return (c as { in: AppointmentStatus[] }).in.includes(a.status);
    }
    if (key === 'order') {
      return matches(row, c as Where);
    }
    throw new Error(`unsupported appointment key: ${key}`);
  });
}

const NOW = new Date('2026-11-25T10:00:00.000Z');
const AHEAD = new Date('2026-11-25T10:00:01.000Z');
const BEHIND = new Date('2026-11-25T09:59:59.000Z');
const MORNING = new Date('2026-11-25T03:30:00.000Z'); // earlier today

const row = (
  status: AppointmentStatus | null,
  appointmentAt: Date | null,
  deletedAt: Date | null = null,
): Row => ({
  appointmentAt,
  appointment: status ? { status, deletedAt } : null,
});

function tabsOf(r: Row): PatientAppointmentTab[] {
  return (['upcoming', 'tentative', 'confirmed', 'history'] as const).filter(
    (tab) => matches(r, appointmentTabWhere(tab, NOW) as Where),
  );
}

describe('appointment tab rules', () => {
  it('New in the future: Upcoming + Tentative', () => {
    expect(tabsOf(row(AppointmentStatus.NEW, AHEAD))).toEqual([
      'upcoming',
      'tentative',
    ]);
  });

  it('Confirmed in the future: Upcoming + Confirmed', () => {
    expect(tabsOf(row(AppointmentStatus.CONFIRMED, AHEAD))).toEqual([
      'upcoming',
      'confirmed',
    ]);
  });

  it('leaves Upcoming at its own TIME, not at midnight (earlier today = History)', () => {
    expect(tabsOf(row(AppointmentStatus.NEW, BEHIND))).toEqual(['history']);
    expect(tabsOf(row(AppointmentStatus.CONFIRMED, MORNING))).toEqual([
      'history',
    ]);
  });

  it('an appointment exactly at "now" is still upcoming', () => {
    expect(tabsOf(row(AppointmentStatus.CONFIRMED, NOW))).toEqual([
      'upcoming',
      'confirmed',
    ]);
  });

  it('Checked-in and In-progress stay in Upcoming until Completed, even after their time', () => {
    for (const status of [
      AppointmentStatus.CHECKED_IN,
      AppointmentStatus.IN_PROGRESS,
    ]) {
      expect(tabsOf(row(status, MORNING))).toEqual(['upcoming']);
      expect(tabsOf(row(status, AHEAD))).toEqual(['upcoming']);
    }
  });

  it('Completed, Cancelled and Rescheduled are History whatever their time', () => {
    for (const status of [
      AppointmentStatus.COMPLETED,
      AppointmentStatus.CANCELLED,
      AppointmentStatus.RESCHEDULED,
    ]) {
      expect(tabsOf(row(status, AHEAD))).toEqual(['history']);
      expect(tabsOf(row(status, MORNING))).toEqual(['history']);
    }
  });

  it('a New or Confirmed appointment with no time at all is History, not lost', () => {
    expect(tabsOf(row(AppointmentStatus.NEW, null))).toEqual(['history']);
    expect(tabsOf(row(AppointmentStatus.CONFIRMED, null))).toEqual(['history']);
  });

  it('an order with no appointment record is History, never dropped', () => {
    expect(tabsOf(row(null, AHEAD))).toEqual(['history']);
  });

  it('a soft-deleted appointment record is History', () => {
    expect(tabsOf(row(AppointmentStatus.CONFIRMED, AHEAD, new Date()))).toEqual(
      ['history'],
    );
  });

  it('every appointment is in exactly one of Upcoming / History, and Tentative + Confirmed sit inside Upcoming', () => {
    const times = [null, MORNING, BEHIND, NOW, AHEAD];
    for (const status of [...Object.values(AppointmentStatus), null]) {
      for (const at of times) {
        const tabs = tabsOf(row(status, at));
        const main = tabs.filter((t) => t === 'upcoming' || t === 'history');
        expect(main).toHaveLength(1);
        if (tabs.includes('tentative') || tabs.includes('confirmed')) {
          expect(tabs).toContain('upcoming');
        }
      }
    }
  });
});

describe('appointment helpers', () => {
  it('the base filter is tenant + patients + appointment orders that are not deleted', () => {
    expect(appointmentBaseWhere('t1', ['p1', 'p2'])).toEqual({
      tenantId: 't1',
      patientId: { in: ['p1', 'p2'] },
      deletedAt: null,
      status: OrderStatus.APPOINTMENT,
    });
  });

  it('every tab lists soonest-first except History (newest first)', () => {
    expect(isAscendingTab('upcoming')).toBe(true);
    expect(isAscendingTab('tentative')).toBe(true);
    expect(isAscendingTab('confirmed')).toBe(true);
    expect(isAscendingTab('history')).toBe(false);
  });
});
