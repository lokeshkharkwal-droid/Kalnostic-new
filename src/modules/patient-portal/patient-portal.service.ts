import { Injectable, Logger } from '@nestjs/common';
import {
  LabReportStatus,
  OrderStatus,
  Prisma,
  PatientStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { AppointmentSettingsService } from '../appointment-settings/appointment-settings.service';
import { TenantService } from '../tenant/tenant.service';
import type {
  PatientPortalBusiness,
  PatientPortalHome,
  PatientPortalNextAppointment,
  PatientPortalReport,
} from './entities/patient-home.entity';
import type { PatientViewablePatientInBusiness } from './entities/patient-lab-order.entity';
import type { PatientPortalProfile } from './entities/patient-profile.entity';
import { PatientScopeService } from './patient-scope.service';
import { firstNonBlank } from './patient-portal.util';
import { composePatientName } from './utils/compose-patient-name.util';
import {
  appointmentBaseWhere,
  appointmentTabWhere,
} from './utils/appointment-rules.util';
import { startOfMonthInZone } from './utils/zoned-date.util';

/** Order statuses that carry a real (billable) balance. */
const BILLABLE_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.ORDER,
  OrderStatus.APPOINTMENT,
];

const MAX_REPORTS = 5;

/** One business, as the portal names it. */
interface EnrolledTenant {
  tenantId: string;
  tenantName: string;
}

/** One business's slice of the home summary (before cross-business merge). */
interface TenantHomeSlice {
  upcoming: number;
  next: PatientPortalNextAppointment | null;
  /** `thisMonth` = reports published this calendar month on THIS business's clock. */
  reports: { thisMonth: number; items: PatientPortalReport[] };
  balance: { balanceDue: number; billsCount: number };
}

const EMPTY_SLICE: TenantHomeSlice = {
  upcoming: 0,
  next: null,
  reports: { thisMonth: 0, items: [] },
  balance: { balanceDue: 0, billsCount: 0 },
};

/**
 * Read-only data for the patient portal. **Person-scoped, cross-business.** The
 * portal no longer pins to a single selected tenant — a patient enrolled in more
 * than one business sees their records from EVERY business consolidated in one
 * view. For each enrolled tenant the reads run inside that tenant's RLS context
 * (`runWithTenant`) and still filter `{ tenantId, …, deletedAt: null }` (and the
 * person's own `patientId`), so isolation is enforced twice; results are merged
 * in the app layer. The home summary is best-effort — a thin/absent source
 * yields a zero/empty value rather than failing the whole page.
 */
@Injectable()
export class PatientPortalService {
  private readonly logger = new Logger(PatientPortalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PatientScopeService,
    private readonly tenantService: TenantService,
    private readonly appointmentSettings: AppointmentSettingsService,
  ) {}

  /**
   * The businesses (id + name) a person is enrolled in — the basis for every
   * cross-business aggregation in the portal. Read from the platform-level
   * (RLS-exempt) `person_tenant_enrollments` index joined to `tenants`, so no
   * tenant context is required.
   * @param personId the authenticated patient's platform person id
   */
  async getEnrolledTenants(personId: string): Promise<EnrolledTenant[]> {
    const enrolments = await this.prisma.personTenantEnrollment.findMany({
      where: { personId, deletedAt: null },
      select: { tenantId: true },
    });
    const tenantIds = [...new Set(enrolments.map((e) => e.tenantId))];
    if (tenantIds.length === 0) {
      return [];
    }
    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: tenantIds }, deletedAt: null },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return tenants.map((t) => ({ tenantId: t.id, tenantName: t.name }));
  }

  /**
   * Compose the patient-portal home summary: identity, the four stat tiles, the
   * next appointment, recent ready reports, and recent messages — **consolidated
   * across every business the person is enrolled in** (and, within each, every
   * branch). Identity comes from the platform `Person`; the stats aggregate each
   * tenant's slice (counts/balances summed, the single earliest next appointment,
   * the most-recent published reports across all businesses).
   *
   * **Whose records.** Inside each business the appointment and report parts
   * cover the person's own record(s) plus linked family members (the same scope
   * as the Lab Orders page), and `requestedPatientId` can narrow them to ONE of
   * those patients — it only ever intersects each business's scope, so a business
   * that patient does not belong to contributes nothing, and an id outside every
   * scope yields an empty summary. The balance tile is the person's OWN bills in
   * every business, whatever is selected: the Billing page covers own records
   * only, and the two must agree.
   *
   * @param personId the authenticated platform person (from the patient JWT)
   * @param requestedPatientId optional "Viewing" selection (one viewable patient)
   * @throws NotFoundException when the person no longer exists
   */
  async getHome(
    personId: string,
    requestedPatientId?: string,
  ): Promise<PatientPortalHome> {
    const person = await this.prisma.person.findFirst({
      where: { id: personId, deletedAt: null },
      select: {
        id: true,
        salutation: true,
        firstName: true,
        middleName: true,
        lastName: true,
        platformMrn: true,
        photoUrl: true,
      },
    });
    if (!person) {
      throw new NotFoundException('Patient', personId);
    }

    const tenants = await this.getEnrolledTenants(personId);
    const now = new Date();
    const slices = await Promise.all(
      tenants.map((t) =>
        this.getTenantHomeSlice(t, personId, requestedPatientId, now),
      ),
    );

    const upcomingAppointments = slices.reduce((s, r) => s + r.upcoming, 0);
    const reportsReadyThisMonth = slices.reduce(
      (s, r) => s + r.reports.thisMonth,
      0,
    );
    const balanceDue = slices.reduce((s, r) => s + r.balance.balanceDue, 0);
    const billsCount = slices.reduce((s, r) => s + r.balance.billsCount, 0);

    const nextAppointment =
      slices
        .map((r) => r.next)
        .filter((n): n is PatientPortalNextAppointment => n !== null)
        .sort((a, b) => this.apptTime(a) - this.apptTime(b))[0] ?? null;

    // The 5 newest of all time across every business; a report with no publish
    // date sorts last.
    const reportsReady = slices
      .flatMap((r) => r.reports.items)
      .sort(
        (a, b) =>
          this.publishedTime(b) - this.publishedTime(a) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, MAX_REPORTS);

    return {
      patient: {
        patientId: '',
        name: composePatientName(person, true),
        firstName: person.firstName.trim(),
        initials: this.initials(person.firstName, person.lastName),
        platformMrn: person.platformMrn,
        photoUrl: person.photoUrl ?? null,
        // No single active tenant any more — the view spans all businesses.
        tenantId: '',
        tenantName:
          tenants.length === 1
            ? (tenants[0]?.tenantName ?? '')
            : 'All businesses',
      },
      stats: {
        upcomingAppointments,
        reportsReady: reportsReadyThisMonth,
        unreadMessages: null, // no patient inbox model yet — shown as "coming soon".
        balanceDue,
        billsCount,
      },
      nextAppointment,
      reportsReady,
      recentMessages: [],
    };
  }

  /**
   * The raw age, gender and mobile number shown under the patient's name in the
   * portal sidebar. The screen formats them exactly like the staff Patient
   * Detail header ("26 Y / Male  9876543210"), so the values come in the same
   * order that page reads them: the person's own patient record (the most
   * recently updated one across the businesses they belong to) first, the
   * platform `Person` as the fallback. The mobile is the exception: the login
   * number (`Person.phone`) first, then the lab's record (user decision). Each
   * value is `null` when nothing is known. `photoUrl` feeds the avatar circle.
   * @param personId the authenticated platform person (from the patient JWT)
   * @throws NotFoundException when the person no longer exists
   */
  async getProfile(personId: string): Promise<PatientPortalProfile> {
    const person = await this.prisma.person.findFirst({
      where: { id: personId, deletedAt: null },
      select: { dateOfBirth: true, gender: true, phone: true, photoUrl: true },
    });
    if (!person) {
      throw new NotFoundException('Patient', personId);
    }

    const tenants = await this.getEnrolledTenants(personId);
    const rows = (
      await Promise.all(
        tenants.map((t) =>
          this.prisma.runWithTenant(t.tenantId, () =>
            this.prisma.patient.findMany({
              where: {
                tenantId: t.tenantId,
                personId,
                deletedAt: null,
                status: { not: PatientStatus.DRAFT },
              },
              select: {
                dateOfBirth: true,
                age: true,
                ageType: true,
                gender: true,
                mobile: true,
                photoUrl: true,
                updatedAt: true,
              },
            }),
          ),
        ),
      )
    )
      .flat()
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

    const withAge = rows.find((r) => r.age !== null);
    const dateOfBirth =
      rows.find((r) => r.dateOfBirth)?.dateOfBirth ?? person.dateOfBirth;

    return {
      age: withAge?.age ?? null,
      ageType: withAge?.ageType ?? null,
      // Date-only column (UTC midnight) → "YYYY-MM-DD", never shifted a day.
      dateOfBirth: dateOfBirth ? dateOfBirth.toISOString().slice(0, 10) : null,
      gender: rows.find((r) => r.gender)?.gender ?? person.gender ?? null,
      mobile:
        firstNonBlank(person.phone, ...rows.map((r) => r.mobile))?.trim() ??
        null,
      // Staff registration stores the photo on the lab's patient record.
      photoUrl:
        firstNonBlank(
          ...rows.map((r) => r.photoUrl),
          person.photoUrl,
        )?.trim() ?? null,
    };
  }

  /**
   * List the businesses (labs) this patient belongs to. Read from the
   * platform-level `person_tenant_enrollments` index joined to `tenants`.
   * @param personId the authenticated patient's person id
   */
  async getBusinesses(personId: string): Promise<PatientPortalBusiness[]> {
    const enrolments = await this.prisma.personTenantEnrollment.findMany({
      where: { personId, deletedAt: null },
      select: { tenantId: true },
    });
    const tenantIds = [...new Set(enrolments.map((e) => e.tenantId))];
    if (tenantIds.length === 0) {
      return [];
    }
    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: tenantIds }, deletedAt: null },
      select: {
        id: true,
        name: true,
        slug: true,
        shortName: true,
        logoUrl: true,
      },
      orderBy: { name: 'asc' },
    });
    return tenants.map((t) => ({
      tenantId: t.id,
      tenantName: t.name,
      tenantSlug: t.slug,
      shortName: t.shortName,
      logoUrl: t.logoUrl,
    }));
  }

  /**
   * The patients this person may view across EVERY business they belong to: in
   * each business their own record first, then the family members linked there
   * (family links belong to one business each). Feeds the "Viewing" dropdown; every
   * row says which business it lives in.
   * @param personId the authenticated patient's person id
   */
  async getViewablePatientsAcrossBusinesses(
    personId: string,
  ): Promise<PatientViewablePatientInBusiness[]> {
    const tenants = await this.getEnrolledTenants(personId);
    const perTenant = await Promise.all(
      tenants.map((t) =>
        this.prisma.runWithTenant(t.tenantId, async () => {
          const patients = await this.scope.getViewablePatients(
            t.tenantId,
            personId,
          );
          return patients.map((p) => ({
            ...p,
            tenantId: t.tenantId,
            tenantName: t.tenantName,
          }));
        }),
      ),
    );
    return perTenant.flat();
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /**
   * One business's home slice, read under that tenant's RLS context and scoped to
   * the person's patient record(s) (plus linked family for the appointment and
   * report parts) in it, across all branches. A person not actually registered in
   * the tenant yields an empty slice. "Today" and "this month" are measured on
   * THIS business's clock.
   */
  private getTenantHomeSlice(
    tenant: EnrolledTenant,
    personId: string,
    requestedPatientId: string | undefined,
    now: Date,
  ): Promise<TenantHomeSlice> {
    const { tenantId } = tenant;
    return this.prisma.runWithTenant(tenantId, async () => {
      const ownRows = await this.prisma.patient.findMany({
        where: {
          tenantId,
          personId,
          deletedAt: null,
          status: { not: PatientStatus.DRAFT },
        },
        select: { id: true },
      });
      const ownIds = ownRows.map((p) => p.id);
      if (ownIds.length === 0) {
        return EMPTY_SLICE;
      }
      const [scopedIds, locale] = await Promise.all([
        this.scope.resolveScopedPatientIds(
          tenantId,
          personId,
          requestedPatientId,
        ),
        this.tenantService.getLocale(tenantId),
      ]);
      const [upcoming, next, reports, balance] = await Promise.all([
        this.countUpcomingAppointments(tenantId, scopedIds, now),
        this.findNextAppointment(tenant, scopedIds, now, locale.timezone),
        this.findReadyReports(
          tenant,
          scopedIds,
          startOfMonthInZone(now, locale.timezone),
        ),
        this.computeBalance(tenantId, scopedIds),
      ]);
      return { upcoming, next, reports, balance };
    });
  }

  /** Sort key for the earliest upcoming appointment (nulls sort last). */
  private apptTime(a: PatientPortalNextAppointment): number {
    return a.appointmentAt ? new Date(a.appointmentAt).getTime() : Infinity;
  }

  /** Sort key for the most-recently published report (nulls sort last). */
  private publishedTime(r: PatientPortalReport): number {
    return r.publishedAt ? new Date(r.publishedAt).getTime() : 0;
  }

  /**
   * Count the patients' upcoming appointments (the same rule as the Appointments
   * page's Upcoming tab), across every branch (filtered by patient ids, not by branch).
   * @param now the current instant
   */
  private countUpcomingAppointments(
    tenantId: string,
    patientIds: string[],
    now: Date,
  ): Promise<number> {
    return this.prisma.order.count({
      where: {
        ...appointmentBaseWhere(tenantId, patientIds),
        ...appointmentTabWhere('upcoming', now),
      },
    });
  }

  /**
   * The business's next upcoming appointment (across its branches) with doctor,
   * speciality, patient and branch. The branch name is shown for context only —
   * it never filters.
   * @param now the current instant (upcoming = by appointment time, not by day)
   * @param timeZone the business's clock, handed to the screen
   */
  private async findNextAppointment(
    tenant: EnrolledTenant,
    patientIds: string[],
    now: Date,
    timeZone: string,
  ): Promise<PatientPortalNextAppointment | null> {
    const { tenantId } = tenant;
    const order = await this.prisma.order.findFirst({
      where: {
        ...appointmentBaseWhere(tenantId, patientIds),
        ...appointmentTabWhere('upcoming', now),
      },
      orderBy: { appointmentAt: 'asc' },
      select: {
        orderCode: true,
        appointmentAt: true,
        appointmentType: true,
        branchId: true,
        branch: { select: { name: true } },
        patient: {
          select: {
            salutation: true,
            firstName: true,
            middleName: true,
            lastName: true,
          },
        },
        appointment: { select: { status: true } },
        opd: {
          select: {
            doctor: {
              select: {
                salutation: true,
                firstName: true,
                lastName: true,
                category: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    if (!order) {
      return null;
    }
    const doc = order.opd?.doctor;
    const doctorName = doc
      ? [doc.salutation, doc.firstName, doc.lastName]
          .filter((p): p is string => !!p && p.trim().length > 0)
          .join(' ')
      : null;
    const settings = order.branchId
      ? await this.appointmentSettings.resolve(tenantId, order.branchId)
      : null;
    return {
      orderCode: order.orderCode,
      appointmentAt: order.appointmentAt?.toISOString() ?? null,
      appointmentType: order.appointmentType,
      doctorName,
      doctorSpeciality: doc?.category?.name ?? null,
      patientName: order.patient ? composePatientName(order.patient) : '',
      branchName: order.branch?.name ?? null,
      // Always null for now: the order's staff notes are internal and must never be shown
      // to a patient as a "reason". Where the real reason for visit is stored is still undecided.
      reason: null,
      status: order.appointment?.status ?? null,
      cancellationCutoffHours: settings?.cancellationCutoffHours ?? null,
      tenantId,
      tenantName: tenant.tenantName,
      timeZone,
    };
  }

  /**
   * The patients' published reports in one business: the number published THIS
   * MONTH (the tile) and the 5 newest of all time (the list), across its branches.
   * Reports on a cancelled order are left out — the PDF route refuses them, so an
   * icon that leads to an error must not be offered. A report with no publish
   * date sorts last.
   * @param startOfMonth midnight on the 1st of this month on the business's clock
   */
  private async findReadyReports(
    tenant: EnrolledTenant,
    patientIds: string[],
    startOfMonth: Date,
  ): Promise<{ thisMonth: number; items: PatientPortalReport[] }> {
    const { tenantId } = tenant;
    const where: Prisma.LabReportWhereInput = {
      tenantId,
      deletedAt: null,
      status: LabReportStatus.PUBLISHED,
      orderItem: {
        order: {
          patientId: { in: patientIds },
          tenantId,
          deletedAt: null,
          status: OrderStatus.ORDER,
        },
      },
    };
    const [thisMonth, rows] = await Promise.all([
      this.prisma.labReport.count({
        where: { ...where, publishedAt: { gte: startOfMonth } },
      }),
      this.prisma.labReport.findMany({
        where,
        orderBy: [
          { publishedAt: { sort: 'desc', nulls: 'last' } },
          { id: 'asc' },
        ],
        take: MAX_REPORTS,
        select: {
          id: true,
          publishedAt: true,
          orderItem: {
            select: {
              branchLabTest: {
                select: { testDisplayName: true, testName: true },
              },
              branchLabPanel: { select: { panelName: true } },
              order: {
                select: {
                  id: true,
                  orderCode: true,
                  externalOrderId: true,
                  orderDate: true,
                  patientId: true,
                  branch: { select: { name: true, city: true } },
                  patient: {
                    select: {
                      salutation: true,
                      firstName: true,
                      middleName: true,
                      lastName: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);
    const items: PatientPortalReport[] = rows.map((r) => {
      const order = r.orderItem?.order;
      return {
        id: r.id,
        orderId: order?.id ?? '',
        testName:
          r.orderItem?.branchLabTest?.testDisplayName ??
          r.orderItem?.branchLabTest?.testName ??
          r.orderItem?.branchLabPanel?.panelName ??
          'Report',
        orderNo: order ? (order.externalOrderId ?? order.orderCode) : null,
        orderDate: order?.orderDate?.toISOString().slice(0, 10) ?? null,
        branchName: order?.branch?.name ?? null,
        branchCity: order?.branch?.city ?? null,
        patientId: order?.patientId ?? '',
        patientName: order?.patient ? composePatientName(order.patient) : '',
        publishedAt: r.publishedAt?.toISOString() ?? null,
        tenantId,
        tenantName: tenant.tenantName,
      };
    });
    return { thisMonth, items };
  }

  /**
   * Total outstanding balance (whole rupees) + the number of bills with a due,
   * summed across every branch of the tenant, for the given patient ids.
   */
  private async computeBalance(
    tenantId: string,
    patientIds: string[],
  ): Promise<{ balanceDue: number; billsCount: number }> {
    const where: Prisma.OrderWhereInput = {
      tenantId,
      patientId: { in: patientIds },
      deletedAt: null,
      status: { in: BILLABLE_ORDER_STATUSES },
      // A cancelled appointment keeps the order status APPOINTMENT: it owes nothing.
      NOT: { appointment: { is: { status: 'CANCELLED' } } },
    };
    const [sum, billsCount] = await Promise.all([
      this.prisma.order.aggregate({
        where,
        _sum: { balanceAmount: true },
      }),
      this.prisma.order.count({
        where: { ...where, balanceAmount: { gt: 0 } },
      }),
    ]);
    return { balanceDue: sum._sum.balanceAmount ?? 0, billsCount };
  }

  /** Uppercase initials from first/last name for the avatar. */
  private initials(firstName: string, lastName: string | null): string {
    const a = firstName.trim().charAt(0);
    const b = (lastName ?? '').trim().charAt(0);
    return `${a}${b}`.toUpperCase() || a.toUpperCase();
  }
}
