import { Injectable } from '@nestjs/common';
import {
  InvoicePartyType,
  InvoicePaymentStatus,
  OrderKind,
  OrderSection,
  OrderStatus,
  PaymentEntryType,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { getReferralPanelId } from '../../prisma/tenant-context';
import { PaginatedResult } from '../../common/dto/response.dto';
import { toNum } from '../../common/utils/decimal-to-number.util';
import { roundToTwoDecimalPlaces } from '../../common/utils/round-to-two-decimal-places.util';
import {
  FinancePaymentsSummary,
  PaymentLedgerItem,
  PaymentLedgerStatus,
  paymentModeLabel,
} from './entities/finance-payment.entity';
import {
  FinancePaymentsSummaryQueryDto,
  PaymentLedgerStatusFilter,
} from './dto/finance-payments-summary-query.dto';
import { ListFinancePaymentsDto } from './dto/list-finance-payments.dto';
import { FinancePaymentBranchNotFoundException } from './exceptions/finance-payments.exceptions';

/** `include` for a Direct (order) payment row → everything the ledger renders. */
const DIRECT_INCLUDE = {
  order: {
    select: {
      id: true,
      orderCode: true,
      billId: true,
      status: true,
      createdBy: true,
      patient: {
        select: {
          firstName: true,
          middleName: true,
          lastName: true,
          mobile: true,
        },
      },
      referralPanel: { select: { name: true } },
      referredByDoctor: { select: { firstName: true, lastName: true } },
      internalReferral: { select: { fullName: true } },
      externalReferral: { select: { name: true } },
    },
  },
} satisfies Prisma.PaymentDetailsInclude;

type DirectRow = Prisma.PaymentDetailsGetPayload<{
  include: typeof DIRECT_INCLUDE;
}>;

/** `include` for an Invoice payment row → everything the ledger renders. */
const INVOICE_INCLUDE = {
  invoice: {
    select: {
      id: true,
      invoiceNo: true,
      paymentStatus: true,
      partyType: true,
      partyName: true,
      partyMobile: true,
    },
  },
} satisfies Prisma.InvoicePaymentInclude;

type InvoiceRow = Prisma.InvoicePaymentGetPayload<{
  include: typeof INVOICE_INCLUDE;
}>;

/** Mutable accumulator for the summary mode buckets. */
interface ModeBuckets {
  cash: number;
  upi: number;
  bankTransfer: number;
  debitCard: number;
  creditCard: number;
}

/**
 * Order-relation filter that scopes a Direct payment to one service section,
 * mirroring `OrderService.buildOrderWhere` exactly so the Payments ledger agrees
 * with the Finance reports. A combined CHILD sub-order is matched by its `section`
 * field ALONE (so the two children of a combined order are mutually exclusive even
 * if a stray cross-section item lands on one, and a refund-pending child still
 * counts); a non-CHILD (STANDALONE) order is matched by its ITEMS. RADIOLOGY =
 * radiology test/panel items; DIAGNOSTICS = lab test/panel or free-text `direct`.
 */
function sectionOrderWhere(
  section: 'DIAGNOSTICS' | 'RADIOLOGY',
): Prisma.OrderWhereInput {
  const itemTypes: Prisma.OrderItemWhereInput['OR'] =
    section === 'RADIOLOGY'
      ? [
          { branchRadiologyTestId: { not: null } },
          { branchRadiologyPanelId: { not: null } },
        ]
      : [
          { branchLabTestId: { not: null } },
          { branchLabPanelId: { not: null } },
          { direct: { not: null } },
        ];
  return {
    OR: [
      {
        orderKind: OrderKind.CHILD,
        section:
          section === 'RADIOLOGY'
            ? OrderSection.RADIOLOGY
            : OrderSection.DIAGNOSTICS,
      },
      {
        orderKind: { not: OrderKind.CHILD },
        items: { some: { deletedAt: null, OR: itemTypes } },
      },
    ],
  };
}

/**
 * Matches an invoice-allocation `PaymentDetails` row (one written by
 * `InvoiceAllocationService` to carry a receipt's share onto one of the invoice's
 * orders) that belongs to the given section AND holds money for it. Used to (a)
 * select the invoice receipts that touched a section and (b) sum a receipt's
 * section share. A row is "money for this section" when it is active with a positive
 * `paidAmount`, or reverted but still carrying the preserved `revertedAmount`.
 */
function sectionAllocationWhere(
  section: 'DIAGNOSTICS' | 'RADIOLOGY',
): Prisma.PaymentDetailsWhereInput {
  return {
    deletedAt: null,
    order: sectionOrderWhere(section),
    OR: [{ paidAmount: { gt: 0 } }, { revertedAmount: { gt: 0 } }],
  };
}

/**
 * Finance → Payments consolidated ledger. Merges the two payment sources — order
 * payments (`PaymentDetails`, Direct) and invoice receipts (`InvoicePayment`,
 * Invoice) — into one filterable, paginated view, plus a summary aggregate for
 * the KPI cards. Read-only + tenant-scoped (Prisma-direct; the RLS extension sets
 * the tenant GUC per op). Money is whole rupees in both sources, so amounts merge
 * without conversion.
 *
 * Status is mostly **derived**: a REFUND ledger row → `REFUNDED`; a payment whose
 * parent order/invoice is CANCELLED → `CANCELLED`; otherwise `COMPLETED`. The one
 * per-row state is `REVERTED` — a single payment reverted without cancelling its
 * parent. A reverted row stays active (`deletedAt` NULL) with its money zeroed and
 * `revertedAt` set, so the active-status filters/buckets exclude it (via
 * `revertedAt: null`) while it still shows under `REVERTED` with its preserved
 * `revertedAmount`. Writes (record / revert) reuse the existing order,
 * payment-details and invoice endpoints — this module never mutates.
 */
@Injectable()
export class FinancePaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * List ledger rows (offset pagination) merged from both sources, newest first.
   * Honours every filter incl. `mode` and `status`. Pagination merges the top
   * `page*limit` of each source and slices — correct totals via per-source counts.
   * @param tenantId tenant scope (from JWT)
   * @param query filters + pagination
   * @returns a page of unified ledger items
   * @throws FinancePaymentBranchNotFoundException if a `branchId` filter is not in the tenant
   */
  async findAll(
    tenantId: string,
    query: ListFinancePaymentsDto,
  ): Promise<PaginatedResult<PaymentLedgerItem>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // B2B Referral Panel isolation: a B2B session may only ever see its own
    // panel's ledger, regardless of any client-supplied filter. Both
    // directBaseWhere and invoiceBaseWhere already honour query.referralPanelId.
    const panelId = getReferralPanelId();
    if (panelId) {
      query.referralPanelId = panelId;
    }
    await this.assertBranch(tenantId, query.branchId);

    const useDirect = query.type !== 'INVOICE';
    // Invoices have no refund concept in the ledger → skip them when filtering to REFUNDED.
    const invoiceBase =
      query.type !== 'DIRECT' && query.status !== 'REFUNDED'
        ? this.invoiceBaseWhere(tenantId, query)
        : null;

    const take = page * limit;
    // Server-side sort: only `dateTime` (= `createdAt`) is consistently sortable
    // across both merged sources. Direction applies to BOTH source reads AND the
    // in-memory merge so the `take: page*limit` prefix stays a valid total order.
    const dir: 'asc' | 'desc' = query.sortOrder === 'asc' ? 'asc' : 'desc';
    const directWhere = useDirect
      ? this.directRecordsWhere(tenantId, query)
      : null;
    // invoiceBase === null also covers an impossible referral combo (see builder).
    const invoiceWhere = invoiceBase
      ? this.composeInvoiceRecordsWhere(invoiceBase, query)
      : null;

    const [directRows, directCount, invoiceRows, invoiceCount] =
      await Promise.all([
        directWhere
          ? this.prisma.paymentDetails.findMany({
              where: directWhere,
              include: DIRECT_INCLUDE,
              // `id` tiebreaker makes the ordering a TOTAL order so each page's
              // `take: page*limit` prefix is stable — otherwise rows sharing a
              // `createdAt` shuffle between fetches and the merge-slice below
              // drops/duplicates rows at page boundaries (breaks batch export).
              orderBy: [{ createdAt: dir }, { id: 'desc' }],
              take,
            })
          : Promise.resolve([] as DirectRow[]),
        directWhere
          ? this.prisma.paymentDetails.count({ where: directWhere })
          : Promise.resolve(0),
        invoiceWhere
          ? this.prisma.invoicePayment.findMany({
              where: invoiceWhere,
              include: INVOICE_INCLUDE,
              // Total order (see paymentDetails above) so page prefixes are stable.
              orderBy: [{ createdAt: dir }, { id: 'desc' }],
              take,
            })
          : Promise.resolve([] as InvoiceRow[]),
        invoiceWhere
          ? this.prisma.invoicePayment.count({ where: invoiceWhere })
          : Promise.resolve(0),
      ]);

    // Sort by the SAME total order the sources are fetched with — full-precision
    // `createdAt` then `id` — NOT the minute-precision `dateTime` display string.
    // Sorting on the coarser display value reintroduces the tie instability the
    // DB `orderBy` fixes, so the merged page prefix must key off `createdAt`/`id`.
    const merged = [
      ...directRows.map((r) => ({
        item: this.mapDirect(r),
        at: r.createdAt.getTime(),
        id: r.id,
      })),
      ...invoiceRows.map((r) => ({
        item: this.mapInvoice(r),
        at: r.createdAt.getTime(),
        id: r.id,
      })),
    ].sort(
      (a, b) =>
        (dir === 'asc' ? a.at - b.at : b.at - a.at) ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
    const pageItems = merged.slice((page - 1) * limit, take).map((m) => m.item);
    await this.resolveNamesInPlace(tenantId, pageItems);
    // Under a section filter, an invoice receipt's displayed amount is narrowed to
    // the money it actually placed on this section's orders (its allocation share),
    // so the row shows the Radiology/Diagnostics part rather than the whole receipt.
    if (query.section) {
      await this.applyInvoiceSectionAmounts(tenantId, query.section, pageItems);
    }

    return {
      data: pageItems,
      total: directCount + invoiceCount,
      page,
      limit,
    };
  }

  /**
   * Narrow each INVOICE ledger item's `amount` to the share it placed on one
   * section, read from its per-order allocation rows (`PaymentDetails` with
   * `invoicePaymentId`): an active receipt shows Σ `paidAmount − tdsDeduction` (the
   * cash part, so Radiology + Diagnostics reconcile to the whole receipt); a reverted
   * receipt shows Σ `revertedAmount` (the preserved section share). Direct items are
   * already section-scoped by the query and are left untouched. One grouped read.
   * @param tenantId tenant scope
   * @param section the selected service section
   * @param items the page's ledger items (mutated in place)
   */
  private async applyInvoiceSectionAmounts(
    tenantId: string,
    section: 'DIAGNOSTICS' | 'RADIOLOGY',
    items: PaymentLedgerItem[],
  ): Promise<void> {
    const receiptIds = items
      .filter((i) => i.type === 'INVOICE')
      .map((i) => i.paymentId);
    if (receiptIds.length === 0) return;
    const grouped = await this.prisma.paymentDetails.groupBy({
      by: ['invoicePaymentId'],
      where: {
        tenantId,
        invoicePaymentId: { in: receiptIds },
        deletedAt: null,
        order: sectionOrderWhere(section),
      },
      _sum: { paidAmount: true, tdsDeduction: true, revertedAmount: true },
    });
    const byReceipt = new Map<
      string,
      { active: number; reverted: number }
    >();
    for (const g of grouped) {
      if (!g.invoicePaymentId) continue;
      byReceipt.set(g.invoicePaymentId, {
        active: toNum(g._sum.paidAmount) - toNum(g._sum.tdsDeduction),
        reverted: toNum(g._sum.revertedAmount),
      });
    }
    for (const it of items) {
      if (it.type !== 'INVOICE') continue;
      const share = byReceipt.get(it.paymentId);
      const amount = share
        ? it.status === 'REVERTED'
          ? share.reverted
          : share.active
        : 0;
      it.amount = roundToTwoDecimalPlaces(amount);
    }
  }

  /**
   * KPI totals for the summary cards over the active filters. Ignores `mode` and
   * `status` (it computes the full breakdown), but honours branch/date/type/
   * referral/user/search. Uses `groupBy`/`aggregate` per source.
   * @param tenantId tenant scope (from JWT)
   * @param query the shared filters
   * @returns mode totals + cancelled/refunded counts and amounts
   * @throws FinancePaymentBranchNotFoundException if a `branchId` filter is not in the tenant
   */
  async getSummary(
    tenantId: string,
    query: FinancePaymentsSummaryQueryDto,
  ): Promise<FinancePaymentsSummary> {
    // B2B Referral Panel isolation: the summary cards/counts/totals must be
    // scoped to the active panel too (mirrors findAll). Both base-where builders
    // already honour query.referralPanelId.
    const panelId = getReferralPanelId();
    if (panelId) {
      query.referralPanelId = panelId;
    }
    await this.assertBranch(tenantId, query.branchId);

    const useDirect = query.type !== 'INVOICE';
    const useInvoice = query.type !== 'DIRECT';
    const dBase = this.directBaseWhere(tenantId, query);
    const iBase = useInvoice ? this.invoiceBaseWhere(tenantId, query) : null;

    const buckets: ModeBuckets = {
      cash: 0,
      upi: 0,
      bankTransfer: 0,
      debitCard: 0,
      creditCard: 0,
    };
    let cancelledAmount = 0;
    let cancelledCount = 0;
    let refundedAmount = 0;
    let refundedCount = 0;
    let revertedAmount = 0;
    let revertedCount = 0;

    if (useDirect) {
      const completed = await this.prisma.paymentDetails.groupBy({
        by: ['paymentMode'],
        where: {
          AND: [
            dBase,
            {
              deletedAt: null,
              revertedAt: null,
              entryType: PaymentEntryType.PAYMENT,
              order: { status: { not: OrderStatus.CANCELLED } },
            },
          ],
        },
        _sum: { paidAmount: true },
      });
      for (const g of completed) {
        this.addToBucket(buckets, g.paymentMode, toNum(g._sum.paidAmount));
      }

      const refund = await this.prisma.paymentDetails.aggregate({
        where: {
          AND: [
            dBase,
            {
              deletedAt: null,
              revertedAt: null,
              entryType: PaymentEntryType.REFUND,
            },
          ],
        },
        _sum: { refundAmount: true },
        _count: { _all: true },
      });
      refundedAmount += toNum(refund._sum.refundAmount);
      refundedCount += refund._count._all;

      const cancelled = await this.prisma.paymentDetails.aggregate({
        where: {
          AND: [
            dBase,
            {
              deletedAt: null,
              revertedAt: null,
              entryType: PaymentEntryType.PAYMENT,
              order: { status: OrderStatus.CANCELLED },
            },
          ],
        },
        _sum: { paidAmount: true },
        _count: { _all: true },
      });
      cancelledAmount += toNum(cancelled._sum.paidAmount);
      cancelledCount += cancelled._count._all;

      // Reverted single payments. A reverted row's live money fields are zeroed, so
      // the original figure is read from `revertedAmount`.
      const reverted = await this.prisma.paymentDetails.aggregate({
        where: { AND: [dBase, { revertedAt: { not: null } }] },
        _sum: { revertedAmount: true },
        _count: { _all: true },
      });
      revertedAmount += toNum(reverted._sum.revertedAmount);
      revertedCount += reverted._count._all;
    }

    if (useInvoice && iBase && query.section) {
      // Section scope (combined branches): an invoice is split by its underlying
      // allocation, not counted whole. Sum each receipt's section share from its
      // per-order allocation rows (`PaymentDetails` with `invoicePaymentId`), keyed
      // off the receipt (via the `invoicePayment` relation) so the same date/branch/
      // party/user/search filters apply. Radiology + Diagnostics reconcile to "All".
      const completed = await this.prisma.paymentDetails.groupBy({
        by: ['paymentMode'],
        where: {
          tenantId,
          invoicePaymentId: { not: null },
          deletedAt: null,
          revertedAt: null,
          order: sectionOrderWhere(query.section),
          invoicePayment: {
            AND: [
              iBase,
              {
                deletedAt: null,
                revertedAt: null,
                invoice: {
                  paymentStatus: { not: InvoicePaymentStatus.CANCELLED },
                },
              },
            ],
          },
        },
        // The cash part of the share (paid − TDS); the receipt amount is net of TDS.
        _sum: { paidAmount: true, tdsDeduction: true },
      });
      for (const g of completed) {
        this.addToBucket(
          buckets,
          g.paymentMode,
          toNum(g._sum.paidAmount) - toNum(g._sum.tdsDeduction),
        );
      }

      // An invoice can only be cancelled with zero live receipts, so there is no
      // live "cancelled invoice" money to attribute to a section — nothing to add.

      // Reverted receipts: the section share from each row's preserved
      // `revertedAmount`, counting DISTINCT receipts (group by the receipt).
      const reverted = await this.prisma.paymentDetails.groupBy({
        by: ['invoicePaymentId'],
        where: {
          tenantId,
          invoicePaymentId: { not: null },
          revertedAt: { not: null },
          order: sectionOrderWhere(query.section),
          invoicePayment: { AND: [iBase, { revertedAt: { not: null } }] },
        },
        _sum: { revertedAmount: true },
      });
      for (const g of reverted) revertedAmount += toNum(g._sum.revertedAmount);
      revertedCount += reverted.length;
    } else if (useInvoice && iBase) {
      const completed = await this.prisma.invoicePayment.groupBy({
        by: ['paymentMode'],
        where: {
          AND: [
            iBase,
            {
              deletedAt: null,
              revertedAt: null,
              invoice: {
                paymentStatus: { not: InvoicePaymentStatus.CANCELLED },
              },
            },
          ],
        },
        _sum: { amount: true },
      });
      for (const g of completed) {
        this.addToBucket(buckets, g.paymentMode, g._sum.amount ?? 0);
      }

      const cancelled = await this.prisma.invoicePayment.aggregate({
        where: {
          AND: [
            iBase,
            {
              deletedAt: null,
              revertedAt: null,
              invoice: { paymentStatus: InvoicePaymentStatus.CANCELLED },
            },
          ],
        },
        _sum: { amount: true },
        _count: { _all: true },
      });
      cancelledAmount += cancelled._sum.amount ?? 0;
      cancelledCount += cancelled._count._all;

      // A reverted receipt's live `amount` is zeroed — read `revertedAmount`.
      const reverted = await this.prisma.invoicePayment.aggregate({
        where: { AND: [iBase, { revertedAt: { not: null } }] },
        _sum: { revertedAmount: true },
        _count: { _all: true },
      });
      revertedAmount += reverted._sum.revertedAmount ?? 0;
      revertedCount += reverted._count._all;
    }

    const totalPayments = roundToTwoDecimalPlaces(
      buckets.cash +
        buckets.upi +
        buckets.bankTransfer +
        buckets.debitCard +
        buckets.creditCard,
    );

    return {
      totalPayments,
      cash: roundToTwoDecimalPlaces(buckets.cash),
      upi: roundToTwoDecimalPlaces(buckets.upi),
      bankTransfer: roundToTwoDecimalPlaces(buckets.bankTransfer),
      debitCard: roundToTwoDecimalPlaces(buckets.debitCard),
      creditCard: roundToTwoDecimalPlaces(buckets.creditCard),
      cancelledCount,
      cancelledAmount: roundToTwoDecimalPlaces(cancelledAmount),
      refundedCount,
      refundedAmount: roundToTwoDecimalPlaces(refundedAmount),
      revertedCount,
      revertedAmount: roundToTwoDecimalPlaces(revertedAmount),
    };
  }

  // ── where builders ──────────────────────────────────────────────────────────

  /**
   * Shared Direct-source filters (branch, date, referral, user, search) — no
   * `mode`/`status` and **no visibility** (`deletedAt`/`revertedAt`): each caller
   * layers its own visibility clause on top (the summary buckets want active-only;
   * the records list also surfaces reverted rows). Keeping visibility out of the
   * base is what lets a reverted (soft-deleted) row show in the "Reverted" tab
   * while still being excluded from the collected-total buckets.
   */
  private directBaseWhere(
    tenantId: string,
    q: FinancePaymentsSummaryQueryDto,
  ): Prisma.PaymentDetailsWhereInput {
    const where: Prisma.PaymentDetailsWhereInput = {
      tenantId,
      // Rows the system wrote to carry an invoice receipt onto the invoice's orders
      // are not separate payments: the receipt itself is already listed (and summed)
      // from the invoice side, so counting these too would double every invoice
      // receipt.
      invoicePaymentId: null,
    };
    const and: Prisma.PaymentDetailsWhereInput[] = [];

    // Multi-branch selection wins; else a single branch; else all tenant branches
    // (tenant-wide default). Every branch is ANDed with `tenantId`, so a foreign id
    // matches nothing.
    if (q.branchIds && q.branchIds.length > 0) {
      where.branchId = { in: q.branchIds };
    } else if (q.branchId) {
      where.branchId = q.branchId;
    }

    const range = this.dateRange(q.dateFrom, q.dateTo);
    if (range) {
      // Transaction date = paymentDate ?? createdAt.
      and.push({
        OR: [{ paymentDate: range }, { paymentDate: null, createdAt: range }],
      });
    }

    const orderWhere: Prisma.OrderWhereInput = {};
    if (q.referralPanelId) orderWhere.referralPanelId = q.referralPanelId;
    if (q.referredByDoctorId)
      orderWhere.referredByDoctorId = q.referredByDoctorId;
    if (q.internalReferralId)
      orderWhere.internalReferralId = q.internalReferralId;
    if (q.externalReferralId)
      orderWhere.externalReferralId = q.externalReferralId;
    if (q.userId) orderWhere.createdBy = q.userId;
    if (Object.keys(orderWhere).length) where.order = orderWhere;

    // Section scope (combined branches). A Direct payment belongs to one order:
    // its section is matched exactly as `OrderService.buildOrderWhere` matches it
    // — a CHILD sub-order pinned to this section (catches a refund-pending child
    // emptied of items), OR any order carrying this section's items (the common
    // case, incl. single-section standalones). Added only when `section` is set,
    // so the default ledger query is untouched. Invoice receipts are NOT
    // section-scoped and are handled by `invoiceBaseWhere` (unchanged).
    if (q.section) and.push({ order: sectionOrderWhere(q.section) });

    const s = q.search?.trim();
    if (s) {
      and.push({
        OR: [
          { id: { contains: s, mode: 'insensitive' } },
          { reference: { contains: s, mode: 'insensitive' } },
          { order: { billId: { contains: s, mode: 'insensitive' } } },
          { order: { orderCode: { contains: s, mode: 'insensitive' } } },
          {
            order: {
              patient: { firstName: { contains: s, mode: 'insensitive' } },
            },
          },
          {
            order: {
              patient: { lastName: { contains: s, mode: 'insensitive' } },
            },
          },
          { order: { patient: { mobile: { contains: s } } } },
        ],
      });
    }

    if (and.length) where.AND = and;
    return where;
  }

  /**
   * Shared Invoice-source filters (no `mode`/`status` and **no visibility** — see
   * {@link directBaseWhere}). Returns `null` when the referral filters can never
   * match an invoice (an invoice bills exactly one party dimension, so >1 distinct
   * referral filter is unsatisfiable).
   */
  private invoiceBaseWhere(
    tenantId: string,
    q: FinancePaymentsSummaryQueryDto,
  ): Prisma.InvoicePaymentWhereInput | null {
    const where: Prisma.InvoicePaymentWhereInput = {
      tenantId,
    };
    const and: Prisma.InvoicePaymentWhereInput[] = [];

    // Multi-branch selection wins; else a single branch; else all tenant branches.
    // (Invoice receipts carry their own `branchId`, so they scope the same way.)
    if (q.branchIds && q.branchIds.length > 0) {
      where.branchId = { in: q.branchIds };
    } else if (q.branchId) {
      where.branchId = q.branchId;
    }

    const range = this.dateRange(q.dateFrom, q.dateTo);
    if (range) where.paymentDate = range;

    if (q.userId) where.createdBy = q.userId;

    const partyFilters: Array<{ type: InvoicePartyType; id: string }> = [];
    if (q.referralPanelId) {
      partyFilters.push({ type: InvoicePartyType.B2B, id: q.referralPanelId });
    }
    if (q.referredByDoctorId) {
      partyFilters.push({
        type: InvoicePartyType.REFERRED_BY,
        id: q.referredByDoctorId,
      });
    }
    if (q.internalReferralId) {
      partyFilters.push({
        type: InvoicePartyType.INTERNAL_REFERRAL_USER,
        id: q.internalReferralId,
      });
    }
    if (q.externalReferralId) {
      partyFilters.push({
        type: InvoicePartyType.EXTERNAL_REFERRAL_USER,
        id: q.externalReferralId,
      });
    }
    if (partyFilters.length > 1) return null;
    const pf = partyFilters[0];
    if (pf) where.invoice = { partyType: pf.type, partyId: pf.id };

    const s = q.search?.trim();
    if (s) {
      and.push({
        OR: [
          { id: { contains: s, mode: 'insensitive' } },
          { reference: { contains: s, mode: 'insensitive' } },
          { invoice: { invoiceNo: { contains: s, mode: 'insensitive' } } },
          { invoice: { partyName: { contains: s, mode: 'insensitive' } } },
          { invoice: { partyMobile: { contains: s } } },
        ],
      });
    }

    if (and.length) where.AND = and;
    return where;
  }

  /**
   * Compose the Direct records `where`: base + optional mode + a status/visibility
   * clause. A reverted payment stays active (`deletedAt: null`) but flags
   * `revertedAt`, so the default visibility (`deletedAt: null`) already surfaces
   * both active and reverted rows while excluding edit-replaced rows (which are
   * soft-deleted, `deletedAt` set). Each status clause carries its own visibility.
   */
  private directRecordsWhere(
    tenantId: string,
    q: ListFinancePaymentsDto,
  ): Prisma.PaymentDetailsWhereInput {
    const clauses: Prisma.PaymentDetailsWhereInput[] = [
      this.directBaseWhere(tenantId, q),
    ];
    if (q.mode) clauses.push({ paymentMode: q.mode });
    clauses.push(this.directStatusClause(q.status) ?? { deletedAt: null });
    return { AND: clauses };
  }

  /** Compose the Invoice records `where`: base + optional mode + status/visibility. */
  private composeInvoiceRecordsWhere(
    base: Prisma.InvoicePaymentWhereInput,
    q: ListFinancePaymentsDto,
  ): Prisma.InvoicePaymentWhereInput {
    const clauses: Prisma.InvoicePaymentWhereInput[] = [base];
    if (q.mode) clauses.push({ paymentMode: q.mode });
    clauses.push(this.invoiceStatusClause(q.status) ?? { deletedAt: null });
    // Section scope (combined branches). An invoice bundles orders of BOTH sections,
    // so it is categorized by its underlying allocation, not as a whole: show a
    // receipt only when it actually placed money on an order of this section (its
    // per-order `PaymentDetails` allocation rows — the same Radiology-first split the
    // invoice recorded). The displayed amount is then narrowed to that section's share
    // in `applyInvoiceSectionAmounts`. Added only when a section is selected, so the
    // default ("All") query is unchanged.
    if (q.section) {
      clauses.push({ orderPayments: { some: sectionAllocationWhere(q.section) } });
    }
    return { AND: clauses };
  }

  /**
   * Direct-source clause for a status filter (null = no filter → caller applies the
   * default `deletedAt: null` visibility). Parent-derived statuses are active AND
   * NOT reverted (`deletedAt: null, revertedAt: null`); `REVERTED` keys on
   * `revertedAt` alone.
   */
  private directStatusClause(
    status: PaymentLedgerStatusFilter | undefined,
  ): Prisma.PaymentDetailsWhereInput | null {
    switch (status) {
      case 'COMPLETED':
        return {
          deletedAt: null,
          revertedAt: null,
          entryType: PaymentEntryType.PAYMENT,
          order: { status: { not: OrderStatus.CANCELLED } },
        };
      case 'CANCELLED':
        return {
          deletedAt: null,
          revertedAt: null,
          entryType: PaymentEntryType.PAYMENT,
          order: { status: OrderStatus.CANCELLED },
        };
      case 'REFUNDED':
        return {
          deletedAt: null,
          revertedAt: null,
          entryType: PaymentEntryType.REFUND,
        };
      case 'REVERTED':
        return { revertedAt: { not: null } };
      default:
        return null;
    }
  }

  /** Invoice-source clause for a status filter (null = no filter → default visibility). */
  private invoiceStatusClause(
    status: PaymentLedgerStatusFilter | undefined,
  ): Prisma.InvoicePaymentWhereInput | null {
    switch (status) {
      case 'COMPLETED':
        return {
          deletedAt: null,
          revertedAt: null,
          invoice: { paymentStatus: { not: InvoicePaymentStatus.CANCELLED } },
        };
      case 'CANCELLED':
        return {
          deletedAt: null,
          revertedAt: null,
          invoice: { paymentStatus: InvoicePaymentStatus.CANCELLED },
        };
      case 'REVERTED':
        return { revertedAt: { not: null } };
      default:
        // REFUNDED never matches an invoice; handled by skipping the source.
        return null;
    }
  }

  // ── mappers ─────────────────────────────────────────────────────────────────

  /** Map a Direct (`PaymentDetails`) row to a unified ledger item (names resolved later). */
  private mapDirect(r: DirectRow): PaymentLedgerItem {
    const o = r.order;
    const isRefund = r.entryType === PaymentEntryType.REFUND;
    // A reverted row wins over every parent-derived status (it was individually
    // reverted, regardless of the order's own state).
    const status: PaymentLedgerStatus = r.revertedAt
      ? 'REVERTED'
      : isRefund
        ? 'REFUNDED'
        : o.status === OrderStatus.CANCELLED
          ? 'CANCELLED'
          : 'COMPLETED';
    const p = o.patient;
    const customerName = [p.firstName, p.middleName, p.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    const doctor = o.referredByDoctor;
    return {
      paymentId: r.id,
      dateTime: (r.paymentDate ?? r.createdAt).toISOString(),
      type: 'DIRECT',
      billOrInvoiceId: o.billId ?? o.orderCode,
      customerName,
      mobile: p.mobile,
      // A reverted row's live money is zeroed; show the preserved original.
      amount: r.revertedAt
        ? toNum(r.revertedAmount)
        : toNum(isRefund ? r.refundAmount : r.paidAmount),
      mode: paymentModeLabel(r.paymentMode),
      modeKey: r.paymentMode,
      refId: r.reference,
      user: null,
      userId: o.createdBy,
      // A Direct payment maps to exactly one order, so its creator is the order's.
      orderCreatedById: o.createdBy,
      orderCreatedByName: null,
      branch: null,
      branchId: r.branchId,
      status,
      referralPanel: o.referralPanel?.name ?? null,
      referredBy: doctor
        ? [doctor.firstName, doctor.lastName].filter(Boolean).join(' ').trim()
        : null,
      internalReferralUser: o.internalReferral?.fullName ?? null,
      externalReferralUser: o.externalReferral?.name ?? null,
      notes: r.notes,
      attachmentUrl: null,
      orderId: r.orderId,
      orderCode: o.orderCode,
      invoiceId: null,
    };
  }

  /** Map an Invoice (`InvoicePayment`) row to a unified ledger item (names resolved later). */
  private mapInvoice(r: InvoiceRow): PaymentLedgerItem {
    const inv = r.invoice;
    const status: PaymentLedgerStatus = r.revertedAt
      ? 'REVERTED'
      : inv.paymentStatus === InvoicePaymentStatus.CANCELLED
        ? 'CANCELLED'
        : 'COMPLETED';
    const party = inv.partyName;
    return {
      paymentId: r.id,
      dateTime: r.paymentDate.toISOString(),
      type: 'INVOICE',
      billOrInvoiceId: inv.invoiceNo,
      customerName: party,
      mobile: inv.partyMobile,
      // A reverted receipt's live `amount` is zeroed; show the preserved original.
      amount: r.revertedAt ? r.revertedAmount : r.amount,
      mode: paymentModeLabel(r.paymentMode),
      modeKey: r.paymentMode,
      refId: r.reference,
      user: null,
      userId: r.createdBy,
      // An invoice receipt aggregates many orders — there's no single order
      // creator, so "Order Created By" is left blank (FE renders "—").
      orderCreatedById: null,
      orderCreatedByName: null,
      branch: null,
      branchId: r.branchId,
      status,
      referralPanel: inv.partyType === InvoicePartyType.B2B ? party : null,
      referredBy: inv.partyType === InvoicePartyType.REFERRED_BY ? party : null,
      internalReferralUser:
        inv.partyType === InvoicePartyType.INTERNAL_REFERRAL_USER
          ? party
          : null,
      externalReferralUser:
        inv.partyType === InvoicePartyType.EXTERNAL_REFERRAL_USER
          ? party
          : null,
      notes: r.notes,
      attachmentUrl: r.attachmentUrl,
      orderId: null,
      orderCode: null,
      invoiceId: r.invoiceId,
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────────

  /** Add a mode's amount to the right summary bucket (WALLET excluded, per §). */
  private addToBucket(
    buckets: ModeBuckets,
    mode: PaymentMode,
    amount: number,
  ): void {
    switch (mode) {
      case PaymentMode.CASH:
        buckets.cash += amount;
        break;
      case PaymentMode.UPI:
        buckets.upi += amount;
        break;
      case PaymentMode.BANK_TRANSFER:
        buckets.bankTransfer += amount;
        break;
      case PaymentMode.CARD:
        buckets.debitCard += amount;
        break;
      case PaymentMode.CREDIT:
        buckets.creditCard += amount;
        break;
      case PaymentMode.WALLET:
        break;
    }
  }

  /**
   * Batch-resolve actor (`Person`) names and branch names for a page of items,
   * mutating each item's `user` / `branch` in place. One lookup per dimension.
   */
  private async resolveNamesInPlace(
    tenantId: string,
    items: PaymentLedgerItem[],
  ): Promise<void> {
    const personIds = [
      ...new Set(
        items
          // Both the payment actor (`userId`) and the order creator
          // (`orderCreatedById`) are Person ids — resolve them in one lookup.
          .flatMap((i) => [i.userId, i.orderCreatedById])
          .filter((x): x is string => Boolean(x)),
      ),
    ];
    const branchIds = [
      ...new Set(
        items.map((i) => i.branchId).filter((x): x is string => Boolean(x)),
      ),
    ];

    const [persons, branches] = await Promise.all([
      personIds.length
        ? this.prisma.person.findMany({
            where: { id: { in: personIds } },
            select: {
              id: true,
              firstName: true,
              middleName: true,
              lastName: true,
            },
          })
        : Promise.resolve([]),
      branchIds.length
        ? this.prisma.branch.findMany({
            where: { id: { in: branchIds }, tenantId },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
    ]);

    const nameById = new Map<string, string>();
    for (const p of persons) {
      const name = [p.firstName, p.middleName, p.lastName]
        .filter(Boolean)
        .join(' ')
        .trim();
      nameById.set(p.id, name || p.id);
    }
    const branchById = new Map<string, string>();
    for (const b of branches) branchById.set(b.id, b.name);

    for (const it of items) {
      it.user = it.userId ? (nameById.get(it.userId) ?? null) : null;
      it.orderCreatedByName = it.orderCreatedById
        ? (nameById.get(it.orderCreatedById) ?? null)
        : null;
      it.branch = it.branchId ? (branchById.get(it.branchId) ?? null) : null;
    }
  }

  /**
   * Validate an optional `branchId` filter belongs to the caller's tenant.
   * @throws FinancePaymentBranchNotFoundException when it doesn't
   */
  private async assertBranch(
    tenantId: string,
    branchId: string | undefined,
  ): Promise<void> {
    if (!branchId) return;
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) {
      throw new FinancePaymentBranchNotFoundException(branchId);
    }
  }

  /** Build an inclusive `{ gte, lte }` date range; end-of-day when a date-only string. */
  private dateRange(
    from: string | undefined,
    to: string | undefined,
  ): { gte?: Date; lte?: Date } | undefined {
    if (!from && !to) return undefined;
    const range: { gte?: Date; lte?: Date } = {};
    if (from) range.gte = new Date(from);
    if (to) {
      const end = new Date(to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        end.setHours(23, 59, 59, 999);
      }
      range.lte = end;
    }
    return range;
  }
}
