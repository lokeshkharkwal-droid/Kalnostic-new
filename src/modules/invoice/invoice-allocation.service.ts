import { Injectable } from '@nestjs/common';
import {
  InvoicePaymentFor,
  InvoicePaymentStatus,
  OrderStatus,
  PaymentEntryType,
  Prisma,
  TransactionType,
} from '@prisma/client';
import { roundToTwoDecimalPlaces, toNum } from '../../common/utils';
import { computeEffectivePaid } from '../order/entities/order.entity';
import { recomputePaymentStatusInTx } from '../payment-details/utils/recompute-payment-status.util';
import {
  allocateInvoiceReceipts,
  describeUnplacedMoney,
  sortSourceOrdersForAllocation,
  type AllocationRow,
  type UnplacedNote,
} from './utils/invoice-allocation.util';

/** What one {@link InvoiceAllocationService.reallocate} call changed (or would change). */
export interface InvoiceAllocationResult {
  /** Order payment rows newly written. */
  created: number;
  /** Existing rows whose amount changed (including rows set back to 0). */
  updated: number;
  /** Rows of reverted receipts that were reverted too. */
  reverted: number;
  /** Orders whose paid amount or status changed. */
  orderIds: string[];
  /** Invoice money no order could take (cancelled / already-paid orders), in rupees. */
  unallocated: number;
  /**
   * The orders that hold money which could not be placed on them (cancelled or deleted, or already settled
   * some other way), with the amount. Report only: nothing in the live flow reads it.
   */
  unplaced: UnplacedNote[];
}

/**
 * Carries the money received on a finance invoice onto the invoice's orders.
 *
 * An invoice collects money for many orders at once, but an order's Paid / Partially Paid /
 * Not Paid status is computed from the order's own payment rows. This service writes those
 * rows: whenever an invoice's receipts change (a receipt is recorded or reverted) it
 * splits everything received **oldest order first** (see {@link allocateInvoiceReceipts})
 * and makes the order payment rows match, then refreshes each affected order's status.
 *
 * The rows it writes are marked with `PaymentDetails.invoicePaymentId` (the receipt they
 * came from). Ordinary payments never carry that mark, so this service only ever touches
 * its own rows. It always recomputes the whole split from the full list of receipts, so
 * it is safe to call after any change and calling it twice changes nothing.
 *
 * Must run inside the caller's tenant transaction, after the caller has locked the
 * invoice row, so two receipts arriving together cannot interleave.
 */
@Injectable()
export class InvoiceAllocationService {
  /**
   * Make the order payment rows of one invoice match its live receipts.
   * @param tx active tenant-scoped transaction client (from `withTenant`)
   * @param tenantId tenant scope
   * @param invoiceId the invoice whose receipts changed
   * @param actorId the acting person (recorded on new rows and on reverted rows)
   * @param options `dryRun: true` computes the result without writing anything
   * @returns counts of what changed (or would change)
   */
  async reallocate(
    tx: Prisma.TransactionClient,
    tenantId: string,
    invoiceId: string,
    actorId: string | null,
    options: { dryRun?: boolean } = {},
  ): Promise<InvoiceAllocationResult> {
    const result: InvoiceAllocationResult = {
      created: 0,
      updated: 0,
      reverted: 0,
      orderIds: [],
      unallocated: 0,
      unplaced: [],
    };

    const invoice = await tx.invoice.findFirst({
      where: { id: invoiceId, tenantId, deletedAt: null },
      select: {
        invoiceNo: true,
        grossAmount: true,
        netAmount: true,
        tdsAmount: true,
        paymentStatus: true,
      },
    });
    if (!invoice) return result;

    // Every receipt of this invoice (live and reverted): the reverted ones still own rows
    // that must be zeroed and marked reverted.
    const allReceipts = await tx.invoicePayment.findMany({
      where: { invoiceId, tenantId, deletedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        paymentFor: true,
        amount: true,
        paymentMode: true,
        reference: true,
        paymentDate: true,
        revertedAt: true,
      },
    });
    const liveReceipts = allReceipts.filter(
      (r) =>
        r.revertedAt === null &&
        r.paymentFor === InvoicePaymentFor.INVOICE &&
        r.amount > 0,
    );
    const receiptById = new Map(allReceipts.map((r) => [r.id, r]));

    const links = await tx.invoiceSourceOrder.findMany({
      where: { invoiceId, tenantId, deletedAt: null },
      select: {
        orderId: true,
        invoicedAmount: true,
        order: {
          select: {
            id: true,
            status: true,
            branchId: true,
            createdAt: true,
            cancellationCharge: true,
            deletedAt: true,
            parentOrderId: true,
            section: true,
          },
        },
      },
    });
    // The sequence money must reach the orders: oldest registration first, and
    // within one combined order the RADIOLOGY sub-order before the DIAGNOSTICS one
    // (so a partial receipt clears Radiology first — see
    // `sortSourceOrdersForAllocation`).
    const ordered = sortSourceOrdersForAllocation(links, (l) => ({
      orderId: l.order.id,
      parentOrderId: l.order.parentOrderId,
      section: l.order.section,
      createdAt: l.order.createdAt,
    }));
    const eligible = ordered.filter(
      (l) =>
        l.order.deletedAt === null &&
        l.order.status !== OrderStatus.CANCELLED &&
        l.invoicedAmount > 0,
    );
    const branchByOrder = new Map(
      ordered.map((l) => [l.orderId, l.order.branchId]),
    );

    // What each order really still owes, ignoring every invoice-written row.
    const dueByOrder = await this.exactDueByOrder(
      tx,
      tenantId,
      eligible.map((l) => ({
        orderId: l.orderId,
        cancellationCharge: toNum(l.order.cancellationCharge),
      })),
    );

    const plan = allocateInvoiceReceipts({
      grossAmount: invoice.grossAmount,
      netAmount: invoice.netAmount,
      tdsAmount: invoice.tdsAmount,
      orders: eligible.map((l) => ({
        orderId: l.orderId,
        invoicedAmount: l.invoicedAmount,
        exactDue: dueByOrder.get(l.orderId) ?? 0,
      })),
      receipts: liveReceipts.map((r) => ({ id: r.id, amount: r.amount })),
    });
    const planned = new Map<string, AllocationRow>(
      plan.map((row) => [`${row.receiptId}:${row.orderId}`, row]),
    );

    const existing = await tx.paymentDetails.findMany({
      where: {
        tenantId,
        deletedAt: null,
        invoicePaymentId: { in: allReceipts.map((r) => r.id) },
      },
      select: {
        id: true,
        orderId: true,
        invoicePaymentId: true,
        paidAmount: true,
        tdsDeduction: true,
        revertedAt: true,
      },
    });

    const touched = new Set<string>();
    const seen = new Set<string>();

    for (const row of existing) {
      const receipt = row.invoicePaymentId
        ? receiptById.get(row.invoicePaymentId)
        : undefined;
      const key = `${row.invoicePaymentId}:${row.orderId}`;
      const want = planned.get(key);
      seen.add(key);
      const paid = toNum(row.paidAmount);
      const tds = toNum(row.tdsDeduction);

      if (receipt?.revertedAt) {
        // The receipt was reverted: zero the row and mark it reverted (same markers a
        // reverted ordinary payment carries).
        if (row.revertedAt === null && (paid > 0 || tds > 0)) {
          if (!options.dryRun) {
            await tx.paymentDetails.update({
              where: { id: row.id },
              data: {
                paidAmount: 0,
                tdsDeduction: 0,
                revertedAt: new Date(),
                revertedBy: actorId,
                revertReason: 'Invoice receipt reverted',
                revertedAmount: paid,
              },
            });
          }
          result.reverted += 1;
          touched.add(row.orderId);
        }
        continue;
      }

      const wantPaid = want?.paidAmount ?? 0;
      const wantTds = want?.tdsShare ?? 0;
      if (
        roundToTwoDecimalPlaces(paid) !== wantPaid ||
        roundToTwoDecimalPlaces(tds) !== wantTds
      ) {
        if (!options.dryRun) {
          await tx.paymentDetails.update({
            where: { id: row.id },
            data: { paidAmount: wantPaid, tdsDeduction: wantTds },
          });
        }
        result.updated += 1;
        touched.add(row.orderId);
      }
    }

    for (const [key, row] of planned) {
      if (seen.has(key)) continue;
      const receipt = receiptById.get(row.receiptId);
      if (!receipt) continue;
      if (!options.dryRun) {
        await tx.paymentDetails.create({
          data: {
            tenantId,
            branchId: branchByOrder.get(row.orderId) ?? null,
            orderId: row.orderId,
            // The row carries money only. The order's own row keeps its net / total
            // snapshot, so adding this one never changes what the order costs.
            totalAmount: 0,
            netAmount: 0,
            paidAmount: row.paidAmount,
            tdsDeduction: row.tdsShare,
            paymentMode: receipt.paymentMode,
            paymentDate: receipt.paymentDate,
            reference: receipt.reference,
            notes: `Received on invoice ${invoice.invoiceNo}`,
            collectedBy: actorId,
            transactionType: TransactionType.BILL,
            entryType: PaymentEntryType.PAYMENT,
            invoicePaymentId: receipt.id,
          },
        });
      }
      result.created += 1;
      touched.add(row.orderId);
    }

    if (!options.dryRun) {
      for (const orderId of touched) {
        await recomputePaymentStatusInTx(tx, tenantId, orderId);
      }
    }
    result.orderIds = [...touched];

    // Money received that no order could take (an order cancelled or deleted, or paid some other way before
    // this rule existed). Reported so it is never silently lost; it changes nothing that was written above.
    if (invoice.paymentStatus !== InvoicePaymentStatus.CANCELLED) {
      const eligibleIds = new Set(eligible.map((l) => l.orderId));
      const creditedByOrder = new Map<string, number>();
      for (const row of plan) {
        creditedByOrder.set(
          row.orderId,
          roundToTwoDecimalPlaces(
            (creditedByOrder.get(row.orderId) ?? 0) + row.paidAmount,
          ),
        );
      }
      const report = describeUnplacedMoney({
        grossAmount: invoice.grossAmount,
        netAmount: invoice.netAmount,
        receivedNet: liveReceipts.reduce((s, r) => s + r.amount, 0),
        links: ordered.map((l) => ({
          orderId: l.orderId,
          invoicedAmount: l.invoicedAmount,
          eligible: eligibleIds.has(l.orderId),
        })),
        creditedByOrder,
      });
      result.unallocated = report.unallocated;
      result.unplaced = report.notes;
    }
    return result;
  }

  /**
   * What each order still owes, in rupees with paise, counting only its ordinary payment
   * rows (rows written by this service are ignored, so the figure is the same before and
   * after an invoice receipt is applied).
   */
  private async exactDueByOrder(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orders: { orderId: string; cancellationCharge: number }[],
  ): Promise<Map<string, number>> {
    const due = new Map<string, number>();
    if (orders.length === 0) return due;
    const sums = await tx.paymentDetails.groupBy({
      by: ['orderId'],
      where: {
        tenantId,
        deletedAt: null,
        invoicePaymentId: null,
        orderId: { in: orders.map((o) => o.orderId) },
      },
      _sum: {
        netAmount: true,
        paidAmount: true,
        refundAmount: true,
        refundCharge: true,
      },
    });
    const byOrder = new Map(sums.map((s) => [s.orderId, s._sum]));
    for (const o of orders) {
      const s = byOrder.get(o.orderId);
      const effectivePaid = computeEffectivePaid(
        toNum(s?.paidAmount),
        o.cancellationCharge,
        toNum(s?.refundAmount),
        toNum(s?.refundCharge),
      );
      due.set(
        o.orderId,
        Math.max(
          0,
          roundToTwoDecimalPlaces(toNum(s?.netAmount) - effectivePaid),
        ),
      );
    }
    return due;
  }
}
