import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  DiscountMode,
  LabReportStatus,
  OrderStatus,
  PaymentEntryType,
  Prisma,
  ReferralClientType,
  SampleStatus,
} from '@prisma/client';
import type { RegistrationSetting } from '@prisma/client';
import { roundToTwoDecimalPlaces, toNum } from '../../common/utils';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { getReferralPanelId } from '../../prisma/tenant-context';
import { PrismaService } from '../../prisma/prisma.service';
import { OrderSampleService } from '../accession/accession-sample.service';
import { RegistrationSettingsService } from '../registration-settings/registration-settings.service';
import { ReferralListAssignmentService } from '../referral-list/referral-list-assignment.service';
import { ResolveListsQueryDto } from '../referral-list/dto/resolve-lists-query.dto';
import {
  OrderAuditTrailService,
  type OrderAuditActorInput,
} from '../order-audit-trail/order-audit-trail.service';
import type { OrderAuditChange } from '../order-audit-trail/entities/order-audit-trail.entity';
import { effectiveReportStatus } from '../../common/utils/effective-report-status.util';
import { KaltrosException } from '../../common/exceptions/kaltros.exception';
import { OrderService } from './order.service';
import { OrderItemDto } from './dto/order-item.dto';
import { ApplyPriceSyncDto, PriceSyncDecision } from './dto/price-sync.dto';
import type {
  PriceSyncBlocker,
  PriceSyncLine,
  PriceSyncPreview,
  PriceSyncTotals,
  PriceSyncWarning,
} from './entities/price-sync.entity';
import {
  OrderNotFoundException,
  OrderPriceSyncDecisionRequiredException,
  OrderPriceSyncDeleteNotAllowedException,
  OrderPriceSyncNoLinesLeftException,
  OrderPriceSyncNotApplicableException,
  OrderPriceSyncSettlementLockedException,
  OrderPriceSyncStaleException,
} from './exceptions/order.exceptions';
import { isActiveOrderForGates } from './utils/order-gate-scope.util';
import {
  classifyLine,
  currentPriceListOf,
  deleteEligibility,
  DeleteBlockReason,
  findTargetRow,
  isLineSynced,
  recomputeLineDiscount,
  recomputeSnapshot,
  SyncLineKind,
  SyncLineStatus,
  SyncListRow,
  SyncMoneySnapshot,
} from './utils/price-sync.util';
import { recomputeBillStatusInTx } from './utils/bill-status';
import { settlementsHoldingOrderPayments } from './utils/settlement-lock.util';
import {
  computeEffectivePaid,
  derivePaymentStatus,
  deriveRefundStatus,
} from './entities/order.entity';

/** The Prisma delegates the planning step reads through (the client or a transaction). */
type SyncClient = Pick<
  Prisma.TransactionClient,
  | 'order'
  | 'branchLabTest'
  | 'branchLabPanel'
  | 'branchLabTestList'
  | 'branchLabPanelList'
  | 'labReport'
  | 'orderSampleTest'
  | 'settlementSourcePayment'
  | 'referralPanel'
>;

/** One live order line with everything the sync needs to decide about it. */
interface PlanLine {
  id: string;
  kind: SyncLineKind;
  name: string;
  code: string | null;
  branchLabTestId: string | null;
  branchLabPanelId: string | null;
  direct: string | null;
  unitPrice: number;
  discount: number;
  discountMode: DiscountMode | null;
  discountValue: number | null;
  rateListId: string | null;
  priceReviewedListId: string | null;
  rowListId: string | null;
  priceListId: string | null;
  status: SyncLineStatus;
  newPrice: number | null;
  targetRowId: string | null;
  canDelete: boolean | null;
  deleteBlockReason: DeleteBlockReason | null;
  deleteBlockMessage: string | null;
}

/** Everything read about an order before deciding. */
interface Plan {
  orderId: string;
  orderCode: string;
  branchId: string | null;
  status: OrderStatus;
  applicable: boolean;
  emergencyPricing: boolean;
  isBillGenerated: boolean;
  referralPanelId: string | null;
  lists: {
    testListId: string | null;
    panelListId: string | null;
    testListName: string | null;
    panelListName: string | null;
  };
  lines: PlanLine[];
  settlementIds: string[];
  payerType: 'CASH' | 'CREDIT' | 'PREPAID' | null;
  patientPaid: number;
  paidTotal: number;
  /** The canonical payment row carrying the order's money snapshot, if any. */
  canonicalPaymentId: string | null;
  stored: SyncMoneySnapshot | null;
  cancellationCharge: number;
  /** Fingerprint of what a preview of this plan shows (see {@link PriceSyncPreview.contextKey}). */
  contextKey: string;
}

/** The lists the order's referral context resolves to. */
type ResolvedListIds = Awaited<
  ReturnType<ReferralListAssignmentService['resolve']>
>;

/**
 * Everything Sync price needs from services that use their OWN database connection (the
 * referral-list resolver and the branch Registration Settings). They are read BEFORE the
 * transaction opens: inside `PrismaService.withTenant` the Prisma extension stops setting
 * the tenant for model calls that are not made on the transaction client, so under enforced
 * Row-Level Security such a read sees no rows. `key` fingerprints the referral context they
 * were resolved for, so the locked re-read can tell if it changed in between.
 */
interface PreResolved {
  key: string;
  lists: ResolvedListIds | null;
  settings: RegistrationSetting | null;
}

/** The fields of an order that decide which pricing lists apply to it. */
function listContextKey(o: {
  branchId: string | null;
  referralPanelId: string | null;
  referredByDoctorId: string | null;
  internalReferralId: string | null;
  externalReferralId: string | null;
  ptCategoryId: string | null;
}): string {
  return [
    o.branchId,
    o.referralPanelId,
    o.referredByDoctorId,
    o.internalReferralId,
    o.externalReferralId,
    o.ptCategoryId,
  ].join('|');
}

/**
 * A fingerprint of everything a preview shows that does not depend on the user's choices: the referral context, the lists it
 * resolves to, each line's current price, discount and proposed price, and the order discount. If any of it changes between the
 * preview and the Apply, the user would be saving something other than what the dialog showed.
 */
function planContextKey(
  context: string,
  lists: { testListId: string | null; panelListId: string | null },
  lines: PlanLine[],
  orderDiscount: number,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        context,
        lists.testListId,
        lists.panelListId,
        orderDiscount,
        lines.map((l) => [
          l.id,
          l.unitPrice,
          l.discount,
          l.discountMode,
          l.discountValue,
          l.status,
          l.newPrice,
          l.targetRowId,
        ]),
      ]),
    )
    .digest('hex')
    .slice(0, 32);
}

/** What applying the user's choices would do. */
interface Outcome {
  kept: {
    id: string;
    unitPrice: number;
    discount: number;
    discountMode: DiscountMode | null;
    discountValue: number | null;
    repriced: boolean;
    continued: boolean;
    discountCleared: boolean;
  }[];
  deletedIds: string[];
  decisions: Map<string, PriceSyncDecision>;
  snapshot: SyncMoneySnapshot | null;
  current: PriceSyncTotals;
  afterSync: PriceSyncTotals;
}

/**
 * "Sync price": after the Referral Panel of an order has changed (Update Order), re-price
 * the order's lines from the new panel's pricing list - on the user's explicit request.
 *
 * - A test / panel the new list carries (matched by its Master Data source, in the
 *   target list, the active default variant) is re-priced; its line keeps pointing at
 *   the same row, so TAT, template and every clinical setting stay untouched.
 * - A test the new list does not carry is NEVER removed on its own: the user chooses
 *   Delete or Continue at previous price per test. Delete is offered only where the lab's
 *   status allows it (`deleteEligibility`, decided here on the server under a row lock).
 * - Manual discounts follow the new prices (percentages keep their percentage); the user
 *   may clear them. The branch's discount / TDS rules are re-checked.
 * - The order's money snapshot, paid / refund status and bill status are recomputed in the
 *   same transaction, and one Order Audit Trail row (old -> new) is written with it.
 *
 * `preview` is the same computation without any write; `apply` writes. Both share
 * `plan` + `outcome`, so the dialog can never disagree with what Apply does.
 */
@Injectable()
export class OrderPriceSyncService {
  private readonly logger = new Logger(OrderPriceSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orderService: OrderService,
    private readonly referralLists: ReferralListAssignmentService,
    private readonly orderSamples: OrderSampleService,
    private readonly registrationSettings: RegistrationSettingsService,
    private readonly orderAuditTrail: OrderAuditTrailService,
  ) {}

  /**
   * Dry run: what Sync price would do to this order with the given choices. Nothing is
   * saved. A missing Delete / Continue choice is treated as Continue.
   * @param tenantId tenant scope (from JWT)
   * @param orderId the order
   * @param dto the user's choices so far (all optional)
   */
  async preview(
    tenantId: string,
    orderId: string,
    dto: ApplyPriceSyncDto,
  ): Promise<PriceSyncPreview> {
    this.assertNotB2bSession(orderId);
    const plan = await this.plan(this.prisma, tenantId, orderId);
    const outcome = this.outcome(plan, dto, false);
    const blockers: PriceSyncBlocker[] = [];
    if (!plan.applicable) {
      blockers.push({
        code: 'ORDER_PRICE_SYNC_NOT_APPLICABLE',
        message:
          'Sync price applies only to a placed order. Other orders are re-priced when they are saved.',
      });
    }
    await this.collectBlockers(tenantId, plan, outcome, blockers);
    return this.toPreview(plan, outcome, blockers);
  }

  /**
   * Apply Sync price: re-price the lines, delete the chosen tests, recompute the money,
   * and write the audit row - all in one transaction.
   * @param tenantId tenant scope (from JWT)
   * @param branchId the caller's active branch (for sample clean-up history)
   * @param personId the acting person
   * @param actor the request's audit actor (role, branch, IP)
   * @param orderId the order
   * @param dto the user's choices
   * @returns the order as it is after the sync
   * @throws OrderPriceSyncNotApplicableException (409) draft / quote / cancelled
   * @throws OrderAlreadyInvoicedException (409) an invoice exists for the order
   * @throws OrderPriceSyncSettlementLockedException (409) a payment is in a settlement
   * @throws OrderPriceSyncDecisionRequiredException (422) an off-list test has no choice
   * @throws OrderPriceSyncDeleteNotAllowedException (422) Delete chosen where not allowed
   * @throws the branch's discount / TDS exceptions when a kept discount is out of range
   */
  async apply(
    tenantId: string,
    branchId: string | null,
    personId: string,
    actor: OrderAuditActorInput,
    orderId: string,
    dto: ApplyPriceSyncDto,
  ) {
    this.assertNotB2bSession(orderId);
    await this.orderService.findById(orderId, tenantId);
    await this.orderService.assertNotInvoiced(tenantId, orderId, 'update');
    // Outside the transaction (see PreResolved): lists and branch settings.
    const pre = await this.resolveOutsideTransaction(tenantId, orderId);

    await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        // Lock the order and every report of its lines FIRST. A technician saving a
        // result or the lab accepting a sample waits here, then fails its own check
        // instead of slipping in between our eligibility check and the delete.
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND tenant_id = ${tenantId} FOR UPDATE`;
        await tx.$queryRaw`SELECT lr.id FROM lab_reports lr JOIN order_items oi ON oi.id = lr.order_item_id WHERE oi.order_id = ${orderId} AND lr.tenant_id = ${tenantId} AND lr.deleted_at IS NULL FOR UPDATE OF lr`;

        const plan = await this.plan(tx, tenantId, orderId, pre);
        if (!plan.applicable) {
          throw new OrderPriceSyncNotApplicableException(orderId, plan.status);
        }
        if (plan.settlementIds.length > 0) {
          throw new OrderPriceSyncSettlementLockedException(
            orderId,
            plan.settlementIds,
          );
        }
        // What the user was shown must be what is saved: if the order's referral context, its lists, a price or a discount
        // changed since the preview (another user, a second tab), refuse and let them look again. An older client that sends no
        // key keeps the previous behaviour.
        if (
          dto.expectedContextKey != null &&
          dto.expectedContextKey !== plan.contextKey
        ) {
          throw new OrderPriceSyncStaleException(orderId);
        }
        const outcome = this.outcome(plan, dto, true);

        // Money rules on the new numbers (throws the branch's own exceptions).
        this.assertDiscountRules(plan, outcome, pre.settings);

        const now = new Date();
        const before = await this.orderAuditTrail.snapshot(
          tx,
          tenantId,
          orderId,
        );

        // 1. Deleted lines: soft-delete, then let Accession wind down their samples
        //    (the same clean-up an ordinary Update Order removal runs).
        if (outcome.deletedIds.length > 0) {
          await tx.orderItem.updateMany({
            where: { id: { in: outcome.deletedIds }, orderId, tenantId },
            data: { deletedAt: now },
          });
          await this.orderSamples.reconcileForOrderInTx(
            tx,
            tenantId,
            plan.branchId,
            personId,
            orderId,
            { addedItemIds: [], removedItemIds: outcome.deletedIds, now },
          );
        }

        // 2. Kept lines: new price + provenance, discounts as re-computed / cleared.
        const targetListFor = (kind: SyncLineKind) =>
          kind === 'PANEL' ? plan.lists.panelListId : plan.lists.testListId;
        const lineById = new Map(plan.lines.map((l) => [l.id, l]));
        for (const k of outcome.kept) {
          const line = lineById.get(k.id) as PlanLine;
          const data: Prisma.OrderItemUpdateInput = {};
          if (k.repriced) {
            data.unitPrice = k.unitPrice;
            data.rateListId = targetListFor(line.kind);
            data.priceReviewedListId = targetListFor(line.kind);
            data.pricedAt = now;
            data.pricedBy = personId;
          } else if (k.continued) {
            // Kept at its previous price: record where that price came from and that a
            // sync reviewed it, so the "prices not synced" notice goes away.
            data.rateListId = line.priceListId;
            data.priceReviewedListId = targetListFor(line.kind);
            data.pricedAt = now;
            data.pricedBy = personId;
          }
          if (
            !k.repriced &&
            !k.continued &&
            line.status === 'UNCHANGED' &&
            targetListFor(line.kind) != null &&
            line.priceReviewedListId !== targetListFor(line.kind)
          ) {
            // Already priced from the order's list: nothing to re-price, but record that a
            // sync reviewed it, or a line that was once kept at an old price and later came
            // back to this list would stay "not synced" for ever.
            data.priceReviewedListId = targetListFor(line.kind);
          }
          if (
            k.repriced ||
            k.discountCleared ||
            k.discount !== line.discount ||
            k.discountMode !== line.discountMode
          ) {
            data.discount = k.discount;
            data.discountMode = k.discountMode;
            data.discountValue = k.discountValue;
          }
          if (Object.keys(data).length > 0) {
            await tx.orderItem.update({ where: { id: k.id }, data });
          }
        }

        // 3. The order's own lists follow its (already saved) referral context.
        await tx.order.update({
          where: { id: orderId },
          data: {
            branchLabTestListId: plan.lists.testListId,
            branchLabPanelListId: plan.lists.panelListId,
          },
        });

        // 4. Money: the canonical payment row carries the order's snapshot.
        if (
          plan.canonicalPaymentId &&
          outcome.snapshot &&
          plan.isBillGenerated
        ) {
          await tx.paymentDetails.update({
            where: { id: plan.canonicalPaymentId },
            data: {
              totalAmount: outcome.snapshot.totalAmount,
              orderDiscount: outcome.snapshot.orderDiscount,
              orderDiscountMode: outcome.snapshot.orderDiscountMode,
              orderDiscountValue: outcome.snapshot.orderDiscountValue,
              netDiscount: outcome.snapshot.netDiscount,
              netAmount: outcome.snapshot.netAmount,
              payableAmount: outcome.snapshot.payableAmount,
              remainingBalance: outcome.snapshot.remainingBalance,
              tdsDeduction: outcome.snapshot.tdsDeduction,
            },
          });
          await this.recomputeStatuses(tx, tenantId, orderId);
        }
        await recomputeBillStatusInTx(tx, tenantId, orderId);

        // 5. One Order Audit Trail row, in this transaction (old -> new per field and
        //    per line), plus one line per off-list decision. An Apply that changed nothing (the order
        //    was already synced, a double click, a second tab) leaves no row: the trail must not
        //    say prices were synced when nothing moved.
        await this.orderAuditTrail.recordDiffInTx(tx, {
          tenantId,
          actor,
          orderId,
          event: 'PRICES_SYNCED',
          before,
          extraChanges: this.decisionChanges(plan, outcome),
          skipIfNoChanges: true,
        });
      },
      { maxWait: 5000, timeout: 30000 },
    );

    return this.orderService.findById(orderId, tenantId);
  }

  // ───────────────────────────── planning ─────────────────────────────

  /** The referral context of an order as the list resolver's query. */
  private listQueryOf(o: {
    referralPanelId: string | null;
    referredByDoctorId: string | null;
    internalReferralId: string | null;
    externalReferralId: string | null;
    ptCategoryId: string | null;
  }): ResolveListsQueryDto {
    return Object.assign(new ResolveListsQueryDto(), {
      referralPanelId: o.referralPanelId ?? undefined,
      ptCategoryId: o.ptCategoryId ?? undefined,
      referredByDoctorId: o.referredByDoctorId ?? undefined,
      internalReferralId: o.internalReferralId ?? undefined,
      externalReferralId: o.externalReferralId ?? undefined,
    });
  }

  /**
   * Read, outside any transaction, what needs services that use their own database
   * connection: the pricing lists the order's referral context resolves to, and the
   * branch's Registration Settings (for the discount rules). See {@link PreResolved}.
   */
  private async resolveOutsideTransaction(
    tenantId: string,
    orderId: string,
  ): Promise<PreResolved> {
    const o = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: {
        branchId: true,
        referralPanelId: true,
        referredByDoctorId: true,
        internalReferralId: true,
        externalReferralId: true,
        ptCategoryId: true,
      },
    });
    if (!o) throw new OrderNotFoundException(orderId);
    const [lists, settings] = o.branchId
      ? await Promise.all([
          this.referralLists.resolve(tenantId, o.branchId, this.listQueryOf(o)),
          this.registrationSettings.getForBranch(tenantId, o.branchId),
        ])
      : [null, null];
    return { key: listContextKey(o), lists, settings };
  }

  /** A B2B Referral Panel session may never re-price an order. */
  private assertNotB2bSession(orderId: string): void {
    if (getReferralPanelId()) {
      throw new ReferralPanelAccessDeniedException('order', orderId);
    }
  }

  /**
   * Read everything the decision needs: the order and its live lines, the lists its
   * referral context resolves to now, the new list's matching rows, the lab status of
   * each off-list line, settlements holding its payments, and its money snapshot.
   */
  private async plan(
    client: SyncClient,
    tenantId: string,
    orderId: string,
    pre?: PreResolved,
  ): Promise<Plan> {
    const order = await client.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: {
        id: true,
        orderCode: true,
        branchId: true,
        status: true,
        isEmergencyPricing: true,
        isBillGenerated: true,
        cancellationCharge: true,
        referralPanelId: true,
        referredByDoctorId: true,
        internalReferralId: true,
        externalReferralId: true,
        ptCategoryId: true,
        branchLabTestListId: true,
        branchLabPanelListId: true,
        appointment: { select: { status: true } },
        items: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            branchLabTestId: true,
            branchLabPanelId: true,
            direct: true,
            unitPrice: true,
            discount: true,
            discountMode: true,
            discountValue: true,
            rateListId: true,
            priceReviewedListId: true,
            branchLabTest: {
              select: {
                listId: true,
                sourceLabTestId: true,
                testName: true,
                testCode: true,
              },
            },
            branchLabPanel: {
              select: {
                listId: true,
                sourceLabPanelId: true,
                panelName: true,
                panelCode: true,
              },
            },
          },
        },
        payments: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            entryType: true,
            paidAmount: true,
            refundAmount: true,
            refundCharge: true,
            totalAmount: true,
            orderDiscount: true,
            orderDiscountMode: true,
            orderDiscountValue: true,
            netDiscount: true,
            netAmount: true,
            payableAmount: true,
            remainingBalance: true,
            tdsDeduction: true,
          },
        },
      },
    });
    if (!order) {
      // findById ran first on apply; for preview this is the plain not-found.
      throw new OrderNotFoundException(orderId);
    }

    // A tenant-level order with no branch has no branch pricing lists to re-price from
    // (and a branchless row search would match another branch's rows).
    const applicable =
      order.branchId != null &&
      order.status !== OrderStatus.CANCELLED &&
      isActiveOrderForGates({
        effectiveStatus: order.status,
        appointmentStatus: order.appointment?.status ?? null,
        checkIn: false,
      });

    // The lists the order's referral context resolves to NOW (the server decides; the
    // client's list ids are never trusted for re-pricing).
    if (pre && pre.key !== listContextKey(order)) {
      throw new OrderPriceSyncStaleException(orderId);
    }
    const resolved = pre
      ? pre.lists
      : order.branchId
        ? await this.referralLists.resolve(
            tenantId,
            order.branchId,
            this.listQueryOf(order),
          )
        : null;
    const testListId =
      resolved?.branchLabTestListId ?? order.branchLabTestListId ?? null;
    const panelListId =
      resolved?.branchLabPanelListId ?? order.branchLabPanelListId ?? null;
    const [testList, panelList] = await Promise.all([
      testListId
        ? client.branchLabTestList.findFirst({
            where: { id: testListId, tenantId, deletedAt: null },
            select: { name: true },
          })
        : null,
      panelListId
        ? client.branchLabPanelList.findFirst({
            where: { id: panelListId, tenantId, deletedAt: null },
            select: { name: true },
          })
        : null,
    ]);

    // The new list's rows for every source this order's lines stand on.
    const testSources = order.items
      .map((i) => i.branchLabTest?.sourceLabTestId)
      .filter((s): s is string => !!s);
    const panelSources = order.items
      .map((i) => i.branchLabPanel?.sourceLabPanelId)
      .filter((s): s is string => !!s);
    const rowBranchId = order.branchId;
    const [testRows, panelRows] = await Promise.all([
      rowBranchId && testListId && testSources.length > 0
        ? client.branchLabTest.findMany({
            where: {
              tenantId,
              branchId: rowBranchId,
              deletedAt: null,
              listId: testListId,
              sourceLabTestId: { in: testSources },
            },
            select: {
              id: true,
              listId: true,
              sourceLabTestId: true,
              listPrice: true,
              emergencyPrice: true,
              isActive: true,
              isDefault: true,
            },
          })
        : [],
      rowBranchId && panelListId && panelSources.length > 0
        ? client.branchLabPanel.findMany({
            where: {
              tenantId,
              branchId: rowBranchId,
              deletedAt: null,
              listId: panelListId,
              sourceLabPanelId: { in: panelSources },
            },
            select: {
              id: true,
              listId: true,
              sourceLabPanelId: true,
              listPrice: true,
              isActive: true,
              isDefault: true,
            },
          })
        : [],
    ]);
    const testRowList: SyncListRow[] = testRows.map((r) => ({
      id: r.id,
      listId: r.listId,
      sourceId: r.sourceLabTestId,
      listPrice: r.listPrice,
      emergencyPrice: r.emergencyPrice,
      isActive: r.isActive,
      isDefault: r.isDefault,
    }));
    const panelRowList: SyncListRow[] = panelRows.map((r) => ({
      id: r.id,
      listId: r.listId,
      sourceId: r.sourceLabPanelId,
      listPrice: r.listPrice,
      isActive: r.isActive,
      isDefault: r.isDefault,
    }));

    // Classify every live line.
    const lines: PlanLine[] = order.items.map((i) => {
      const kind: SyncLineKind = i.branchLabTestId
        ? 'TEST'
        : i.branchLabPanelId
          ? 'PANEL'
          : 'DIRECT';
      const rowListId =
        i.branchLabTest?.listId ?? i.branchLabPanel?.listId ?? null;
      const priceListId = currentPriceListOf({
        rateListId: i.rateListId,
        rowListId,
      });
      const sourceId =
        kind === 'TEST'
          ? (i.branchLabTest?.sourceLabTestId ?? null)
          : kind === 'PANEL'
            ? (i.branchLabPanel?.sourceLabPanelId ?? null)
            : null;
      const targetListId = kind === 'PANEL' ? panelListId : testListId;
      const targetRow = findTargetRow(
        kind === 'PANEL' ? panelRowList : testRowList,
        sourceId,
        targetListId,
      );
      const verdict = classifyLine({
        kind,
        priceListId,
        targetListId,
        targetRow,
        emergencyPricing: order.isEmergencyPricing,
      });
      return {
        id: i.id,
        kind,
        name:
          i.branchLabTest?.testName ??
          i.branchLabPanel?.panelName ??
          i.direct ??
          'Item',
        code: i.branchLabTest?.testCode ?? i.branchLabPanel?.panelCode ?? null,
        branchLabTestId: i.branchLabTestId,
        branchLabPanelId: i.branchLabPanelId,
        direct: i.direct,
        unitPrice: i.unitPrice,
        discount: toNum(i.discount),
        discountMode: i.discountMode,
        discountValue: i.discountValue,
        rateListId: i.rateListId,
        priceReviewedListId: i.priceReviewedListId,
        rowListId,
        priceListId,
        status: verdict.status,
        newPrice: verdict.newPrice,
        targetRowId: targetRow?.id ?? null,
        canDelete: null,
        deleteBlockReason: null,
        deleteBlockMessage: null,
      };
    });

    // Delete eligibility of the off-list lines, from the lab's own records.
    const offListIds = lines
      .filter((l) => l.status === 'OFF_LIST')
      .map((l) => l.id);
    if (offListIds.length > 0) {
      const [reports, links] = await Promise.all([
        client.labReport.findMany({
          where: {
            orderItemId: { in: offListIds },
            tenantId,
            deletedAt: null,
          },
          select: {
            orderItemId: true,
            status: true,
            lastReleasedVersionId: true,
          },
        }),
        client.orderSampleTest.findMany({
          where: {
            orderItemId: { in: offListIds },
            tenantId,
            deletedAt: null,
            sample: { deletedAt: null },
          },
          select: { orderItemId: true, sample: { select: { status: true } } },
        }),
      ]);
      const reportsByItem = new Map<string, LabReportStatus[]>();
      for (const r of reports) {
        const list = reportsByItem.get(r.orderItemId) ?? [];
        list.push(effectiveReportStatus(r));
        reportsByItem.set(r.orderItemId, list);
      }
      const samplesByItem = new Map<string, SampleStatus[]>();
      for (const l of links) {
        const list = samplesByItem.get(l.orderItemId) ?? [];
        list.push(l.sample.status);
        samplesByItem.set(l.orderItemId, list);
      }
      for (const line of lines) {
        if (line.status !== 'OFF_LIST') continue;
        const e = deleteEligibility({
          reportStatuses: reportsByItem.get(line.id) ?? [],
          sampleStatuses: samplesByItem.get(line.id) ?? [],
        });
        line.canDelete = e.canDelete;
        line.deleteBlockReason = e.reason;
        line.deleteBlockMessage = e.message;
      }
    }

    // A payment of this order reserved in a pending / approved settlement.
    const settlementIds = await settlementsHoldingOrderPayments(
      client,
      tenantId,
      orderId,
    );

    // Money: the canonical (first) PAYMENT row carries the order's snapshot.
    const paymentRows = order.payments.filter(
      (p) => p.entryType === PaymentEntryType.PAYMENT,
    );
    const canonical = paymentRows[0] ?? null;
    const paidSum = order.payments.reduce((s, p) => s + toNum(p.paidAmount), 0);
    const refundSum = order.payments.reduce(
      (s, p) => s + toNum(p.refundAmount),
      0,
    );
    const refundChargeSum = order.payments.reduce(
      (s, p) => s + toNum(p.refundCharge),
      0,
    );
    const effectivePaid = computeEffectivePaid(
      paidSum,
      toNum(order.cancellationCharge),
      refundSum,
      refundChargeSum,
    );

    // The payer the order will have: the new panel's own client type (the same field
    // Create Order uses to label the order).
    let payerType: Plan['payerType'] = null;
    if (order.referralPanelId) {
      const panel = await client.referralPanel.findFirst({
        where: { id: order.referralPanelId, tenantId, deletedAt: null },
        select: { clientType: true },
      });
      payerType =
        panel?.clientType === ReferralClientType.POSTPAID
          ? 'CREDIT'
          : panel?.clientType === ReferralClientType.PREPAID
            ? 'PREPAID'
            : panel
              ? 'CASH'
              : null;
    }

    return {
      orderId: order.id,
      orderCode: order.orderCode,
      branchId: order.branchId,
      status: order.status,
      applicable,
      emergencyPricing: order.isEmergencyPricing,
      isBillGenerated: order.isBillGenerated,
      referralPanelId: order.referralPanelId,
      lists: {
        testListId,
        panelListId,
        testListName: testList?.name ?? null,
        panelListName: panelList?.name ?? null,
      },
      lines,
      settlementIds,
      payerType,
      patientPaid: roundToTwoDecimalPlaces(Math.max(effectivePaid, 0)),
      paidTotal: roundToTwoDecimalPlaces(Math.max(effectivePaid, 0)),
      canonicalPaymentId: canonical?.id ?? null,
      contextKey: planContextKey(
        listContextKey(order),
        { testListId, panelListId },
        lines,
        canonical ? toNum(canonical.orderDiscount) : 0,
      ),
      stored: canonical
        ? {
            totalAmount: toNum(canonical.totalAmount),
            orderDiscount: toNum(canonical.orderDiscount),
            orderDiscountMode: canonical.orderDiscountMode ?? null,
            orderDiscountValue:
              canonical.orderDiscountValue == null
                ? null
                : toNum(canonical.orderDiscountValue),
            netDiscount: toNum(canonical.netDiscount),
            netAmount: toNum(canonical.netAmount),
            payableAmount: toNum(canonical.payableAmount),
            remainingBalance: toNum(canonical.remainingBalance),
            tdsDeduction: toNum(canonical.tdsDeduction),
          }
        : null,
      cancellationCharge: toNum(order.cancellationCharge),
    };
  }

  // ───────────────────────────── outcome ─────────────────────────────

  /**
   * Turn the user's choices into the concrete result: which lines are kept (and at what
   * price / discount), which are deleted, and the order's new money snapshot.
   * @param plan what was read
   * @param dto the user's choices
   * @param strict apply: every off-list line needs a choice and Delete must be allowed
   *   (throws); preview: a missing choice means Continue, Delete is shown as chosen
   */
  private outcome(
    plan: Plan,
    dto: ApplyPriceSyncDto,
    strict: boolean,
  ): Outcome {
    const decisions = new Map<string, PriceSyncDecision>();
    for (const d of dto.decisions ?? [])
      decisions.set(d.orderItemId, d.decision);
    const clearLine = new Set(dto.clearLineDiscountItemIds ?? []);

    if (strict) {
      const missing = plan.lines
        .filter((l) => l.status === 'OFF_LIST' && !decisions.has(l.id))
        .map((l) => l.id);
      if (missing.length > 0) {
        throw new OrderPriceSyncDecisionRequiredException(missing);
      }
      for (const l of plan.lines) {
        if (
          l.status === 'OFF_LIST' &&
          decisions.get(l.id) === PriceSyncDecision.DELETE &&
          !l.canDelete
        ) {
          throw new OrderPriceSyncDeleteNotAllowedException(
            l.id,
            l.name,
            l.deleteBlockReason ?? 'SAMPLE_ACCEPTED',
            l.deleteBlockMessage ?? 'This test cannot be removed.',
          );
        }
      }
    }

    const kept: Outcome['kept'] = [];
    const deletedIds: string[] = [];
    for (const l of plan.lines) {
      const decision =
        l.status === 'OFF_LIST'
          ? (decisions.get(l.id) ?? PriceSyncDecision.CONTINUE)
          : null;
      if (decision === PriceSyncDecision.DELETE) {
        deletedIds.push(l.id);
        continue;
      }
      const repriced = l.status === 'REPRICED' && l.newPrice != null;
      const unitPrice = repriced ? (l.newPrice as number) : l.unitPrice;
      const cleared = clearLine.has(l.id) && l.discount > 0;
      const discount = cleared
        ? 0
        : repriced
          ? recomputeLineDiscount(unitPrice, {
              discount: l.discount,
              discountMode: l.discountMode,
              discountValue: l.discountValue,
            })
          : l.discount;
      kept.push({
        id: l.id,
        unitPrice,
        discount,
        discountMode: cleared ? null : l.discountMode,
        discountValue: cleared ? null : l.discountValue,
        repriced,
        continued: decision === PriceSyncDecision.CONTINUE,
        discountCleared: cleared,
      });
    }

    if (strict && plan.lines.length > 0 && kept.length === 0) {
      throw new OrderPriceSyncNoLinesLeftException(plan.orderId);
    }

    const paid = plan.paidTotal;
    const current: PriceSyncTotals = plan.stored
      ? {
          gross: plan.stored.totalAmount,
          discount: plan.stored.netDiscount,
          net: plan.stored.netAmount,
          payable: plan.stored.payableAmount,
          balance: roundToTwoDecimalPlaces(
            Math.max(plan.stored.payableAmount - paid, 0),
          ),
        }
      : this.totalsFromLines(
          plan.lines.map((l) => ({
            unitPrice: l.unitPrice,
            discount: l.discount,
          })),
          paid,
        );

    let snapshot: SyncMoneySnapshot | null = null;
    let afterSync: PriceSyncTotals;
    if (plan.stored) {
      const stored: SyncMoneySnapshot = dto.clearOrderDiscount
        ? {
            ...plan.stored,
            orderDiscount: 0,
            orderDiscountMode: null,
            orderDiscountValue: null,
          }
        : plan.stored;
      snapshot = recomputeSnapshot({
        stored,
        lines: kept.map((k) => ({
          unitPrice: k.unitPrice,
          discount: k.discount,
        })),
        paidTotal: paid,
      });
      afterSync = {
        gross: snapshot.totalAmount,
        discount: snapshot.netDiscount,
        net: snapshot.netAmount,
        payable: snapshot.payableAmount,
        balance: snapshot.remainingBalance,
      };
    } else {
      afterSync = this.totalsFromLines(
        kept.map((k) => ({ unitPrice: k.unitPrice, discount: k.discount })),
        paid,
      );
    }
    return { kept, deletedIds, decisions, snapshot, current, afterSync };
  }

  /** Totals for an order that carries no money snapshot (no bill generated). */
  private totalsFromLines(
    lines: { unitPrice: number; discount: number }[],
    paid: number,
  ): PriceSyncTotals {
    const gross = roundToTwoDecimalPlaces(
      lines.reduce((s, l) => s + l.unitPrice, 0),
    );
    const discount = roundToTwoDecimalPlaces(
      lines.reduce((s, l) => s + l.discount, 0),
    );
    const net = roundToTwoDecimalPlaces(Math.max(gross - discount, 0));
    return {
      gross,
      discount,
      net,
      payable: net,
      balance: roundToTwoDecimalPlaces(Math.max(net - paid, 0)),
    };
  }

  // ───────────────────────────── checks ─────────────────────────────

  /** Re-run the branch's discount / TDS rules on the new numbers (throws on a breach). */
  private assertDiscountRules(
    plan: Plan,
    outcome: Outcome,
    settings: RegistrationSetting | null,
  ): void {
    if (!plan.branchId || !outcome.snapshot) return;
    const byId = new Map(plan.lines.map((l) => [l.id, l]));
    const items: OrderItemDto[] = [];
    const itemPrices = new Map<string, number>();
    for (const k of outcome.kept) {
      const line = byId.get(k.id) as PlanLine;
      items.push({
        branchLabTestId: line.branchLabTestId ?? undefined,
        branchLabPanelId: line.branchLabPanelId ?? undefined,
        direct: line.direct ?? undefined,
        unitPrice: k.unitPrice,
        discount: k.discount,
        discountMode: k.discountMode ?? undefined,
        discountValue: k.discountValue ?? undefined,
      });
      const key = line.branchLabTestId ?? line.branchLabPanelId;
      if (key) itemPrices.set(key, k.unitPrice);
    }
    this.orderService.assertDiscountAndTdsRules({
      status: OrderStatus.ORDER,
      branchId: plan.branchId,
      settings,
      items,
      payments: [
        {
          netAmount: outcome.snapshot.netAmount,
          paidAmount: plan.paidTotal,
          orderDiscount: outcome.snapshot.orderDiscount,
          tdsDeduction: outcome.snapshot.tdsDeduction,
        },
      ],
      itemPrices,
    });
  }

  /** Everything that would stop Apply, as messages for the dialog (preview only). */
  private async collectBlockers(
    tenantId: string,
    plan: Plan,
    outcome: Outcome,
    blockers: PriceSyncBlocker[],
  ): Promise<void> {
    if (plan.applicable) {
      try {
        await this.orderService.assertNotInvoiced(
          tenantId,
          plan.orderId,
          'update',
        );
      } catch (e) {
        if (e instanceof KaltrosException) {
          blockers.push({ code: e.errorCode, message: this.messageOf(e) });
        } else {
          throw e;
        }
      }
    }
    if (plan.settlementIds.length > 0) {
      blockers.push({
        code: 'ORDER_PRICE_SYNC_SETTLEMENT_LOCKED',
        message:
          'A payment of this order is already in a settlement, so its panel cannot be re-priced. Reject the settlement first, then try again.',
      });
    }
    for (const l of plan.lines) {
      if (
        l.status === 'OFF_LIST' &&
        outcome.decisions.get(l.id) === PriceSyncDecision.DELETE &&
        !l.canDelete
      ) {
        blockers.push({
          code: 'ORDER_PRICE_SYNC_DELETE_NOT_ALLOWED',
          message: `${l.name}: ${l.deleteBlockMessage ?? 'This test cannot be removed.'}`,
        });
      }
    }
    if (plan.lines.length > 0 && outcome.kept.length === 0) {
      blockers.push({
        code: 'ORDER_PRICE_SYNC_NO_LINES_LEFT',
        message:
          'An order must keep at least one test. Choose Continue at previous price for at least one test.',
      });
    }
    if (plan.applicable) {
      try {
        const settings = plan.branchId
          ? await this.registrationSettings.getForBranch(
              tenantId,
              plan.branchId,
            )
          : null;
        this.assertDiscountRules(plan, outcome, settings);
      } catch (e) {
        if (e instanceof KaltrosException) {
          blockers.push({ code: e.errorCode, message: this.messageOf(e) });
        } else {
          throw e;
        }
      }
    }
  }

  /** The user-facing message of a Kaltros exception. */
  private messageOf(e: KaltrosException): string {
    const body = e.getResponse() as { error?: { message?: string } };
    return body?.error?.message ?? e.message;
  }

  // ───────────────────────────── output ─────────────────────────────

  private toPreview(
    plan: Plan,
    outcome: Outcome,
    blockers: PriceSyncBlocker[],
  ): PriceSyncPreview {
    const keptById = new Map(outcome.kept.map((k) => [k.id, k]));
    const lines: PriceSyncLine[] = plan.lines.map((l) => {
      const k = keptById.get(l.id);
      const decision =
        l.status === 'OFF_LIST'
          ? (outcome.decisions.get(l.id) ?? PriceSyncDecision.CONTINUE)
          : null;
      return {
        orderItemId: l.id,
        kind: l.kind,
        name: l.name,
        code: l.code,
        status: l.status,
        oldPrice: l.unitPrice,
        newPrice: l.newPrice,
        oldDiscount: l.discount,
        newDiscount: k ? k.discount : 0,
        canDelete: l.status === 'OFF_LIST' ? l.canDelete : null,
        deleteBlockReason: l.deleteBlockReason,
        deleteBlockMessage: l.deleteBlockMessage,
        decision,
        hasManualDiscount: l.discount > 0,
      };
    });

    const warnings: PriceSyncWarning[] = [];
    if (plan.payerType === 'PREPAID') {
      warnings.push({
        code: 'PREPAID_PANEL',
        message:
          "This panel is configured as Prepaid. The system does not hold a wallet balance, so nothing is deducted. This amount will appear as the panel's outstanding and can be invoiced.",
      });
    }
    if (plan.payerType === 'CREDIT' && plan.patientPaid > 0) {
      warnings.push({
        code: 'PATIENT_PAID_ON_CREDIT_PANEL',
        message: `Payments on this order total ${plan.patientPaid}. Under a Credit panel the panel owes the full amount, so the patient's own payments can be refunded (Billings, Refund). Refund only what the patient paid.`,
      });
    }

    return {
      orderId: plan.orderId,
      orderCode: plan.orderCode,
      applicable: plan.applicable,
      pricesSynced: plan.lines.every((l) =>
        isLineSynced({
          kind: l.kind,
          priceReviewedListId: l.priceReviewedListId,
          rateListId: l.rateListId,
          rowListId: l.rowListId,
          orderListId:
            l.kind === 'PANEL' ? plan.lists.panelListId : plan.lists.testListId,
        }),
      ),
      contextKey: plan.contextKey,
      targetLists: plan.lists,
      lines,
      offListCount: lines.filter((l) => l.status === 'OFF_LIST').length,
      orderDiscount: {
        oldAmount: plan.stored?.orderDiscount ?? 0,
        newAmount:
          outcome.snapshot?.orderDiscount ?? plan.stored?.orderDiscount ?? 0,
        isManual: (plan.stored?.orderDiscount ?? 0) > 0,
      },
      payer: { type: plan.payerType, patientPaid: plan.patientPaid },
      totals: { current: outcome.current, afterSync: outcome.afterSync },
      warnings,
      blockers,
    };
  }

  /** The audit lines for each off-list decision ("not in the new list - continued at ..."). */
  private decisionChanges(plan: Plan, outcome: Outcome): OrderAuditChange[] {
    const listName =
      plan.lists.testListName ?? plan.lists.panelListName ?? 'the new list';
    const out: OrderAuditChange[] = [];
    for (const l of plan.lines) {
      if (l.status !== 'OFF_LIST') continue;
      const decision = outcome.decisions.get(l.id);
      const text =
        decision === PriceSyncDecision.DELETE
          ? `${l.name} - not in ${listName} - removed`
          : `${l.name} - not in ${listName} - continued at ${l.unitPrice}`;
      out.push({
        section: 'Order Details',
        field: `sync:${l.id}`,
        label: 'Price sync decision',
        type: 'text',
        change: 'CHANGED',
        oldValue: null,
        newValue: text,
      });
    }
    return out;
  }

  /** Recompute the order's payment / refund status from its ledger (as Update Order does). */
  private async recomputeStatuses(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const ledger = await tx.paymentDetails.aggregate({
      where: { orderId, tenantId, deletedAt: null },
      _sum: {
        paidAmount: true,
        netAmount: true,
        refundAmount: true,
        refundCharge: true,
      },
    });
    const orderRow = await tx.order.findUnique({
      where: { id: orderId },
      select: { cancellationCharge: true },
    });
    const paidSum = toNum(ledger._sum.paidAmount);
    const netSum = toNum(ledger._sum.netAmount);
    const refundSum = toNum(ledger._sum.refundAmount);
    const refundChargeSum = toNum(ledger._sum.refundCharge);
    const cancellationCharge = toNum(orderRow?.cancellationCharge);
    const effectivePaid = computeEffectivePaid(
      paidSum,
      cancellationCharge,
      refundSum,
      refundChargeSum,
    );
    await tx.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: derivePaymentStatus(netSum, effectivePaid),
        refundStatus: deriveRefundStatus(
          paidSum,
          cancellationCharge,
          refundSum,
          refundChargeSum,
        ),
      },
    });
  }
}
