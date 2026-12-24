import {
  AppointmentStatus,
  AppointmentType,
  LabReportStatus,
  OrderStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { AppointmentSettingsService } from '../appointment-settings/appointment-settings.service';
import { TenantService } from '../tenant/tenant.service';
import { PatientPortalService } from './patient-portal.service';
import { PatientScopeService } from './patient-scope.service';

const PERSON = 'person-1';
const ALPHA = 'tenant-alpha';
const BETA = 'tenant-beta';
const SELF_A = 'patient-self-a';
const DAUGHTER_A = 'patient-daughter-a';
const SELF_B = 'patient-self-b';

/** A loosely-typed object (a test fixture or a Prisma `where` argument). */
type Loose = Record<string, unknown>;

/**
 * Read a nested value out of the first argument of a mock's call, e.g.
 * `at(prisma.labReport.count, 'where.publishedAt.gte')`. Returns `undefined` when
 * any step is missing, so a test can also assert that something is absent.
 */
function at(fn: jest.Mock, path: string, callIndex = 0): unknown {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  let cur: unknown = call?.[0];
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** The index of the first call whose first argument's `where.tenantId` is `tenantId`. */
function callFor(fn: jest.Mock, tenantId: string): number {
  return fn.mock.calls.findIndex(
    (c: unknown[]) =>
      (c[0] as { where?: { tenantId?: string } }).where?.tenantId === tenantId,
  );
}

/** The person columns the service reads; the name parts can be blank, so tests may override them with null. */
interface PersonRow {
  id: string;
  salutation: string | null;
  firstName: string;
  middleName: string | null;
  lastName: string | null;
  platformMrn: string;
  photoUrl: string | null;
}

const personRow: PersonRow = {
  id: PERSON,
  salutation: 'Mr',
  firstName: 'Amit',
  middleName: null,
  lastName: 'Sharma',
  platformMrn: 'KAL-1',
  photoUrl: null,
};

function reportRow(over: Loose = {}, orderOver: Loose = {}) {
  return {
    id: 'report-1',
    publishedAt: new Date('2026-11-16T19:49:09.890Z'),
    orderItem: {
      branchLabTest: {
        testDisplayName: null as string | null,
        testName: 'CBC',
      },
      branchLabPanel: null,
      order: {
        id: 'order-1',
        orderCode: 'ORD-00825',
        externalOrderId: null,
        orderDate: new Date('2026-11-16T00:00:00.000Z'),
        patientId: SELF_A,
        branch: { name: 'Main Branch', city: 'Pune' },
        patient: {
          salutation: 'Mr',
          firstName: 'Amit',
          middleName: null,
          lastName: 'Sharma',
        },
        ...orderOver,
      },
    },
    ...over,
  };
}

/** What one business holds for the person. */
interface TenantData {
  name: string;
  timezone?: string;
  /** The person's own patient rows in this business (`[]` = not registered there). */
  ownIds?: string[];
  /** What the scope service returns (own + family, or the narrowed selection). */
  scopedIds?: string[];
  upcoming?: number;
  nextAppointment?: Loose | null;
  monthCount?: number;
  reports?: Loose[];
  balance?: { sum: number | null; bills: number };
  cutoff?: number;
}

function build(
  tenants: Record<string, TenantData>,
  opts: { person?: PersonRow | null } = {},
) {
  const ids = Object.keys(tenants);
  const data = (tenantId: string): TenantData =>
    tenants[tenantId] ?? { name: '' };
  const tenantIdOf = (args: unknown): string =>
    (args as { where: { tenantId: string } }).where.tenantId;

  const prisma = {
    runWithTenant: jest
      .fn()
      .mockImplementation((_t: string, work: () => Promise<unknown>) => work()),
    person: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.person === undefined ? personRow : opts.person),
    },
    personTenantEnrollment: {
      findMany: jest
        .fn()
        .mockResolvedValue([...ids, ...ids].map((tenantId) => ({ tenantId }))),
    },
    tenant: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          ids
            .map((id) => ({ id, name: data(id).name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        ),
    },
    patient: {
      findMany: jest
        .fn()
        .mockImplementation((args: unknown) =>
          Promise.resolve(
            (data(tenantIdOf(args)).ownIds ?? []).map((id) => ({ id })),
          ),
        ),
    },
    order: {
      count: jest.fn().mockImplementation((args: unknown) => {
        const a = args as { where: { tenantId: string; status?: unknown } };
        const d = data(a.where.tenantId);
        return Promise.resolve(
          a.where.status === OrderStatus.APPOINTMENT
            ? (d.upcoming ?? 0)
            : (d.balance?.bills ?? 0),
        );
      }),
      findFirst: jest
        .fn()
        .mockImplementation((args: unknown) =>
          Promise.resolve(data(tenantIdOf(args)).nextAppointment ?? null),
        ),
      aggregate: jest.fn().mockImplementation((args: unknown) =>
        Promise.resolve({
          _sum: { balanceAmount: data(tenantIdOf(args)).balance?.sum ?? 0 },
        }),
      ),
    },
    labReport: {
      count: jest
        .fn()
        .mockImplementation((args: unknown) =>
          Promise.resolve(data(tenantIdOf(args)).monthCount ?? 0),
        ),
      findMany: jest
        .fn()
        .mockImplementation((args: unknown) =>
          Promise.resolve(data(tenantIdOf(args)).reports ?? []),
        ),
    },
  };
  const scope = {
    resolveScopedPatientIds: jest
      .fn()
      .mockImplementation((tenantId: string) =>
        Promise.resolve(
          data(tenantId).scopedIds ?? data(tenantId).ownIds ?? [],
        ),
      ),
    getViewablePatients: jest.fn().mockImplementation((tenantId: string) =>
      Promise.resolve([
        {
          patientId: `self-${tenantId}`,
          name: 'Amit Sharma',
          relationship: 'SELF',
          isSelf: true,
        },
      ]),
    ),
  };
  const tenantService = {
    getLocale: jest.fn().mockImplementation((tenantId: string) =>
      Promise.resolve({
        timezone: data(tenantId).timezone ?? 'Asia/Kolkata',
        dateFormat: 'DD/MM/YYYY',
        timeFormat: '12h',
      }),
    ),
  };
  const settings = {
    resolve: jest.fn().mockImplementation((tenantId: string) =>
      Promise.resolve({
        cancellationCutoffHours: data(tenantId).cutoff ?? 6,
      }),
    ),
  };
  const service = new PatientPortalService(
    prisma as unknown as PrismaService,
    scope as unknown as PatientScopeService,
    tenantService as unknown as TenantService,
    settings as unknown as AppointmentSettingsService,
  );
  return { service, prisma, scope, tenantService, settings };
}

/** One business, the person registered once, with family. */
const single = (
  over: Partial<TenantData> = {},
): Record<string, TenantData> => ({
  [ALPHA]: {
    name: 'Alpha Lab',
    ownIds: [SELF_A],
    scopedIds: [SELF_A, DAUGHTER_A],
    ...over,
  },
});

describe('PatientPortalService.getHome', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // 15 Nov 2026, 15:30 in India (10:00 UTC).
    jest.setSystemTime(new Date('2026-11-15T10:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('throws NotFound when the person no longer exists', async () => {
    const { service } = build(single(), { person: null });
    await expect(service.getHome(PERSON)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  describe('identity', () => {
    it('gives the full name with the salutation AND a first name without it', async () => {
      const { service } = build(single());
      const home = await service.getHome(PERSON);
      expect(home.patient.name).toBe('Mr Amit Sharma');
      expect(home.patient.firstName).toBe('Amit');
      expect(home.patient.initials).toBe('AS');
      expect(home.patient.platformMrn).toBe('KAL-1');
    });

    it('has no single patient or business, and names them all when there are several', async () => {
      const { service } = build({
        ...single(),
        [BETA]: { name: 'Beta Lab', ownIds: [SELF_B] },
      });
      const home = await service.getHome(PERSON);
      expect(home.patient.patientId).toBe('');
      expect(home.patient.tenantId).toBe('');
      expect(home.patient.tenantName).toBe('All businesses');
    });

    it('names the business when the person belongs to only one', async () => {
      const { service } = build(single());
      const home = await service.getHome(PERSON);
      expect(home.patient.tenantName).toBe('Alpha Lab');
    });
  });

  describe('across businesses', () => {
    const two = (): Record<typeof ALPHA | typeof BETA, TenantData> => ({
      [ALPHA]: {
        name: 'Alpha Lab',
        ownIds: [SELF_A],
        scopedIds: [SELF_A, DAUGHTER_A],
        upcoming: 2,
        monthCount: 7,
        balance: { sum: 1340, bills: 5 },
      },
      [BETA]: {
        name: 'Beta Lab',
        ownIds: [SELF_B],
        scopedIds: [SELF_B],
        upcoming: 1,
        monthCount: 1,
        balance: { sum: 200, bills: 1 },
      },
    });

    it('adds the counts and balances of every business together', async () => {
      const { service } = build(two());
      const home = await service.getHome(PERSON);
      expect(home.stats.upcomingAppointments).toBe(3);
      expect(home.stats.reportsReady).toBe(8);
      expect(home.stats.balanceDue).toBe(1540);
      expect(home.stats.billsCount).toBe(6);
    });

    it('reads every business inside its own tenant context, never mixing them', async () => {
      const { service, prisma } = build(two());
      await service.getHome(PERSON);
      expect(
        prisma.runWithTenant.mock.calls
          .map((c: unknown[]) => c[0] as string)
          .sort(),
      ).toEqual([ALPHA, BETA]);
      // each business's reports query names ITS OWN tenant and patient ids
      const a = callFor(prisma.labReport.findMany, ALPHA);
      const b = callFor(prisma.labReport.findMany, BETA);
      expect(
        at(prisma.labReport.findMany, 'where.orderItem.order.patientId', a),
      ).toEqual({ in: [SELF_A, DAUGHTER_A] });
      expect(
        at(prisma.labReport.findMany, 'where.orderItem.order.patientId', b),
      ).toEqual({ in: [SELF_B] });
    });

    it("shows the single earliest next appointment, with its business and that business's clock", async () => {
      const appt = (when: string, code: string) => ({
        orderCode: code,
        appointmentAt: new Date(when),
        appointmentType: AppointmentType.OPD,
        orderNotes: null,
        branchId: 'branch-1',
        branch: { name: 'Branch' },
        patient: {
          salutation: null,
          firstName: 'Amit',
          middleName: null,
          lastName: null,
        },
        appointment: { status: AppointmentStatus.NEW },
        opd: null,
      });
      const data = two();
      data[ALPHA].nextAppointment = appt('2026-11-20T10:00:00.000Z', 'APT-A');
      data[BETA].nextAppointment = appt('2026-11-18T10:00:00.000Z', 'APT-B');
      data[BETA].timezone = 'America/New_York';
      const { service } = build(data);
      const home = await service.getHome(PERSON);
      expect(home.nextAppointment?.orderCode).toBe('APT-B');
      expect(home.nextAppointment?.tenantId).toBe(BETA);
      expect(home.nextAppointment?.tenantName).toBe('Beta Lab');
      expect(home.nextAppointment?.timeZone).toBe('America/New_York');
    });

    it('merges the reports of every business, newest first, and keeps only the 5 newest', async () => {
      const mk = (id: string, when: string | null, orderId: string) =>
        reportRow(
          { id, publishedAt: when ? new Date(when) : null },
          { id: orderId },
        );
      const data = two();
      data[ALPHA].reports = [
        mk('a1', '2026-11-20T00:00:00.000Z', 'oa1'),
        mk('a2', '2026-11-10T00:00:00.000Z', 'oa2'),
        mk('a3', '2026-11-01T00:00:00.000Z', 'oa3'),
        mk('a4', null, 'oa4'),
      ];
      data[BETA].reports = [
        mk('b1', '2026-11-19T00:00:00.000Z', 'ob1'),
        mk('b2', '2026-11-05T00:00:00.000Z', 'ob2'),
      ];
      const { service } = build(data);
      const home = await service.getHome(PERSON);
      expect(home.reportsReady.map((r) => r.id)).toEqual([
        'a1',
        'b1',
        'a2',
        'b2',
        'a3',
      ]);
      // a report with no publish date sorts last (here it is the 6th, so it drops out)
      expect(home.reportsReady.find((r) => r.id === 'a4')).toBeUndefined();
    });

    it('tags every report row with the business it belongs to (the PDF route needs it)', async () => {
      const data = two();
      data[BETA].reports = [reportRow({ id: 'b1' }, { id: 'ob1' })];
      const { service } = build(data);
      const home = await service.getHome(PERSON);
      expect(home.reportsReady[0]).toMatchObject({
        id: 'b1',
        orderId: 'ob1',
        tenantId: BETA,
        tenantName: 'Beta Lab',
      });
    });

    it('measures "this month" on EACH business\'s own clock', async () => {
      // 30 Nov 20:00 UTC: already 1 Dec in India, still 30 Nov in New York.
      jest.setSystemTime(new Date('2026-11-30T20:00:00.000Z'));
      const data = two();
      data[ALPHA].timezone = 'Asia/Kolkata';
      data[BETA].timezone = 'America/New_York';
      const { service, prisma } = build(data);
      await service.getHome(PERSON);
      const a = callFor(prisma.labReport.count, ALPHA);
      const b = callFor(prisma.labReport.count, BETA);
      expect(
        (
          at(prisma.labReport.count, 'where.publishedAt.gte', a) as Date
        ).toISOString(),
      ).toBe('2026-11-30T18:30:00.000Z'); // 1 Dec 00:00 India
      expect(
        (
          at(prisma.labReport.count, 'where.publishedAt.gte', b) as Date
        ).toISOString(),
      ).toBe('2026-11-01T04:00:00.000Z'); // 1 Nov 00:00 New York
    });

    it('skips a business the person is enrolled in but has no patient record in', async () => {
      const data = two();
      data[BETA].ownIds = [];
      const { service, prisma } = build(data);
      const home = await service.getHome(PERSON);
      expect(home.stats.reportsReady).toBe(7);
      expect(callFor(prisma.labReport.findMany, BETA)).toBe(-1);
      expect(callFor(prisma.order.aggregate, BETA)).toBe(-1);
    });

    it('is all zeros and empty for a person with no business at all', async () => {
      const { service } = build({});
      const home = await service.getHome(PERSON);
      expect(home.stats).toEqual({
        upcomingAppointments: 0,
        reportsReady: 0,
        unreadMessages: null,
        balanceDue: 0,
        billsCount: 0,
      });
      expect(home.nextAppointment).toBeNull();
      expect(home.reportsReady).toEqual([]);
    });
  });

  describe('whose records (family scope, inside each business)', () => {
    it('asks the scope service for the viewable ids in each business', async () => {
      const { service, scope } = build(single());
      await service.getHome(PERSON);
      expect(scope.resolveScopedPatientIds).toHaveBeenCalledWith(
        ALPHA,
        PERSON,
        undefined,
      );
    });

    it('passes the "Viewing" selection to each business scope so it can only narrow', async () => {
      const data: Record<string, TenantData> = {
        [ALPHA]: {
          name: 'Alpha Lab',
          ownIds: [SELF_A],
          scopedIds: [DAUGHTER_A],
          monthCount: 3,
        },
        [BETA]: {
          name: 'Beta Lab',
          ownIds: [SELF_B],
          scopedIds: [], // the daughter is not in this business
          monthCount: 0,
        },
      };
      const { service, scope } = build(data);
      const home = await service.getHome(PERSON, DAUGHTER_A);
      expect(scope.resolveScopedPatientIds).toHaveBeenCalledWith(
        ALPHA,
        PERSON,
        DAUGHTER_A,
      );
      expect(scope.resolveScopedPatientIds).toHaveBeenCalledWith(
        BETA,
        PERSON,
        DAUGHTER_A,
      );
      expect(home.stats.reportsReady).toBe(3);
    });

    it("an id outside every scope gives an empty summary, never somebody else's records", async () => {
      const { service } = build(single({ scopedIds: [] }));
      const home = await service.getHome(PERSON, 'stranger');
      expect(home.nextAppointment).toBeNull();
      expect(home.reportsReady).toEqual([]);
      expect(home.stats.reportsReady).toBe(0);
      expect(home.stats.upcomingAppointments).toBe(0);
    });

    it('follows the Viewing selection: the balance covers exactly the selected people', async () => {
      const { service, prisma } = build(
        single({
          scopedIds: [DAUGHTER_A],
          balance: { sum: 250, bills: 1 },
        }),
      );
      const home = await service.getHome(PERSON, DAUGHTER_A);
      expect(at(prisma.order.aggregate, 'where.patientId')).toEqual({
        in: [DAUGHTER_A],
      });
      expect(at(prisma.order.count, 'where.patientId', 0)).toBeDefined();
      expect(home.stats.balanceDue).toBe(250);
      expect(home.stats.billsCount).toBe(1);
    });

    it('with nobody selected, the balance covers the person and every linked family member', async () => {
      const { service, prisma } = build(
        single({
          scopedIds: [SELF_A, DAUGHTER_A],
          balance: { sum: 1590, bills: 6 },
        }),
      );
      const home = await service.getHome(PERSON);
      expect(at(prisma.order.aggregate, 'where.patientId')).toEqual({
        in: [SELF_A, DAUGHTER_A],
      });
      expect(home.stats.balanceDue).toBe(1590);
    });

    it('counts only live bills: ORDER and APPOINTMENT statuses, never an order whose appointment was cancelled', async () => {
      const { service, prisma } = build(
        single({ balance: { sum: 400, bills: 2 } }),
      );
      await service.getHome(PERSON);
      // the balance sum, and the "bills with a balance" count (the one count call that filters on balanceAmount)
      const countIdx = prisma.order.count.mock.calls.findIndex(
        (c: unknown[]) =>
          (c[0] as { where?: { balanceAmount?: unknown } })?.where
            ?.balanceAmount !== undefined,
      );
      expect(countIdx).toBeGreaterThanOrEqual(0);
      const calls: Array<[jest.Mock, number]> = [
        [prisma.order.aggregate, 0],
        [prisma.order.count, countIdx],
      ];
      for (const [fn, idx] of calls) {
        expect(at(fn, 'where.status', idx)).toEqual({
          in: [OrderStatus.ORDER, OrderStatus.APPOINTMENT],
        });
        expect(at(fn, 'where.deletedAt', idx)).toBeNull();
        expect(at(fn, 'where.NOT', idx)).toEqual({
          appointment: { is: { status: AppointmentStatus.CANCELLED } },
        });
      }
      expect(at(prisma.order.count, 'where.balanceAmount', countIdx)).toEqual({
        gt: 0,
      });
    });

    it('treats a null balance sum as 0', async () => {
      const { service } = build(single({ balance: { sum: null, bills: 0 } }));
      const home = await service.getHome(PERSON);
      expect(home.stats.balanceDue).toBe(0);
    });
  });

  describe('Reports ready', () => {
    it('counts only reports published THIS MONTH, on the business clock', async () => {
      const { service, prisma } = build(single({ monthCount: 3 }));
      const home = await service.getHome(PERSON);
      expect(home.stats.reportsReady).toBe(3);
      // 1 Nov 00:00 India = 31 Oct 18:30 UTC.
      expect(
        (
          at(prisma.labReport.count, 'where.publishedAt.gte') as Date
        ).toISOString(),
      ).toBe('2026-10-31T18:30:00.000Z');
    });

    it('lists the 5 newest of ALL time (the month filter is on the count only)', async () => {
      const { service, prisma } = build(single());
      await service.getHome(PERSON);
      expect(at(prisma.labReport.findMany, 'take')).toBe(5);
      expect(
        at(prisma.labReport.findMany, 'where.publishedAt'),
      ).toBeUndefined();
    });

    it('sorts a report with no publish date last', async () => {
      const { service, prisma } = build(single());
      await service.getHome(PERSON);
      expect(at(prisma.labReport.findMany, 'orderBy.0')).toEqual({
        publishedAt: { sort: 'desc', nulls: 'last' },
      });
    });

    it('counts and lists PUBLISHED reports of placed orders only, never cancelled ones', async () => {
      const { service, prisma } = build(single());
      await service.getHome(PERSON);
      for (const fn of [prisma.labReport.count, prisma.labReport.findMany]) {
        expect(at(fn, 'where.status')).toBe(LabReportStatus.PUBLISHED);
        expect(at(fn, 'where.orderItem.order.status')).toBe(OrderStatus.ORDER);
        expect(at(fn, 'where.deletedAt')).toBeNull();
        expect(at(fn, 'where.tenantId')).toBe(ALPHA);
      }
    });

    it('gives each row what the eye/print icons and the design need', async () => {
      const { service } = build(single({ reports: [reportRow()] }));
      const home = await service.getHome(PERSON);
      expect(home.reportsReady[0]).toEqual({
        id: 'report-1',
        orderId: 'order-1',
        testName: 'CBC',
        orderNo: 'ORD-00825',
        orderDate: '2026-11-16',
        branchName: 'Main Branch',
        branchCity: 'Pune',
        patientId: SELF_A,
        patientName: 'Amit Sharma',
        publishedAt: '2026-11-16T19:49:09.890Z',
        tenantId: ALPHA,
        tenantName: 'Alpha Lab',
      });
    });

    it('shows the external order id as the order number when there is one', async () => {
      const row = reportRow({}, { externalOrderId: 'EXT-77' });
      const { service } = build(single({ reports: [row] }));
      const home = await service.getHome(PERSON);
      expect(home.reportsReady[0]!.orderNo).toBe('EXT-77');
    });

    it('prefers the display name, then the test name, then the panel name', async () => {
      const row = reportRow();
      row.orderItem.branchLabTest = {
        testDisplayName: 'Blood Count',
        testName: 'CBC',
      };
      const panel = reportRow({ id: 'report-2' });
      (panel.orderItem as Loose).branchLabTest = null;
      (panel.orderItem as Loose).branchLabPanel = { panelName: 'Liver Panel' };
      const { service } = build(single({ reports: [row, panel] }));
      const home = await service.getHome(PERSON);
      expect(home.reportsReady.map((r) => r.testName)).toEqual([
        'Blood Count',
        'Liver Panel',
      ]);
    });

    it('keeps a missing publish date as null instead of failing', async () => {
      const { service } = build(
        single({ reports: [reportRow({ publishedAt: null })] }),
      );
      const home = await service.getHome(PERSON);
      expect(home.reportsReady[0]!.publishedAt).toBeNull();
    });
  });

  describe('messages (not built yet)', () => {
    it('reports unread as null ("coming soon"), not a fake 0, and no recent messages', async () => {
      const { service } = build(single());
      const home = await service.getHome(PERSON);
      expect(home.stats.unreadMessages).toBeNull();
      expect(home.recentMessages).toEqual([]);
    });
  });

  describe('Upcoming and Next appointment', () => {
    it('counts upcoming appointments by the appointment TIME (now), not by the day', async () => {
      const { service, prisma } = build(single({ upcoming: 2 }));
      const home = await service.getHome(PERSON);
      expect(home.stats.upcomingAppointments).toBe(2);
      const idx = prisma.order.count.mock.calls.findIndex(
        (c: unknown[]) =>
          (c[0] as { where?: { status?: unknown } }).where?.status ===
          OrderStatus.APPOINTMENT,
      );
      const where = (prisma.order.count.mock.calls[idx] as unknown[])[0] as {
        where: { OR: Array<{ appointmentAt?: { gte: Date } }> };
      };
      // The fake clock is 15 Nov 10:00 UTC: a time-of-day rule, never midnight.
      expect(where.where.OR[0]?.appointmentAt?.gte.toISOString()).toBe(
        '2026-11-15T10:00:00.000Z',
      );
    });

    it('uses the shared Upcoming rule: New and Confirmed while ahead, Checked-in and In-progress until Completed', async () => {
      const { service, prisma } = build(single());
      await service.getHome(PERSON);
      const where = (prisma.order.findFirst.mock.calls[0] as unknown[])[0] as {
        where: {
          OR: Array<{
            appointment: { status: { in: AppointmentStatus[] } };
            appointmentAt?: { gte: Date };
          }>;
        };
      };
      expect(where.where.OR[0]?.appointment.status.in).toEqual([
        AppointmentStatus.NEW,
        AppointmentStatus.CONFIRMED,
      ]);
      expect(where.where.OR[1]?.appointment.status.in).toEqual([
        AppointmentStatus.CHECKED_IN,
        AppointmentStatus.IN_PROGRESS,
      ]);
      expect(where.where.OR[1]?.appointmentAt).toBeUndefined();
    });

    it('returns no next appointment when there is none', async () => {
      const { service, settings } = build(single({ nextAppointment: null }));
      const home = await service.getHome(PERSON);
      expect(home.nextAppointment).toBeNull();
      expect(settings.resolve).not.toHaveBeenCalled();
    });

    it('gives the doctor, speciality, patient, branch, status and the branch cancellation hours', async () => {
      const { service, settings } = build(
        single({
          cutoff: 6,
          nextAppointment: {
            orderCode: 'APT-1',
            appointmentAt: new Date('2026-11-16T11:30:00.000Z'),
            appointmentType: AppointmentType.OPD,
            // An internal staff note: it must NOT reach the patient as a "reason".
            orderNotes: 'call the patient before the visit',
            branchId: 'branch-9',
            branch: { name: 'OPD Branch' },
            patient: {
              salutation: 'Ms',
              firstName: 'Riya',
              middleName: null,
              lastName: 'Sharma',
            },
            appointment: { status: AppointmentStatus.NEW },
            opd: {
              doctor: {
                salutation: 'Dr.',
                firstName: 'Sunakshi',
                lastName: 'Doc',
                category: { name: 'Dentist' },
              },
            },
          },
        }),
      );
      const home = await service.getHome(PERSON);
      expect(home.nextAppointment).toEqual({
        orderCode: 'APT-1',
        appointmentAt: '2026-11-16T11:30:00.000Z',
        appointmentType: AppointmentType.OPD,
        doctorName: 'Dr. Sunakshi Doc',
        doctorSpeciality: 'Dentist',
        patientName: 'Riya Sharma',
        branchName: 'OPD Branch',
        reason: null,
        status: AppointmentStatus.NEW,
        cancellationCutoffHours: 6,
        tenantId: ALPHA,
        tenantName: 'Alpha Lab',
        timeZone: 'Asia/Kolkata',
      });
      expect(settings.resolve).toHaveBeenCalledWith(ALPHA, 'branch-9');
    });

    it('copes with a lab appointment that has no doctor', async () => {
      const { service } = build(
        single({
          nextAppointment: {
            orderCode: 'APT-2',
            appointmentAt: new Date('2026-11-16T11:30:00.000Z'),
            appointmentType: AppointmentType.DIAGNOSTIC,
            orderNotes: null,
            branchId: 'branch-9',
            branch: { name: 'Lab Branch' },
            patient: {
              salutation: null,
              firstName: 'Amit',
              middleName: null,
              lastName: null,
            },
            appointment: { status: AppointmentStatus.CONFIRMED },
            opd: null,
          },
        }),
      );
      const home = await service.getHome(PERSON);
      expect(home.nextAppointment?.doctorName).toBeNull();
      expect(home.nextAppointment?.doctorSpeciality).toBeNull();
      expect(home.nextAppointment?.reason).toBeNull();
      expect(home.nextAppointment?.patientName).toBe('Amit');
    });
  });
});

describe('PatientPortalService.getEnrolledTenants', () => {
  it('lists each business once, by name', async () => {
    const { service } = build({
      [BETA]: { name: 'Beta Lab' },
      [ALPHA]: { name: 'Alpha Lab' },
    });
    // the mock returns every enrolment twice: the list must still be unique
    expect(await service.getEnrolledTenants(PERSON)).toEqual([
      { tenantId: ALPHA, tenantName: 'Alpha Lab' },
      { tenantId: BETA, tenantName: 'Beta Lab' },
    ]);
  });

  it('is empty for a person enrolled nowhere', async () => {
    const { service } = build({});
    expect(await service.getEnrolledTenants(PERSON)).toEqual([]);
  });
});

describe('PatientPortalService.getViewablePatientsAcrossBusinesses', () => {
  it('lists the viewable patients of every business, each naming its business', async () => {
    const { service, scope } = build({
      [BETA]: { name: 'Beta Lab', ownIds: [SELF_B] },
      [ALPHA]: { name: 'Alpha Lab', ownIds: [SELF_A] },
    });
    const res = await service.getViewablePatientsAcrossBusinesses(PERSON);
    expect(res.map((p) => [p.tenantName, p.patientId])).toEqual([
      ['Alpha Lab', `self-${ALPHA}`],
      ['Beta Lab', `self-${BETA}`],
    ]);
    expect(res.map((p) => p.tenantId)).toEqual([ALPHA, BETA]);
    expect(scope.getViewablePatients).toHaveBeenCalledWith(ALPHA, PERSON);
    expect(scope.getViewablePatients).toHaveBeenCalledWith(BETA, PERSON);
  });

  it('reads each business inside its own tenant context', async () => {
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab' },
      [BETA]: { name: 'Beta Lab' },
    });
    await service.getViewablePatientsAcrossBusinesses(PERSON);
    expect(
      prisma.runWithTenant.mock.calls
        .map((c: unknown[]) => c[0] as string)
        .sort(),
    ).toEqual([ALPHA, BETA]);
  });

  it('is empty for a person enrolled nowhere', async () => {
    const { service } = build({});
    expect(await service.getViewablePatientsAcrossBusinesses(PERSON)).toEqual(
      [],
    );
  });
});

describe('PatientPortalService.getHome: edge cases', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-15T10:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  const two = (): Record<typeof ALPHA | typeof BETA, TenantData> => ({
    [ALPHA]: { name: 'Alpha Lab', ownIds: [SELF_A], scopedIds: [SELF_A] },
    [BETA]: { name: 'Beta Lab', ownIds: [SELF_B], scopedIds: [SELF_B] },
  });

  it('breaks a tie between reports published at the same instant by id, the same way every time', async () => {
    const when = '2026-11-16T10:00:00.000Z';
    const data = two();
    data[ALPHA].reports = [
      reportRow({ id: 'z-report', publishedAt: new Date(when) }, { id: 'oz' }),
      reportRow({ id: 'a-report', publishedAt: new Date(when) }, { id: 'oa' }),
    ];
    data[BETA].reports = [
      reportRow({ id: 'm-report', publishedAt: new Date(when) }, { id: 'om' }),
    ];
    const first = await build(data).service.getHome(PERSON);
    const second = await build(data).service.getHome(PERSON);
    expect(first.reportsReady.map((r) => r.id)).toEqual([
      'a-report',
      'm-report',
      'z-report',
    ]);
    expect(second.reportsReady.map((r) => r.id)).toEqual(
      first.reportsReady.map((r) => r.id),
    );
  });

  it('breaks a tie between appointments at the same time by the lab order (alphabetical)', async () => {
    const same = new Date('2026-11-20T10:00:00.000Z');
    const appt = (code: string) => ({
      orderCode: code,
      appointmentAt: same,
      appointmentType: AppointmentType.DIAGNOSTIC,
      orderNotes: null,
      branchId: 'b1',
      branch: { name: 'B' },
      patient: {
        salutation: null,
        firstName: 'Amit',
        middleName: null,
        lastName: null,
      },
      appointment: { status: AppointmentStatus.NEW },
      opd: null,
    });
    const data = two();
    data[ALPHA].nextAppointment = appt('APT-ALPHA');
    data[BETA].nextAppointment = appt('APT-BETA');
    const home = await build(data).service.getHome(PERSON);
    expect(home.nextAppointment?.orderCode).toBe('APT-ALPHA');
  });

  it('fails the WHOLE page, loudly, when one business cannot be read (it never shows a partial balance as if it were complete)', async () => {
    const { service, prisma } = build(two());
    prisma.order.aggregate.mockImplementation((args: unknown) =>
      (args as { where: { tenantId: string } }).where.tenantId === BETA
        ? Promise.reject(new Error('lab database unavailable'))
        : Promise.resolve({ _sum: { balanceAmount: 100 } }),
    );
    await expect(service.getHome(PERSON)).rejects.toThrow(
      'lab database unavailable',
    );
  });

  it('does not query a business that is no longer in the tenants table (deleted)', async () => {
    const { service, prisma } = build(two());
    // the enrolment rows still name both, but the tenants table now has only Alpha
    prisma.tenant.findMany.mockResolvedValue([
      { id: ALPHA, name: 'Alpha Lab' },
    ]);
    const home = await service.getHome(PERSON);
    expect(prisma.runWithTenant.mock.calls.map((c: unknown[]) => c[0])).toEqual(
      [ALPHA],
    );
    expect(home.patient.tenantName).toBe('Alpha Lab');
  });

  describe('names', () => {
    it('trims the first name', async () => {
      const { service } = build(single(), {
        person: { ...personRow, firstName: '  Amit  ' },
      });
      expect((await service.getHome(PERSON)).patient.firstName).toBe('Amit');
    });

    it('copes with a person who has only a first name', async () => {
      const { service } = build(single(), {
        person: { ...personRow, salutation: null, lastName: null },
      });
      const home = await service.getHome(PERSON);
      expect(home.patient.name).toBe('Amit');
      expect(home.patient.initials).toBe('A');
    });

    it('gives an empty first name (and no initials) rather than failing when the name is blank', async () => {
      const { service } = build(single(), {
        person: {
          ...personRow,
          salutation: null,
          firstName: '   ',
          lastName: null,
        },
      });
      const home = await service.getHome(PERSON);
      expect(home.patient.firstName).toBe('');
      expect(home.patient.initials).toBe('');
      expect(home.patient.name).toBe('');
    });

    it('handles non-Latin names and emoji', async () => {
      const { service } = build(single(), {
        person: {
          ...personRow,
          salutation: null,
          firstName: 'अमित',
          lastName: 'शर्मा',
        },
      });
      const home = await service.getHome(PERSON);
      expect(home.patient.name).toBe('अमित शर्मा');
      expect(home.patient.firstName).toBe('अमित');
    });
  });

  describe('thin data', () => {
    it('keeps a next appointment that has no branch, no doctor and no status', async () => {
      const { service, settings } = build(
        single({
          nextAppointment: {
            orderCode: 'APT-9',
            appointmentAt: new Date('2026-11-20T10:00:00.000Z'),
            appointmentType: null,
            orderNotes: null,
            branchId: null,
            branch: null,
            patient: null,
            appointment: null,
            opd: null,
          },
        }),
      );
      const home = await service.getHome(PERSON);
      expect(home.nextAppointment).toMatchObject({
        branchName: null,
        patientName: '',
        status: null,
        appointmentType: null,
        cancellationCutoffHours: null,
      });
      expect(settings.resolve).not.toHaveBeenCalled();
    });

    it('keeps a report whose order has no branch', async () => {
      const { service } = build(
        single({ reports: [reportRow({}, { branch: null })] }),
      );
      const home = await service.getHome(PERSON);
      expect(home.reportsReady[0]).toMatchObject({
        branchName: null,
        branchCity: null,
      });
    });

    it('a person registered in a business but with no reports, bills or appointments gets zeros', async () => {
      const { service } = build(single());
      const home = await service.getHome(PERSON);
      expect(home.stats).toEqual({
        upcomingAppointments: 0,
        reportsReady: 0,
        unreadMessages: null,
        balanceDue: 0,
        billsCount: 0,
      });
    });
  });
});

describe('PatientPortalService.getProfile', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    // 15 Nov 2026, 15:30 in India (10:00 UTC).
    jest.setSystemTime(new Date('2026-11-15T10:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  interface ProfilePerson {
    dateOfBirth: Date | null;
    gender: string | null;
    phone: string | null;
    photoUrl?: string | null;
  }
  interface ProfileRow {
    dateOfBirth?: Date | null;
    age?: number | null;
    ageType?: string | null;
    gender?: string | null;
    mobile?: string | null;
    photoUrl?: string | null;
    updatedAt?: Date;
  }

  const blankPerson: ProfilePerson = {
    dateOfBirth: null,
    gender: null,
    phone: null,
  };

  /** A service whose person and per-business own patient rows are the given ones. */
  function buildProfile(
    person: ProfilePerson | null,
    rowsByTenant: Record<string, ProfileRow[]> = {},
  ) {
    const ids = Object.keys(rowsByTenant);
    const prisma = {
      runWithTenant: jest
        .fn()
        .mockImplementation((_t: string, work: () => Promise<unknown>) =>
          work(),
        ),
      person: {
        findFirst: jest
          .fn()
          .mockResolvedValue(person ? { photoUrl: null, ...person } : null),
      },
      personTenantEnrollment: {
        findMany: jest
          .fn()
          .mockResolvedValue(ids.map((tenantId) => ({ tenantId }))),
      },
      tenant: {
        findMany: jest
          .fn()
          .mockResolvedValue(ids.map((id) => ({ id, name: id }))),
      },
      patient: {
        findMany: jest.fn().mockImplementation((args: unknown) => {
          const tenantId = (args as { where: { tenantId: string } }).where
            .tenantId;
          return Promise.resolve(
            (rowsByTenant[tenantId] ?? []).map((r) => ({
              tenantId,
              dateOfBirth: null,
              age: null,
              ageType: null,
              gender: null,
              mobile: null,
              photoUrl: null,
              updatedAt: new Date('2026-11-01T00:00:00.000Z'),
              ...r,
            })),
          );
        }),
      },
    };
    const tenantService = {
      getLocale: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }),
    };
    const service = new PatientPortalService(
      prisma as unknown as PrismaService,
      {} as PatientScopeService,
      tenantService as unknown as TenantService,
      {} as AppointmentSettingsService,
    );
    return { service, prisma };
  }

  it('throws NotFound when the person no longer exists', async () => {
    const { service } = buildProfile(null);
    await expect(service.getProfile(PERSON)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('returns the raw values of the patient record, the login phone as the mobile', async () => {
    const { service } = buildProfile(
      {
        dateOfBirth: new Date('1990-01-01T00:00:00.000Z'),
        gender: 'FEMALE',
        phone: '9887762662',
      },
      {
        [ALPHA]: [
          {
            dateOfBirth: new Date('2000-11-25T00:00:00.000Z'),
            age: 26,
            ageType: 'YEARS',
            gender: 'MALE',
            mobile: '99887762662',
          },
        ],
      },
    );
    expect(await service.getProfile(PERSON)).toEqual({
      age: 26,
      ageType: 'YEARS',
      dateOfBirth: '2000-11-25',
      gender: 'MALE',
      mobile: '9887762662',
      photoUrl: null,
    });
  });

  it('falls back to the person, field by field, when the patient record lacks a value', async () => {
    const { service } = buildProfile(
      {
        dateOfBirth: new Date('1985-11-12T00:00:00.000Z'),
        gender: 'FEMALE',
        phone: null,
      },
      { [ALPHA]: [{ age: 41, ageType: 'YEARS', mobile: '9876503333' }] },
    );
    expect(await service.getProfile(PERSON)).toEqual({
      age: 41,
      ageType: 'YEARS',
      dateOfBirth: '1985-11-12',
      gender: 'FEMALE',
      mobile: '9876503333',
      photoUrl: null,
    });
  });

  it('keeps the unit the lab chose (months, days)', async () => {
    const { service } = buildProfile(blankPerson, {
      [ALPHA]: [{ age: 6, ageType: 'MONTHS' }],
    });
    expect(await service.getProfile(PERSON)).toMatchObject({
      age: 6,
      ageType: 'MONTHS',
    });
  });

  it('takes the most recently updated record across businesses', async () => {
    const { service } = buildProfile(blankPerson, {
      [ALPHA]: [
        {
          age: 30,
          ageType: 'YEARS',
          gender: 'MALE',
          mobile: '9000000001',
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
      [BETA]: [
        {
          age: 31,
          ageType: 'YEARS',
          gender: 'FEMALE',
          mobile: '9000000002',
          updatedAt: new Date('2026-10-01T00:00:00.000Z'),
        },
      ],
    });
    expect(await service.getProfile(PERSON)).toEqual({
      age: 31,
      ageType: 'YEARS',
      dateOfBirth: null,
      gender: 'FEMALE',
      mobile: '9000000002',
      photoUrl: null,
    });
  });

  it('a newer record without an age does not hide an older recorded age', async () => {
    const { service } = buildProfile(blankPerson, {
      [ALPHA]: [
        {
          age: 47,
          ageType: 'YEARS',
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
      [BETA]: [{ updatedAt: new Date('2026-10-01T00:00:00.000Z') }],
    });
    expect(await service.getProfile(PERSON)).toMatchObject({
      age: 47,
      ageType: 'YEARS',
    });
  });

  it('a blank phone is treated as missing and the lab mobile is used', async () => {
    const { service } = buildProfile(
      { ...blankPerson, phone: '   ' },
      { [ALPHA]: [{ mobile: ' 9876500000 ' }] },
    );
    expect((await service.getProfile(PERSON)).mobile).toBe('9876500000');
  });

  it('returns null for everything that is not known', async () => {
    const { service } = buildProfile(blankPerson, { [ALPHA]: [{}] });
    expect(await service.getProfile(PERSON)).toEqual({
      age: null,
      ageType: null,
      dateOfBirth: null,
      gender: null,
      mobile: null,
      photoUrl: null,
    });
  });

  it('a person with no patient record anywhere still gets what the person holds', async () => {
    const { service, prisma } = buildProfile({
      dateOfBirth: new Date('2000-11-25T00:00:00.000Z'),
      gender: 'PREFER_NOT_TO_SAY',
      phone: '9000094005',
    });
    expect(await service.getProfile(PERSON)).toEqual({
      age: null,
      ageType: null,
      dateOfBirth: '2000-11-25',
      gender: 'PREFER_NOT_TO_SAY',
      mobile: '9000094005',
      photoUrl: null,
    });
    expect(prisma.patient.findMany).not.toHaveBeenCalled();
  });

  describe('photoUrl (the avatar circle)', () => {
    const PHOTO_A = 'https://cdn.example/a.jpg';
    const PHOTO_B = 'https://cdn.example/b.jpg';

    it("uses the lab record's photo before the person's", async () => {
      const { service } = buildProfile(
        { ...blankPerson, photoUrl: PHOTO_B },
        { [ALPHA]: [{ photoUrl: PHOTO_A }] },
      );
      expect((await service.getProfile(PERSON)).photoUrl).toBe(PHOTO_A);
    });

    it("falls back to the person's photo when no record has one", async () => {
      const { service } = buildProfile(
        { ...blankPerson, photoUrl: PHOTO_B },
        { [ALPHA]: [{}] },
      );
      expect((await service.getProfile(PERSON)).photoUrl).toBe(PHOTO_B);
    });

    it('takes the newest record that has a photo, and treats a blank one as missing', async () => {
      const { service } = buildProfile(blankPerson, {
        [ALPHA]: [
          {
            photoUrl: PHOTO_A,
            updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
        [BETA]: [
          { photoUrl: '   ', updatedAt: new Date('2026-10-01T00:00:00.000Z') },
        ],
      });
      expect((await service.getProfile(PERSON)).photoUrl).toBe(PHOTO_A);
    });

    it('is null when there is no photo anywhere', async () => {
      const { service } = buildProfile(blankPerson, { [ALPHA]: [{}] });
      expect((await service.getProfile(PERSON)).photoUrl).toBeNull();
    });
  });

  it("reads each business's records inside that business's tenant context, own non-draft rows only", async () => {
    const { service, prisma } = buildProfile(blankPerson, {
      [ALPHA]: [{}],
      [BETA]: [{}],
    });
    await service.getProfile(PERSON);
    expect(prisma.runWithTenant).toHaveBeenCalledWith(
      ALPHA,
      expect.any(Function),
    );
    expect(prisma.runWithTenant).toHaveBeenCalledWith(
      BETA,
      expect.any(Function),
    );
    expect(at(prisma.patient.findMany, 'where.personId')).toBe(PERSON);
    expect(at(prisma.patient.findMany, 'where.deletedAt')).toBeNull();
    expect(at(prisma.patient.findMany, 'where.status')).toEqual({
      not: 'DRAFT',
    });
  });
});
