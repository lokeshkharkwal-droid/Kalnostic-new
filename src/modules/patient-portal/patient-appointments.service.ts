import { Injectable } from '@nestjs/common';
import {
  AppointmentStatus,
  OpdVisitType,
  Prisma,
  PatientStatus,
} from '@prisma/client';
import type { PaginatedResult } from '../../common/dto/response.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { AppointmentSettingsService } from '../appointment-settings/appointment-settings.service';
import { TenantService } from '../tenant/tenant.service';
import type {
  ListPatientAppointmentsQueryDto,
  PatientAppointmentFiltersDto,
} from './dto/list-patient-appointments-query.dto';
import type {
  PatientAppointmentListItem,
  PatientAppointmentTabCounts,
  PatientAppointmentVisit,
} from './entities/patient-appointment.entity';
import { PatientPortalService } from './patient-portal.service';
import { PatientScopeService } from './patient-scope.service';
import {
  appointmentBaseWhere,
  appointmentTabWhere,
  isAscendingTab,
  type PatientAppointmentTab,
} from './utils/appointment-rules.util';
import { composePatientName } from './utils/compose-patient-name.util';
import { escapeLike } from './utils/query-input.util';

const DEFAULT_LIMIT = 10;

const LIST_SELECT = {
  id: true,
  patientId: true,
  appointmentAt: true,
  appointmentType: true,
  branchId: true,
  netAmount: true,
  paidAmount: true,
  balanceAmount: true,
  branch: { select: { name: true } },
  patient: {
    select: {
      salutation: true,
      firstName: true,
      middleName: true,
      lastName: true,
    },
  },
  appointment: {
    select: { status: true, code: true, externalAppointmentId: true },
  },
  diagnostics: { select: { isHomeVisit: true } },
  opd: {
    select: {
      visitType: true,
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
} satisfies Prisma.OrderSelect;

type AppointmentRow = Prisma.OrderGetPayload<{ select: typeof LIST_SELECT }>;

/** One business, as the portal names it. */
interface TenantRef {
  tenantId: string;
  tenantName: string;
}

/** One business's page of rows, before the cross-business merge. */
interface TenantRows {
  count: number;
  rows: PatientAppointmentListItem[];
}

/**
 * Read-only appointments for the patient portal, across every business the
 * person belongs to. An appointment is an order with `status = APPOINTMENT`; its
 * lifecycle lives on the linked `Appointment`. Who may be seen is exactly the same
 * scope as Home and Lab Orders (the person's own record plus linked family, per
 * business), and which tab an appointment belongs to comes from the one shared
 * rule in `appointment-rules.util.ts`.
 */
@Injectable()
export class PatientAppointmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly portal: PatientPortalService,
    private readonly scope: PatientScopeService,
    private readonly tenantService: TenantService,
    private readonly appointmentSettings: AppointmentSettingsService,
  ) {}

  /**
   * One page of the person's appointments across every business, soonest first
   * (History is newest first).
   * @param personId the authenticated platform person (from the patient JWT)
   * @param query tab, filters and paging
   * @param now the current instant (a parameter so tests can fix it)
   */
  async listAcrossBusinesses(
    personId: string,
    query: ListPatientAppointmentsQueryDto,
    now: Date = new Date(),
  ): Promise<PaginatedResult<PatientAppointmentListItem>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const tab: PatientAppointmentTab = query.tab ?? 'upcoming';
    const tenants = await this.tenantsFor(personId, query.tenantId);
    if (tenants.length === 0) {
      return { data: [], total: 0, page, limit };
    }

    const windowSize = page * limit;
    const perTenant = await Promise.all(
      tenants.map((t) =>
        this.prisma.runWithTenant(t.tenantId, async () =>
          this.listInTenant(t, personId, query, tab, windowSize, now),
        ),
      ),
    );

    const sign = isAscendingTab(tab) ? 1 : -1;
    const merged = perTenant
      .flatMap((r) => r.rows)
      .sort(
        (a, b) =>
          (a.appointmentAt ?? '').localeCompare(b.appointmentAt ?? '') * sign ||
          a.tenantName.localeCompare(b.tenantName) ||
          a.orderId.localeCompare(b.orderId),
      );
    const start = (page - 1) * limit;
    return {
      data: merged.slice(start, start + limit),
      total: perTenant.reduce((sum, r) => sum + r.count, 0),
      page,
      limit,
    };
  }

  /**
   * How many appointments each tab would show, with the same family, business,
   * type, visit and search filters (the tab and status are ignored).
   */
  async countsAcrossBusinesses(
    personId: string,
    filters: PatientAppointmentFiltersDto,
    now: Date = new Date(),
  ): Promise<PatientAppointmentTabCounts> {
    const tenants = await this.tenantsFor(personId, filters.tenantId);
    const perTenant = await Promise.all(
      tenants.map((t) =>
        this.prisma.runWithTenant(t.tenantId, async () => {
          const ids = await this.scope.resolveScopedPatientIds(
            t.tenantId,
            personId,
            filters.patientId,
          );
          if (ids.length === 0) {
            return { upcoming: 0, tentative: 0, confirmed: 0, history: 0 };
          }
          const where = (tab: PatientAppointmentTab) =>
            this.buildWhere(t.tenantId, ids, filters, tab, undefined, now);
          const [upcoming, tentative, confirmed, history] = await Promise.all([
            this.prisma.order.count({ where: where('upcoming') }),
            this.prisma.order.count({ where: where('tentative') }),
            this.prisma.order.count({ where: where('confirmed') }),
            this.prisma.order.count({ where: where('history') }),
          ]);
          return { upcoming, tentative, confirmed, history };
        }),
      ),
    );
    return perTenant.reduce(
      (sum, c) => ({
        upcoming: sum.upcoming + c.upcoming,
        tentative: sum.tentative + c.tentative,
        confirmed: sum.confirmed + c.confirmed,
        history: sum.history + c.history,
      }),
      { upcoming: 0, tentative: 0, confirmed: 0, history: 0 },
    );
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /** The businesses to read: the enrolled ones, narrowed to the one asked for. */
  private async tenantsFor(
    personId: string,
    tenantId?: string,
  ): Promise<TenantRef[]> {
    const enrolled = await this.portal.getEnrolledTenants(personId);
    return tenantId
      ? enrolled.filter((t) => t.tenantId === tenantId)
      : enrolled;
  }

  /** One business's rows (soonest window) and its total, inside that business's RLS scope. */
  private async listInTenant(
    tenant: TenantRef,
    personId: string,
    query: ListPatientAppointmentsQueryDto,
    tab: PatientAppointmentTab,
    windowSize: number,
    now: Date,
  ): Promise<TenantRows> {
    const { tenantId } = tenant;
    const ids = await this.scope.resolveScopedPatientIds(
      tenantId,
      personId,
      query.patientId,
    );
    if (ids.length === 0) {
      return { count: 0, rows: [] };
    }
    const own = await this.ownPatientIds(tenantId, personId);
    const where = this.buildWhere(tenantId, ids, query, tab, query.status, now);
    const direction = isAscendingTab(tab) ? 'asc' : 'desc';
    const [count, rows, locale] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: [{ appointmentAt: direction }, { id: 'asc' }],
        take: windowSize,
        select: LIST_SELECT,
      }),
      this.tenantService.getLocale(tenantId),
    ]);
    const cutoffByBranch = await this.cutoffs(tenantId, rows);
    return {
      count,
      rows: rows.map((r) =>
        this.toListItem(r, tenant, locale.timezone, own, cutoffByBranch),
      ),
    };
  }

  /** The person's own patient ids in a business (to tell "you" from a family member). */
  private async ownPatientIds(
    tenantId: string,
    personId: string,
  ): Promise<Set<string>> {
    const rows = await this.prisma.patient.findMany({
      where: {
        tenantId,
        personId,
        deletedAt: null,
        status: { not: PatientStatus.DRAFT },
      },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /** Each row's branch cancellation cut-off, resolved once per branch. */
  private async cutoffs(
    tenantId: string,
    rows: AppointmentRow[],
  ): Promise<Map<string, number | null>> {
    const branchIds = [
      ...new Set(rows.map((r) => r.branchId).filter((b): b is string => !!b)),
    ];
    const entries = await Promise.all(
      branchIds.map(async (branchId) => {
        const settings = await this.appointmentSettings.resolve(
          tenantId,
          branchId,
        );
        return [branchId, settings?.cancellationCutoffHours ?? null] as const;
      }),
    );
    return new Map(entries);
  }

  /** The full Order filter for a tab plus the shared filters. */
  private buildWhere(
    tenantId: string,
    patientIds: string[],
    filters: PatientAppointmentFiltersDto,
    tab: PatientAppointmentTab,
    status: ListPatientAppointmentsQueryDto['status'],
    now: Date,
  ): Prisma.OrderWhereInput {
    const and: Prisma.OrderWhereInput[] = [appointmentTabWhere(tab, now)];
    if (status) {
      and.push({ appointment: { status } });
    }
    if (filters.type) {
      and.push({ appointmentType: filters.type });
    }
    if (filters.visit) {
      and.push(this.visitWhere(filters.visit));
    }
    if (filters.search) {
      and.push(this.searchWhere(filters.search));
    }
    return { ...appointmentBaseWhere(tenantId, patientIds), AND: and };
  }

  /** The "Consultation type" filter. Home and teleconsultation are explicit; clinic is "neither". */
  private visitWhere(
    visit: NonNullable<PatientAppointmentFiltersDto['visit']>,
  ): Prisma.OrderWhereInput {
    const home: Prisma.OrderWhereInput = {
      OR: [
        { diagnostics: { isHomeVisit: true } },
        { opd: { visitType: OpdVisitType.HOME_VISIT } },
      ],
    };
    const tele: Prisma.OrderWhereInput = {
      opd: { visitType: OpdVisitType.TELECONSULTATION },
    };
    if (visit === 'HOME') return home;
    if (visit === 'TELECONSULTATION') return tele;
    return { NOT: { OR: [home, tele] } };
  }

  /** Literal text search over code, patient, doctor and branch. */
  private searchWhere(search: string): Prisma.OrderWhereInput {
    const contains = {
      contains: escapeLike(search),
      mode: 'insensitive',
    } as const;
    return {
      OR: [
        { appointment: { code: contains } },
        { appointment: { externalAppointmentId: contains } },
        { patient: { firstName: contains } },
        { patient: { lastName: contains } },
        { opd: { doctor: { firstName: contains } } },
        { opd: { doctor: { lastName: contains } } },
        { branch: { name: contains } },
      ],
    };
  }

  /** The visit label from the lab or OPD section. */
  private visitOf(row: AppointmentRow): PatientAppointmentVisit {
    if (row.diagnostics?.isHomeVisit) return 'HOME';
    if (row.opd?.visitType === OpdVisitType.HOME_VISIT) return 'HOME';
    if (row.opd?.visitType === OpdVisitType.TELECONSULTATION) {
      return 'TELECONSULTATION';
    }
    return 'CLINIC';
  }

  /** Map one order row to what the screen shows. */
  private toListItem(
    row: AppointmentRow,
    tenant: TenantRef,
    timeZone: string,
    own: Set<string>,
    cutoffByBranch: Map<string, number | null>,
  ): PatientAppointmentListItem {
    const doc = row.opd?.doctor;
    const doctorName = doc
      ? [doc.salutation, doc.firstName, doc.lastName]
          .filter((p): p is string => !!p && p.trim().length > 0)
          .join(' ')
      : null;
    return {
      orderId: row.id,
      code:
        row.appointment?.externalAppointmentId ?? row.appointment?.code ?? '',
      appointmentAt: row.appointmentAt?.toISOString() ?? null,
      status: row.appointment?.status ?? null,
      appointmentType: row.appointmentType,
      patientId: row.patientId,
      patientName: row.patient ? composePatientName(row.patient) : '',
      isSelf: own.has(row.patientId),
      doctorName,
      doctorSpeciality: doc?.category?.name ?? null,
      branchName: row.branch?.name ?? null,
      visit: this.visitOf(row),
      paidAmount: row.paidAmount,
      netAmount: row.netAmount,
      // A cancelled appointment owes nothing (its order keeps status APPOINTMENT and the old balance).
      balanceAmount:
        row.appointment?.status === AppointmentStatus.CANCELLED
          ? 0
          : row.balanceAmount,
      reason: null,
      cancellationCutoffHours: row.branchId
        ? (cutoffByBranch.get(row.branchId) ?? null)
        : null,
      tenantId: tenant.tenantId,
      tenantName: tenant.tenantName,
      timeZone,
    };
  }
}
