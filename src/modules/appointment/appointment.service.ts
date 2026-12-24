import { Injectable } from '@nestjs/common';
import {
  Appointment,
  AppointmentStatus,
  AppointmentStatusHistory,
  ExternalIdFormat,
  ExternalIdPurpose,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SlotReservationService } from '../phlebotomist-schedule/slot-reservation.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { RegistrationSettingsService } from '../registration-settings/registration-settings.service';
import { AppointmentPaymentRequiredException } from '../order/exceptions/order.exceptions';
import { PaginatedResult, paginated } from '../../common/dto/response.dto';
import { assertAppointmentCancelAllowedInTx } from '../order/utils/appointment-cancel-guard.util';
import { CreateAppointmentDto } from './dto/create-appointment.dto';
import { UpdateAppointmentStatusDto } from './dto/update-appointment-status.dto';
import { ListAppointmentsDto } from './dto/list-appointments.dto';
import {
  APPOINTMENT_INCLUDE,
  AppointmentWithHistory,
} from './entities/appointment.entity';
import {
  AppointmentCodeConflictException,
  AppointmentNotFoundException,
  AppointmentUseCheckinScreenException,
} from './exceptions/appointment.exceptions';

/** Appointment statuses that can only be reached after a real check-in; `CHECKED_IN` may be set again from them (Revert). */
const POST_CHECKIN_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.CHECKED_IN,
  AppointmentStatus.IN_PROGRESS,
  AppointmentStatus.COMPLETED,
];

/**
 * Appointment status tracking. Tenant-scoped (RLS) + branch-level
 * (CLAUDE.md §4.5/§4.7). An appointment holds the CURRENT status; every change
 * is appended to `AppointmentStatusHistory` in the same transaction so the full
 * lifecycle history is preserved. `tenantId`/`branchId` come from the request
 * context; `code` (`APT-00001`…) is system-generated from
 * `Tenant.appointmentCounter`. Reads always filter `{ tenantId, deletedAt: null }`.
 */
@Injectable()
export class AppointmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slotReservation: SlotReservationService,
    private readonly externalIdService: ExternalIdService,
    private readonly registrationSettingsService: RegistrationSettingsService,
  ) {}

  /**
   * Resolve the home-visit slot reservation held by an appointment's linked order,
   * or null when it is not a capacity-consuming home-visit booking. Mirrors the
   * occupancy derivation: reservation time is `collectionAt ?? appointmentAt`.
   */
  private homeVisitReservation(
    branchId: string | null,
    d:
      | {
          isHomeVisit?: boolean | null;
          phlebotomistId?: string | null;
          collectionAt?: Date | null;
          appointmentAt?: Date | null;
        }
      | null
      | undefined,
  ): { branchId: string; phlebotomistId: string; at: Date } | null {
    if (!branchId || !d?.isHomeVisit || !d.phlebotomistId) return null;
    const when = d.collectionAt ?? d.appointmentAt;
    if (!when) return null;
    return { branchId, phlebotomistId: d.phlebotomistId, at: new Date(when) };
  }

  /**
   * Create an appointment and record its initial status in the history log.
   * Generates a per-tenant sequential `code`; the whole write runs in one
   * `withTenant` transaction.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile; may be null)
   * @param personId acting person id (from JWT) — recorded as created/updated by
   * @param dto validated payload
   * @returns the created appointment with its history
   * @throws AppointmentCodeConflictException on a counter race (retryable)
   */
  async create(
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    dto: CreateAppointmentDto,
  ): Promise<AppointmentWithHistory> {
    let createdId: string;
    try {
      createdId = await this.prisma.withTenant(tenantId, (tx) =>
        this.createInTx(tx, tenantId, branchId, personId, dto),
      );
    } catch (e) {
      this.rethrowConflict(e);
      throw e;
    }
    return this.findById(createdId, tenantId, null);
  }

  /**
   * Create an appointment + its initial status-history row inside an existing
   * transaction, returning the new appointment id. Lets another module (the
   * order module) create a linked appointment atomically within its own
   * `withTenant` transaction — avoids nesting a second `withTenant`.
   * @param tx active Prisma transaction client (already tenant-scoped)
   * @param tenantId tenant scope
   * @param branchId active branch (may be null)
   * @param personId acting person id (created/updated/changed by)
   * @param dto validated payload (initial status defaults to `NEW`)
   * @returns the created appointment's id
   */
  async createInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    dto: CreateAppointmentDto,
  ): Promise<string> {
    const status = dto.status ?? AppointmentStatus.NEW;
    const tenant = await tx.tenant.update({
      where: { id: tenantId },
      data: { appointmentCounter: { increment: 1 } },
      select: { appointmentCounter: true },
    });
    const code = `APT-${String(tenant.appointmentCounter).padStart(5, '0')}`;
    const externalAppointmentId = await this.generateExternalAppointmentId(
      tx,
      tenantId,
      branchId,
    );
    const appointment = await tx.appointment.create({
      data: {
        tenantId,
        branchId,
        code,
        externalAppointmentId,
        appointmentType: dto.appointmentType,
        status,
        createdBy: personId,
        updatedBy: personId,
        statusHistory: {
          create: {
            tenantId,
            branchId,
            status,
            notes: dto.notes ?? null,
            changedBy: personId,
          },
        },
      },
    });
    return appointment.id;
  }

  /**
   * Transition an appointment's status inside an existing (already tenant-scoped)
   * transaction: patch the current `status` and append a history row atomically.
   * Lets other modules drive the lifecycle within their own `withTenant`
   * transaction — the order module on Check-In (→ CHECKED_IN) and accession on
   * first sample collection (→ IN_PROGRESS). Does NOT manage slot reservations
   * (irrelevant to these transitions); `updateStatus` layers that on top.
   * @param tx active Prisma transaction client (already tenant-scoped)
   * @param tenantId tenant scope
   * @param branchId branch for the history row (may be null)
   * @param appointmentId the appointment to transition
   * @param personId acting person id (updated/changed by)
   * @param status the new status
   * @param notes optional history note
   */
  async transitionStatusInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    appointmentId: string,
    personId: string | null,
    status: AppointmentStatus,
    notes?: string,
  ): Promise<void> {
    await tx.appointment.update({
      where: { id: appointmentId },
      data: { status, updatedBy: personId },
    });
    await tx.appointmentStatusHistory.create({
      data: {
        tenantId,
        branchId,
        appointmentId,
        status,
        notes: notes ?? null,
        changedBy: personId,
      },
    });
    // Stamp the linked order's check-in time on the FIRST check-in only (guarded
    // by `checkedInAt: null`, so it is idempotent and a re-check-in / later edit
    // never moves it). The Billings screen reads this as the bill/appointment
    // date — a checked-in appointment "behaves like an order" from this moment,
    // so its billing date is when it was checked in, not when it was created.
    // Covers both check-in paths (OrderService.update `dto.checkIn` and the
    // direct PATCH /appointments/:id/status), which both route through here.
    if (status === AppointmentStatus.CHECKED_IN) {
      await tx.order.updateMany({
        where: { appointmentId, tenantId, deletedAt: null, checkedInAt: null },
        data: { checkedInAt: new Date() },
      });
    }
  }

  /**
   * Conditionally complete an appointment inside an existing (already
   * tenant-scoped) transaction: transition CHECKED_IN / IN_PROGRESS → COMPLETED
   * and append a history row, but ONLY when it is still in one of those active
   * states. The guard is a conditional `updateMany` keyed on the current status,
   * so concurrent callers (e.g. the last two reports of an order publishing at
   * once) can't double-complete or stack duplicate history rows: exactly one
   * caller sees `count === 1` and writes history, the rest no-op. Lets the
   * lab-report module close out an appointment once every report for its order
   * is published (CLAUDE.md rule #3 — injected via DI, never imported).
   * @param tx active Prisma transaction client (already tenant-scoped)
   * @param tenantId tenant scope
   * @param branchId branch for the history row (may be null)
   * @param appointmentId the appointment to complete
   * @param personId acting person id (updated/changed by)
   * @param notes optional history note
   * @returns true when this call performed the transition, false otherwise
   */
  async completeIfAllDoneInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    appointmentId: string,
    personId: string | null,
    notes?: string,
  ): Promise<boolean> {
    const res = await tx.appointment.updateMany({
      where: {
        id: appointmentId,
        tenantId,
        deletedAt: null,
        status: {
          in: [AppointmentStatus.CHECKED_IN, AppointmentStatus.IN_PROGRESS],
        },
      },
      data: { status: AppointmentStatus.COMPLETED, updatedBy: personId },
    });
    if (res.count === 0) return false;
    await tx.appointmentStatusHistory.create({
      data: {
        tenantId,
        branchId,
        appointmentId,
        status: AppointmentStatus.COMPLETED,
        notes: notes ?? null,
        changedBy: personId,
      },
    });
    return true;
  }

  /**
   * Mint the external appointment id ("APT" + configured auto-increment format)
   * inside the current transaction, atomically with the appointment. Reads the
   * branch's `Appointment` format straight from the settings row (no upsert, so
   * it stays inside `tx`); returns null when there is no branch or the format is
   * NONE.
   */
  private async generateExternalAppointmentId(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
  ): Promise<string | null> {
    if (!branchId) return null;
    const settings = await tx.registrationSetting.findUnique({
      where: { tenantId_branchId: { tenantId, branchId } },
      select: { Appointment_AutoIncrementExternalAppointmentIdFormat: true },
    });
    const format =
      settings?.Appointment_AutoIncrementExternalAppointmentIdFormat ??
      ExternalIdFormat.NONE;
    if (format === ExternalIdFormat.NONE) return null;
    const branch = await tx.branch.findUnique({
      where: { id: branchId },
      select: { shortName: true },
    });
    return this.externalIdService.generateInTx(
      tx,
      tenantId,
      branchId,
      ExternalIdPurpose.APPOINTMENT,
      format,
      branch?.shortName ?? '',
    );
  }

  /**
   * List appointments for the active branch, paginated + filterable.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param query pagination + optional `search` / `status` / `appointmentType`
   * @returns a page of appointments (newest first)
   */
  async findAll(
    tenantId: string,
    branchId: string | null,
    query: ListAppointmentsDto,
  ): Promise<PaginatedResult<Appointment>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.AppointmentWhereInput = {
      tenantId,
      branchId,
      deletedAt: null,
      ...(query.status ? { status: query.status } : {}),
      ...(query.appointmentType
        ? { appointmentType: query.appointmentType }
        : {}),
      ...(query.search
        ? { code: { contains: query.search, mode: 'insensitive' } }
        : {}),
    };
    // withTenant (not array-form $transaction) so the RLS tenant GUC is set for
    // both queries — array-form bypasses the per-op RLS extension and returns
    // zero rows under enforced RLS (see PrismaService).
    const [data, total] = await this.prisma.withTenant(tenantId, async (tx) => {
      const rows = await tx.appointment.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      });
      const count = await tx.appointment.count({ where });
      return [rows, count] as const;
    });
    return paginated(data, total, page, limit);
  }

  /**
   * Fetch one appointment (with its status history) scoped to the tenant and the
   * caller's active branch.
   * @param id appointment id
   * @param tenantId tenant scope
   * @param branchId active branch; null = tenant-wide (tenant-level profiles)
   * @throws AppointmentNotFoundException if missing/soft-deleted/other tenant/other branch
   */
  async findById(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<AppointmentWithHistory> {
    const appointment = await this.prisma.appointment.findFirst({
      where: {
        id,
        tenantId,
        deletedAt: null,
        ...(branchId ? { branchId } : {}),
      },
      include: APPOINTMENT_INCLUDE,
    });
    if (!appointment) {
      throw new AppointmentNotFoundException(id);
    }
    return appointment;
  }

  /**
   * Return an appointment's status-history log (newest first), tenant-scoped.
   * @param id appointment id
   * @param tenantId tenant scope
   * @param branchId active branch; null = tenant-wide
   * @throws AppointmentNotFoundException if missing or at another branch
   */
  async findHistory(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<AppointmentStatusHistory[]> {
    await this.findById(id, tenantId, branchId);
    return this.prisma.appointmentStatusHistory.findMany({
      where: { appointmentId: id, tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Transition an appointment to a new status: update the current `status` and
   * append a history row, atomically. `updatedBy` / `changedBy` are the acting
   * person from the JWT.
   * @param id appointment id
   * @param tenantId tenant scope
   * @param branchId active branch; null = tenant-wide
   * @param personId acting person id (from JWT)
   * @param dto new status + optional notes
   * @returns the updated appointment with its history
   * @throws AppointmentNotFoundException if missing/soft-deleted/other tenant/other branch
   * @throws AppointmentPaymentRequiredException on a first check-in that is not fully
   *   paid while the branch allows check-in for paid appointments only
   */
  async updateStatus(
    id: string,
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    dto: UpdateAppointmentStatusDto,
  ): Promise<AppointmentWithHistory> {
    const existing = await this.findById(id, tenantId, branchId);
    // A first-time check-in is not a status change: it needs the payment checks and the lab samples, which only the
    // Check-In action on the Appointments screen (an order update with `checkIn`) does. This route accepts
    // CHECKED_IN only from a state that follows a check-in (CHECKED_IN, IN_PROGRESS, COMPLETED), which is what Revert
    // sends (In Progress back to Checked-In). From NEW, CONFIRMED, RESCHEDULED and CANCELLED it is refused.
    if (
      dto.status === AppointmentStatus.CHECKED_IN &&
      !POST_CHECKIN_STATUSES.includes(existing.status)
    ) {
      throw new AppointmentUseCheckinScreenException(id, existing.status);
    }
    // Linked order booking — cancelling frees the phlebotomist slot; reactivating
    // (out of CANCELLED) re-reserves it.
    const order = await this.prisma.order.findFirst({
      where: { appointmentId: id, tenantId, deletedAt: null },
      select: {
        branchId: true,
        checkedInAt: true,
        paymentStatus: true,
        netAmount: true,
        paidAmount: true,
        diagnostics: {
          select: {
            isHomeVisit: true,
            phlebotomistId: true,
            collectionAt: true,
            appointmentAt: true,
          },
        },
      },
    });
    // "Allow Check-in for Paid Appointments Only" (Registration Settings →
    // Appointment): the same rule OrderService.update applies to the Check-In
    // form. Only the FIRST check-in counts, so reverting In Progress → Checked-In
    // is never blocked.
    if (
      dto.status === AppointmentStatus.CHECKED_IN &&
      order?.branchId &&
      !order.checkedInAt &&
      order.paymentStatus !== PaymentStatus.PAID
    ) {
      const settings = await this.registrationSettingsService.getForBranch(
        tenantId,
        order.branchId,
      );
      if (settings.Appointment_AllowCheckInForPaidAppointmentsOnly) {
        throw new AppointmentPaymentRequiredException(
          order.netAmount,
          order.paidAmount,
        );
      }
    }
    const reservation = this.homeVisitReservation(
      order?.branchId ?? null,
      order?.diagnostics,
    );
    const wasCancelled = existing.status === AppointmentStatus.CANCELLED;
    const willCancel = dto.status === AppointmentStatus.CANCELLED;
    await this.prisma.withTenant(tenantId, async (tx) => {
      // Cancelling only the appointment would leave any money on its order with no refund (and hide it from Outstanding),
      // and an invoiced order is immutable. Such an appointment is cancelled from Billings, which books the refund. The
      // guard takes the order row lock first, so a payment or an invoice committed a moment earlier is always seen.
      if (willCancel && !wasCancelled) {
        await assertAppointmentCancelAllowedInTx(tx, tenantId, {
          appointmentId: existing.id,
        });
      }
      await this.transitionStatusInTx(
        tx,
        tenantId,
        existing.branchId,
        existing.id,
        personId,
        dto.status,
        dto.notes ?? undefined,
      );
      if (reservation) {
        if (willCancel && !wasCancelled) {
          await this.slotReservation.releaseInTx(
            tx,
            tenantId,
            reservation.branchId,
            reservation.phlebotomistId,
            reservation.at,
          );
        } else if (!willCancel && wasCancelled) {
          await this.slotReservation.reserveInTx(
            tx,
            tenantId,
            reservation.branchId,
            reservation.phlebotomistId,
            reservation.at,
          );
        }
      }
    });
    return this.findById(id, tenantId, branchId);
  }

  /**
   * Soft-delete an appointment (sets `deletedAt`; history rows are preserved).
   * @param id appointment id
   * @param tenantId tenant scope
   * @param branchId active branch; null = tenant-wide
   * @throws AppointmentNotFoundException if missing/soft-deleted/other tenant/other branch
   */
  async remove(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<Appointment> {
    await this.findById(id, tenantId, branchId);
    return this.prisma.appointment.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /**
   * Translate a Prisma unique-constraint violation (the per-tenant appointment
   * `code`) into a typed, retryable 409.
   */
  private rethrowConflict(e: unknown): void {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      throw new AppointmentCodeConflictException('');
    }
  }
}
