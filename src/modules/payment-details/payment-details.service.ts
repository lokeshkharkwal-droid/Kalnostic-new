import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AuditModule,
  OrderStatus,
  PaymentEntryType,
  PaymentMode,
  Prisma,
  ReferralClientType,
  TransactionType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreditPanelPaymentBlockedException } from '../../common/exceptions/credit-panel-payment-blocked.exception';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { getReferralPanelId } from '../../prisma/tenant-context';
import { PaginatedResult } from '../../common/dto/response.dto';
import { roundToTwoDecimalPlaces } from '../../common/utils';
import { assertQuoteTakesNoNewMoney } from '../order/utils/quote-payment';
import { computeEffectivePaid } from '../order/entities/order.entity';
import { recomputePaymentStatusInTx } from './utils/recompute-payment-status.util';
import { paymentAuditChanges } from './utils/payment-audit.util';
import { OrderAuditTrailService } from '../order-audit-trail/order-audit-trail.service';
import type { OrderAuditActorInput } from '../order-audit-trail/order-audit-trail.service';
import type { OrderAuditEvent } from '../order-audit-trail/entities/order-audit-trail.entity';
import { RegistrationSettingsService } from '../registration-settings/registration-settings.service';
import { PermissionCheckService } from '../permissions/services/permission-check.service';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { PatientWalletService } from '../patient-wallet/patient-wallet.service';
import { CreatePaymentDetailsDto } from './dto/create-payment-details.dto';
import { UpdatePaymentDetailsDto } from './dto/update-payment-details.dto';
import { ListPaymentDetailsDto } from './dto/list-payment-details.dto';
import {
  mapPaymentDetails,
  PaymentDetailsEntity,
} from './entities/payment-details.entity';
import {
  PaymentAlreadyRevertedException,
  PaymentCollectionByOtherUserNotAllowedException,
  PaymentDetailsNotFoundException,
  PaymentOrderCancelledException,
  PaymentOrderNotFoundException,
  PaymentBlockedOrderInvoicedException,
  PaymentOverpaymentException,
  PaymentRevertBlockedOrderInvoicedException,
} from './exceptions/payment-details.exceptions';

/**
 * Payment ledger management for orders (1:many). Tenant-scoped + branch-level;
 * Prisma-direct. `branchId` is inherited from the parent order. Reads always
 * filter `{ tenantId, deletedAt: null }`; writes run in `withTenant`
 * transactions. Payments can also be created inline via the order create API.
 */
/**
 * Force a B2B panel filter onto a PaymentDetails `where` via the parent order.
 * @param where the Prisma PaymentDetailsWhereInput being built (mutated in place)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function applyB2bPaymentOrderScope(
  where: Record<string, unknown>,
  panelId: string | undefined,
): void {
  if (!panelId) return;
  const order = (where.order as Record<string, unknown> | undefined) ?? {};
  order.referralPanelId = panelId;
  where.order = order;
}

@Injectable()
export class PaymentDetailsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registrationSettingsService: RegistrationSettingsService,
    private readonly permissionCheck: PermissionCheckService,
    private readonly walletService: PatientWalletService,
    private readonly eventEmitter: EventEmitter2,
    // Order Audit Trail. Optional so positional unit specs need no change (no
    // trail row is written without it).
    private readonly orderAuditTrail?: OrderAuditTrailService,
  ) {}

  /**
   * Lock the payment's order and take its Order Audit Trail snapshot, at the start
   * of a payment write's transaction (null when the trail is not wired).
   */
  private async auditBefore(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ) {
    if (!this.orderAuditTrail) return null;
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND tenant_id = ${tenantId} FOR UPDATE`;
    return this.orderAuditTrail.snapshot(tx, tenantId, orderId);
  }

  /**
   * Write the Order Audit Trail row of a payment write (payment fields old → new,
   * plus the order's Paid / Due / status change), inside its transaction.
   */
  private async recordPaymentAudit(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      orderId: string;
      actor: OrderAuditActorInput | null | undefined;
      before: Awaited<ReturnType<PaymentDetailsService['auditBefore']>>;
      event: OrderAuditEvent;
      paymentBefore: PaymentDetailsEntity | null;
      paymentAfter: PaymentDetailsEntity | null;
      reason?: string | null;
    },
  ): Promise<void> {
    if (!this.orderAuditTrail || !input.before) return;
    const extra = paymentAuditChanges(input.paymentBefore, input.paymentAfter);
    if (input.reason?.trim()) {
      extra.push({
        section: 'Payment',
        field: 'payment.revertReason',
        label: 'Revert Reason',
        type: 'text',
        change: 'ADDED',
        oldValue: null,
        newValue: input.reason.trim(),
      });
    }
    await this.orderAuditTrail.recordDiffInTx(tx, {
      tenantId: input.tenantId,
      actor: input.actor,
      orderId: input.orderId,
      before: input.before,
      event: input.event,
      module: AuditModule.PAYMENT_DETAILS,
      extraChanges: extra,
    });
  }

  /**
   * Enforce the branch's `BillingMenu_AllowCollectionOfAmountByOtherUser` gate:
   * a user other than the order's creator may only collect/modify payments when
   * the setting is on. Legacy orders with no `createdBy` stay permissive. Orders
   * with no branch have no settings to consult, so they stay permissive too.
   * @throws PaymentCollectionByOtherUserNotAllowedException when barred
   */
  private async assertCanCollect(
    tenantId: string,
    order: { id: string; branchId: string | null; createdBy: string | null },
    actorId: string | null,
  ): Promise<void> {
    if (!order.createdBy || order.createdBy === actorId || !order.branchId) {
      return;
    }
    const settings = await this.registrationSettingsService.getForBranch(
      tenantId,
      order.branchId,
    );
    if (!settings.BillingMenu_AllowCollectionOfAmountByOtherUser) {
      throw new PaymentCollectionByOtherUserNotAllowedException(
        order.id,
        order.createdBy,
        actorId,
      );
    }
  }

  /**
   * Load the parent order and run {@link assertCanCollect}. Used by
   * `update`/`remove`, which start from a payment row rather than an order.
   * @throws PaymentOrderNotFoundException if the order no longer resolves
   * @throws PaymentCollectionByOtherUserNotAllowedException when barred
   */
  private async assertCanCollectForOrder(
    tenantId: string,
    orderId: string,
    actorId: string | null,
  ): Promise<void> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: { id: true, branchId: true, createdBy: true },
    });
    if (!order) {
      throw new PaymentOrderNotFoundException(orderId);
    }
    await this.assertCanCollect(tenantId, order, actorId);
  }

  /**
   * Create a payment against an order. Validates the order belongs to the
   * caller's tenant and inherits its `branchId`.
   * @param tenantId tenant scope
   * @param personId the acting user's `Person.id` (from JWT) — checked against
   *   the order's creator for the collection-by-other-user gate
   * @param dto validated payload (incl. `orderId`)
   * @returns the created payment record
   * @throws PaymentOrderNotFoundException if the order doesn't resolve
   * @throws PaymentOrderCancelledException if the order is cancelled
   * @throws PaymentCollectionByOtherUserNotAllowedException if a non-creator is
   *   barred by the branch setting
   * @throws PaymentOverpaymentException if `paidAmount` exceeds the pending balance
   */
  async create(
    tenantId: string,
    personId: string | null,
    dto: CreatePaymentDetailsDto,
    actor?: { branchId: string | null; profileKey: string | null },
    auditActor?: OrderAuditActorInput,
  ): Promise<PaymentDetailsEntity> {
    const order = await this.prisma.order.findFirst({
      where: { id: dto.orderId, tenantId, deletedAt: null },
      select: {
        id: true,
        branchId: true,
        patientId: true,
        status: true,
        createdBy: true,
        cancellationCharge: true,
      },
    });
    if (!order) {
      throw new PaymentOrderNotFoundException(dto.orderId);
    }
    if (order.status === OrderStatus.CANCELLED) {
      throw new PaymentOrderCancelledException(dto.orderId);
    }
    await this.assertOrderNotInvoiced(tenantId, dto.orderId, 'create');
    // An order billed to a Credit panel takes no ordinary payment: the panel pays through its invoice.
    if ((dto.paidAmount ?? 0) > 0) {
      await this.assertOrderNotCreditPanel(tenantId, dto.orderId, 'create');
    }
    // A quotation is an estimate, not a bill — it cannot take a payment.
    assertQuoteTakesNoNewMoney(order.status, dto.paidAmount ?? 0);
    await this.assertCanCollect(tenantId, order, personId);
    // "Settle payment of other users": collecting on an order created by someone
    // else additionally requires the permission (layered on top of the branch
    // setting checked in assertCanCollect). Admin roles bypass in the checker.
    if (personId && order.createdBy && order.createdBy !== personId && actor) {
      await this.permissionCheck.assert(
        {
          tenantId,
          personId,
          branchId: actor.branchId,
          profileKey: actor.profileKey,
        },
        PERMISSION_KEYS.REG_SETTLE_PAYMENT_OTHERS,
      );
    }
    const { paymentDate, ...rest } = dto;
    // Captured from the in-tx wallet debit so the patient can be messaged AFTER
    // the transaction commits (amount used + remaining balance). An object box so
    // the closure assignment is visible to the post-tx read (CFA-safe).
    const walletBox: { debit: { amount: number; remaining: number } | null } = {
      debit: null,
    };
    const result = await this.prisma.withTenant(tenantId, async (tx) => {
      // The checks above ran before this transaction; run them again now that the order row is locked, so an invoice or a
      // panel change committed in between cannot be missed.
      await this.assertOrderOpenInTx(
        tx,
        tenantId,
        dto.orderId,
        'create',
        (dto.paidAmount ?? 0) > 0,
      );
      const auditBefore = await this.auditBefore(tx, tenantId, dto.orderId);
      const pending = await this.computePendingBalance(
        tx,
        tenantId,
        dto.orderId,
        order.cancellationCharge.toNumber(),
      );
      const attempted = dto.paidAmount ?? 0;
      if (attempted > pending) {
        throw new PaymentOverpaymentException(pending, attempted);
      }
      const row = await tx.paymentDetails.create({
        data: {
          ...rest,
          tenantId,
          branchId: order.branchId,
          paymentDate: paymentDate ? new Date(paymentDate) : null,
          // Who took the money — not necessarily the order's creator, whom the
          // Collection report falls back to when no collector is recorded.
          collectedBy: personId,
          // What this payment was collected FOR (patient transaction page). A
          // standalone collection on an appointment order is still APPOINTMENT;
          // on a normal order it's a later BILL payment (vs. the inline ORDER
          // payment stamped at order creation).
          transactionType:
            order.status === OrderStatus.APPOINTMENT
              ? TransactionType.APPOINTMENT
              : TransactionType.BILL,
        },
      });
      // WALLET payment: debit the patient's prepaid wallet in THIS transaction,
      // so an overdraw throws and rolls the payment back (money is never deducted
      // for a payment that doesn't persist). Appointment DRAFT payments collect
      // nothing (paidAmount 0), so they never touch the wallet.
      if (
        row.paymentMode === PaymentMode.WALLET &&
        row.paidAmount.toNumber() > 0
      ) {
        walletBox.debit = await this.walletService.debitForPaymentInTx(tx, {
          tenantId,
          patientId: order.patientId,
          amount: row.paidAmount.toNumber(),
          branchId: order.branchId,
          orderId: dto.orderId,
          paymentDetailsId: row.id,
          actorId: personId,
          reference: dto.reference ?? null,
          comment: dto.notes ?? null,
        });
      }
      await this.recomputePaymentStatus(tx, tenantId, dto.orderId);
      const created = mapPaymentDetails(row);
      await this.recordPaymentAudit(tx, {
        tenantId,
        orderId: dto.orderId,
        actor: auditActor ?? { personId, branchId: order.branchId },
        before: auditBefore,
        event: 'PAYMENT_ADDED',
        paymentBefore: null,
        paymentAfter: created,
      });
      return created;
    });
    // Fire-and-forget: acknowledge the payment to the patient (email + in-app).
    // Handled by ClinicalEventListener; never blocks payment recording.
    void this.eventEmitter.emitAsync('payment.received', {
      tenantId,
      branchId: order.branchId,
      orderId: dto.orderId,
      amount: dto.paidAmount ?? 0,
      paymentMode: dto.paymentMode ?? null,
    });
    // Wallet-specific message (amount used + remaining balance) after a WALLET
    // payment — only once the debit actually committed.
    if (walletBox.debit) {
      void this.eventEmitter.emitAsync('wallet.deducted', {
        tenantId,
        branchId: order.branchId,
        patientId: order.patientId,
        orderId: dto.orderId,
        amount: walletBox.debit.amount,
        remainingBalance: walletBox.debit.remaining,
      });
    }
    return result;
  }

  /**
   * The order's remaining payable balance from its ACTIVE ledger — the shared
   * overpayment-guard basis for {@link create} and {@link recordGatewayPayment}.
   *
   * Pending is derived off the order's EFFECTIVE paid amount (`paid −
   * cancellationCharge − refunds − refund charges`) — the same figure the billing
   * UI and stored `paymentStatus` use — so a refund (which returns money and
   * re-opens balance) raises the acceptable amount instead of being ignored. The
   * result is rounded to 2dp before comparison: `netAmount − effectivePaid` in
   * float can land at e.g. 666.5999999… and wrongly reject an exact 666.60
   * payment of a balance that contains paise (whole-rupee balances are unaffected).
   * @param tx active tenant-scoped transaction client
   * @param tenantId tenant scope
   * @param orderId the order whose ledger to total
   * @param cancellationCharge the order's cancellation charge (rupees)
   */
  private async computePendingBalance(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
    cancellationCharge: number,
  ): Promise<number> {
    const agg = await tx.paymentDetails.aggregate({
      where: { orderId, tenantId, deletedAt: null },
      _sum: {
        netAmount: true,
        paidAmount: true,
        refundAmount: true,
        refundCharge: true,
      },
    });
    const effectivePaid = computeEffectivePaid(
      agg._sum.paidAmount?.toNumber() ?? 0,
      cancellationCharge,
      agg._sum.refundAmount?.toNumber() ?? 0,
      agg._sum.refundCharge?.toNumber() ?? 0,
    );
    return roundToTwoDecimalPlaces(
      (agg._sum.netAmount?.toNumber() ?? 0) - effectivePaid,
    );
  }

  /**
   * Record a payment that an online gateway has CONFIRMED (its callback was
   * hash-verified upstream in `PaymentGatewayService`). This is the single funnel
   * from the async gateway world into the clean money ledger.
   *
   * It keeps the same overpayment guard ({@link computePendingBalance}), parent-
   * order status recompute, and `payment.received` acknowledgement as a normal
   * collection, but deliberately BYPASSES the staff "collection by other user"
   * gate: an online payment is the patient settling their own bill, so there is
   * no acting staff user to check (`collectedBy` is left null). The row is tagged
   * `paymentMode = ONLINE` and carries the gateway transaction id as its
   * `reference`. Idempotency (not replaying a duplicate callback) is the caller's
   * responsibility — it must not call this twice for one transaction.
   * @param tenantId tenant scope
   * @param input the confirmed payment: `orderId`, `amount` (rupees), and the
   *   gateway transaction id to stamp as `reference`
   * @returns the created ledger row
   * @throws PaymentOrderNotFoundException if the order doesn't resolve
   * @throws PaymentOrderCancelledException if the order is cancelled
   * @throws PaymentOverpaymentException if `amount` exceeds the pending balance
   */
  async recordGatewayPayment(
    tenantId: string,
    input: { orderId: string; amount: number; reference: string },
  ): Promise<PaymentDetailsEntity> {
    const order = await this.prisma.order.findFirst({
      where: { id: input.orderId, tenantId, deletedAt: null },
      select: {
        id: true,
        branchId: true,
        status: true,
        cancellationCharge: true,
      },
    });
    if (!order) {
      throw new PaymentOrderNotFoundException(input.orderId);
    }
    if (order.status === OrderStatus.CANCELLED) {
      throw new PaymentOrderCancelledException(input.orderId);
    }
    await this.assertOrderNotInvoiced(tenantId, input.orderId, 'online');
    // A quotation is an estimate, not a bill — it cannot take a payment.
    assertQuoteTakesNoNewMoney(order.status, input.amount);
    const result = await this.prisma.withTenant(tenantId, async (tx) => {
      const pending = await this.computePendingBalance(
        tx,
        tenantId,
        input.orderId,
        order.cancellationCharge.toNumber(),
      );
      if (input.amount > pending) {
        throw new PaymentOverpaymentException(pending, input.amount);
      }
      const row = await tx.paymentDetails.create({
        data: {
          orderId: input.orderId,
          tenantId,
          branchId: order.branchId,
          paidAmount: input.amount,
          paymentMode: PaymentMode.ONLINE,
          paymentDate: new Date(),
          reference: input.reference,
          // Same rule as a standalone Make Payment: an appointment order's online
          // payment stays APPOINTMENT; any other order is a BILL collection.
          transactionType:
            order.status === OrderStatus.APPOINTMENT
              ? TransactionType.APPOINTMENT
              : TransactionType.BILL,
        },
      });
      await this.recomputePaymentStatus(tx, tenantId, input.orderId);
      return mapPaymentDetails(row);
    });
    // Fire-and-forget: acknowledge the payment to the patient (email + in-app).
    void this.eventEmitter.emitAsync('payment.received', {
      tenantId,
      branchId: order.branchId,
      orderId: input.orderId,
      amount: input.amount,
      paymentMode: PaymentMode.ONLINE,
    });
    return result;
  }

  /**
   * Fetch one payment record by id, scoped to the caller's tenant.
   * @throws PaymentDetailsNotFoundException if missing/soft-deleted/other tenant
   */
  async findById(id: string, tenantId: string): Promise<PaymentDetailsEntity> {
    const row = await this.prisma.paymentDetails.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!row) {
      throw new PaymentDetailsNotFoundException(id);
    }
    // B2B Referral Panel isolation: the payment's parent order must belong to the
    // active panel (blocks reading another panel's payment by id).
    const panelId = getReferralPanelId();
    if (panelId) {
      const parent = await this.prisma.order.findFirst({
        where: { id: row.orderId, tenantId, deletedAt: null },
        select: { referralPanelId: true },
      });
      if (!parent || parent.referralPanelId !== panelId) {
        throw new ReferralPanelAccessDeniedException('payment', id);
      }
    }
    return mapPaymentDetails(row);
  }

  /**
   * List payments in the caller's tenant (offset pagination), optionally filtered
   * to one `orderId`.
   * @param tenantId tenant scope
   * @param query `orderId` filter + pagination
   */
  async findAll(
    tenantId: string,
    query: ListPaymentDetailsDto,
  ): Promise<PaginatedResult<PaymentDetailsEntity>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.PaymentDetailsWhereInput = {
      tenantId,
      deletedAt: null,
    };
    if (query.orderId) {
      where.orderId = query.orderId;
    }
    // B2B Referral Panel isolation: constrain to the panel's orders.
    applyB2bPaymentOrderScope(where, getReferralPanelId());
    const [data, total] = await Promise.all([
      this.prisma.paymentDetails.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.paymentDetails.count({ where }),
    ]);
    return { data: data.map(mapPaymentDetails), total, page, limit };
  }

  /**
   * Update a payment record (partial).
   * @param personId acting user (checked against the order's creator)
   * @throws PaymentDetailsNotFoundException if missing/soft-deleted/other tenant
   * @throws PaymentCollectionByOtherUserNotAllowedException if a non-creator is
   *   barred by the branch setting
   */
  async update(
    id: string,
    tenantId: string,
    personId: string | null,
    dto: UpdatePaymentDetailsDto,
    auditActor?: OrderAuditActorInput,
  ): Promise<PaymentDetailsEntity> {
    const existing = await this.findById(id, tenantId);
    await this.assertOrderNotInvoiced(tenantId, existing.orderId, 'update');
    // Raising a payment adds money, so it is refused on a Credit-panel order just like a new payment; lowering or
    // keeping the amount (and editing the mode, date, reference or notes) is fine.
    if (
      dto.paidAmount !== undefined &&
      dto.paidAmount > (existing.paidAmount ?? 0)
    ) {
      await this.assertOrderNotCreditPanel(
        tenantId,
        existing.orderId,
        'update',
      );
    }
    await this.assertCanCollectForOrder(tenantId, existing.orderId, personId);
    // Raising a payment on a quotation is refused (lowering/keeping is fine).
    if (dto.paidAmount !== undefined) {
      const owner = await this.prisma.order.findFirst({
        where: { id: existing.orderId, tenantId, deletedAt: null },
        select: { status: true },
      });
      assertQuoteTakesNoNewMoney(
        owner?.status,
        dto.paidAmount,
        existing.paidAmount ?? 0,
      );
    }
    const { paymentDate, ...rest } = dto;
    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.assertOrderOpenInTx(
        tx,
        tenantId,
        existing.orderId,
        'update',
        dto.paidAmount !== undefined &&
          dto.paidAmount > (existing.paidAmount ?? 0),
      );
      const auditBefore = await this.auditBefore(
        tx,
        tenantId,
        existing.orderId,
      );
      const row = await tx.paymentDetails.update({
        where: { id },
        data: {
          ...rest,
          paymentDate: paymentDate ? new Date(paymentDate) : undefined,
        },
      });
      await this.recomputePaymentStatus(tx, tenantId, existing.orderId);
      const updated = mapPaymentDetails(row);
      await this.recordPaymentAudit(tx, {
        tenantId,
        orderId: existing.orderId,
        actor: auditActor ?? { personId, branchId: existing.branchId },
        before: auditBefore,
        event: 'PAYMENT_EDITED',
        paymentBefore: existing,
        paymentAfter: updated,
      });
      return updated;
    });
  }

  /**
   * Soft-delete a payment record (sets `deletedAt`).
   * @param personId acting user (checked against the order's creator)
   * @throws PaymentDetailsNotFoundException if missing/soft-deleted/other tenant
   * @throws PaymentCollectionByOtherUserNotAllowedException if a non-creator is
   *   barred by the branch setting
   */
  async remove(
    id: string,
    tenantId: string,
    personId: string | null,
    auditActor?: OrderAuditActorInput,
  ): Promise<PaymentDetailsEntity> {
    const existing = await this.findById(id, tenantId);
    await this.assertOrderNotInvoiced(tenantId, existing.orderId, 'delete');
    await this.assertCanCollectForOrder(tenantId, existing.orderId, personId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.assertOrderOpenInTx(
        tx,
        tenantId,
        existing.orderId,
        'delete',
        false,
      );
      const auditBefore = await this.auditBefore(
        tx,
        tenantId,
        existing.orderId,
      );
      const row = await tx.paymentDetails.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      await this.recomputePaymentStatus(tx, tenantId, existing.orderId);
      await this.recordPaymentAudit(tx, {
        tenantId,
        orderId: existing.orderId,
        actor: auditActor ?? { personId, branchId: existing.branchId },
        before: auditBefore,
        event: 'PAYMENT_DELETED',
        paymentBefore: existing,
        paymentAfter: null,
      });
      return mapPaymentDetails(row);
    });
  }

  /**
   * Revert a SINGLE order payment (the Finance → Payments "Revert" action). Unlike
   * cancelling the whole order, this affects only the one payment.
   *
   * The row is deliberately **kept active** (`deletedAt` stays NULL): the order's
   * net total is summed across its payment rows (one row carries the net snapshot),
   * so soft-deleting could collapse the order's net to zero and wrongly flip it to
   * Paid. Instead we ZERO the row's money fields (`paidAmount`/`refundAmount`/
   * `refundCharge`) so it contributes no collected money, PRESERVE its `netAmount`
   * snapshot, stash the original figure in `revertedAmount`, and flag `revertedAt`.
   * The order's paid amount, `paymentStatus`, `billStatus` and the Outstanding
   * report then recompute correctly off the remaining non-reverted money, with the
   * order and its total left untouched. The reverted row stays visible in the
   * ledger's "Reverted" tab.
   *
   * Blocked when the order has been consolidated into an invoice — that money is
   * tracked on the invoice ledger, so revert the invoice receipt instead.
   * @param id the payment row id to revert
   * @param tenantId tenant scope
   * @param personId acting user (recorded as `revertedBy`; checked against the
   *   order's creator for the collection-by-other-user gate)
   * @param reason optional free-text reason
   * @throws PaymentDetailsNotFoundException if missing/other tenant
   * @throws PaymentAlreadyRevertedException if the payment was already reverted
   * @throws PaymentCollectionByOtherUserNotAllowedException when barred by setting
   * @throws PaymentRevertBlockedOrderInvoicedException when the order is invoiced
   */
  async revert(
    id: string,
    tenantId: string,
    personId: string | null,
    reason?: string,
    auditActor?: OrderAuditActorInput,
  ): Promise<PaymentDetailsEntity> {
    const existing = await this.findById(id, tenantId);
    // Idempotency guard: a reverted row stays active, so findById still returns it.
    if (existing.revertedAt) {
      throw new PaymentAlreadyRevertedException(id);
    }
    await this.assertCanCollectForOrder(tenantId, existing.orderId, personId);
    // Invoice-lock: an invoiced order's money is managed by the invoice (its receipts
    // are shared out to the orders), so a payment cannot be reverted here. Revert the
    // invoice receipt instead.
    if (await this.isOrderInvoiced(tenantId, existing.orderId)) {
      throw new PaymentRevertBlockedOrderInvoicedException(existing.orderId);
    }
    // The original figure to preserve for the "Reverted" tab: a PAYMENT row's
    // collected amount, or a REFUND row's returned amount.
    const originalAmount =
      existing.entryType === PaymentEntryType.REFUND
        ? existing.refundAmount
        : existing.paidAmount;
    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.assertOrderOpenInTx(
        tx,
        tenantId,
        existing.orderId,
        'revert',
        false,
      );
      const auditBefore = await this.auditBefore(
        tx,
        tenantId,
        existing.orderId,
      );
      const row = await tx.paymentDetails.update({
        where: { id },
        data: {
          revertedAt: new Date(),
          revertedBy: personId,
          revertReason: reason ?? null,
          revertedAmount: originalAmount,
          // Zero every "money in" field — collected cash, refunds, and the
          // wallet/points applied as payment (the latter feed the Collections
          // "Wallet/Loyalty Used" metrics) — while KEEPING the net snapshot
          // (`netAmount`/`totalAmount`/discount/TDS) so the order's net survives.
          paidAmount: 0,
          refundAmount: 0,
          refundCharge: 0,
          deductFromWallet: 0,
          deductFromPoints: 0,
        },
      });
      // Reverting a WALLET payment returns the money to the patient's wallet (a
      // REFUND ledger entry), so the balance is never left short after an undo.
      if (
        existing.paymentMode === PaymentMode.WALLET &&
        existing.entryType === PaymentEntryType.PAYMENT &&
        (existing.paidAmount ?? 0) > 0
      ) {
        const owner = await tx.order.findFirst({
          where: { id: existing.orderId, tenantId },
          select: { patientId: true },
        });
        if (owner) {
          await this.walletService.refundToWalletInTx(tx, {
            tenantId,
            patientId: owner.patientId,
            amount: existing.paidAmount ?? 0,
            branchId: existing.branchId,
            orderId: existing.orderId,
            paymentDetailsId: existing.id,
            actorId: personId,
            comment: reason
              ? `Payment reverted: ${reason}`
              : 'Payment reverted',
          });
        }
      }
      await this.recomputePaymentStatus(tx, tenantId, existing.orderId);
      const reverted = mapPaymentDetails(row);
      await this.recordPaymentAudit(tx, {
        tenantId,
        orderId: existing.orderId,
        actor: auditActor ?? { personId, branchId: existing.branchId },
        before: auditBefore,
        event: 'PAYMENT_REVERTED',
        paymentBefore: existing,
        paymentAfter: reverted,
        reason: reason ?? null,
      });
      return reverted;
    });
  }

  /**
   * Whether the order is on an active invoice (an active, non-deleted
   * `InvoiceSourceOrder` link to a non-deleted invoice, whatever the invoice's payment
   * status) — the same test `OrderService.assertNotInvoiced` uses. Cancelling the
   * invoice soft-deletes the link and frees the order again.
   */
  private async isOrderInvoiced(
    tenantId: string,
    orderId: string,
  ): Promise<boolean> {
    const link = await this.prisma.invoiceSourceOrder.findFirst({
      where: {
        tenantId,
        orderId,
        deletedAt: null,
        invoice: { deletedAt: null },
      },
      select: { id: true },
    });
    return link !== null;
  }

  /**
   * Refuse to take, edit, delete or collect online any money on an order that is on an
   * invoice: every rupee for it goes through the invoice, so a payment recorded on the
   * order directly would be collected twice.
   * @throws PaymentBlockedOrderInvoicedException when the order is on an invoice
   */
  private async assertOrderNotInvoiced(
    tenantId: string,
    orderId: string,
    action: 'create' | 'update' | 'delete' | 'online',
  ): Promise<void> {
    if (await this.isOrderInvoiced(tenantId, orderId)) {
      throw new PaymentBlockedOrderInvoicedException(orderId, action);
    }
  }

  /**
   * Refuse to take a new ordinary payment on an order billed to a Credit (postpaid) panel: the panel's money is
   * recorded on its invoice, never as a payment on the order. Money already on the order is not affected; a Cash or
   * Prepaid panel and a walk-in order are never refused. Online payments are checked when they are STARTED (the
   * payment gateway), not here, so a payment the gateway has already confirmed is always recorded.
   * @throws CreditPanelPaymentBlockedException when the order's panel is a Credit panel
   */
  private async assertOrderNotCreditPanel(
    tenantId: string,
    orderId: string,
    action: 'create' | 'update',
  ): Promise<void> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: { referralPanel: { select: { clientType: true } } },
    });
    if (order?.referralPanel?.clientType === ReferralClientType.POSTPAID) {
      throw new CreditPanelPaymentBlockedException(orderId, action);
    }
  }

  /**
   * The same two rules as {@link assertOrderNotInvoiced} and {@link assertOrderNotCreditPanel}, run INSIDE the write's
   * transaction after the order row is locked. The checks made before the transaction can be overtaken: an invoice created,
   * or the panel changed to a Credit panel, between the check and the write. Locking first means a competing save either
   * commits before this one (and is seen here) or waits for it. It reads through `tx` (a lookup made on the service's own
   * connection inside a transaction would see no rows under enforced row-level security).
   * @param addsMoney true when the write adds money (the Credit-panel rule applies only then)
   * @throws PaymentBlockedOrderInvoicedException / PaymentRevertBlockedOrderInvoicedException when the order is on an invoice
   * @throws CreditPanelPaymentBlockedException when it adds money to a Credit-panel order
   */
  private async assertOrderOpenInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
    action: 'create' | 'update' | 'delete' | 'revert',
    addsMoney: boolean,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND tenant_id = ${tenantId} FOR UPDATE`;
    const link = await tx.invoiceSourceOrder.findFirst({
      where: {
        tenantId,
        orderId,
        deletedAt: null,
        invoice: { deletedAt: null },
      },
      select: { id: true },
    });
    if (link) {
      if (action === 'revert') {
        throw new PaymentRevertBlockedOrderInvoicedException(orderId);
      }
      throw new PaymentBlockedOrderInvoicedException(orderId, action);
    }
    if (!addsMoney) return;
    const order = await tx.order.findFirst({
      where: { id: orderId, tenantId },
      select: { referralPanel: { select: { clientType: true } } },
    });
    if (order?.referralPanel?.clientType === ReferralClientType.POSTPAID) {
      throw new CreditPanelPaymentBlockedException(
        orderId,
        action === 'update' ? 'update' : 'create',
      );
    }
  }

  /**
   * Recompute the order's stored `paymentStatus` and `billStatus` from its ledger (the
   * shared rule in {@link recomputePaymentStatusInTx}, also used by the invoice receipt
   * allocation).
   */
  private async recomputePaymentStatus(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    await recomputePaymentStatusInTx(tx, tenantId, orderId);
  }
}
