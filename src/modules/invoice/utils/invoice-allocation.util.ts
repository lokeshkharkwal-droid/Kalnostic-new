import { roundToTwoDecimalPlaces } from '../../../common/utils';

/**
 * One order of an invoice, in the order the money must reach it (oldest first).
 */
export interface AllocationOrder {
  orderId: string;
  /**
   * The whole-rupee amount this order contributed to the invoice's gross total
   * (`InvoiceSourceOrder.invoicedAmount`). It is the order's "slot" on the invoice.
   */
  invoicedAmount: number;
  /**
   * What the order really still owes (rupees, up to 2 decimals), ignoring any money the
   * invoice has already put on it. The order is never given more than this.
   */
  exactDue: number;
}

/** One live (not reverted) INVOICE receipt, oldest first. */
export interface AllocationReceipt {
  id: string;
  /** Net amount received (whole rupees). */
  amount: number;
}

/** A share of one receipt that lands on one order. */
export interface AllocationRow {
  receiptId: string;
  orderId: string;
  /**
   * Amount to record as paid on the order (rupees, 2 decimals). Includes the TDS part of
   * the share, so the order reads Paid once the invoice's net amount has been received.
   */
  paidAmount: number;
  /**
   * The TDS part of `paidAmount` (0 when the invoice has no TDS): it settles the order but
   * is not cash collected.
   */
  tdsShare: number;
}

/** Everything {@link allocateInvoiceReceipts} needs from the invoice. */
export interface AllocationInput {
  /** Invoice gross amount (sum of the order slots, whole rupees). */
  grossAmount: number;
  /** Invoice net amount = gross - TDS (whole rupees). */
  netAmount: number;
  /** Invoice TDS amount (whole rupees, 0 when none). */
  tdsAmount: number;
  /** Eligible orders, oldest first. */
  orders: AllocationOrder[];
  /** Live INVOICE receipts, oldest first. */
  receipts: AllocationReceipt[];
}

/** Rounds away binary floating-point noise (not a business rounding). */
const clean = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

/**
 * Split the money received on an invoice across the invoice's orders, **oldest order
 * first**, and return the payment rows to record on the orders.
 *
 * How it works (plain words):
 * 1. The orders are laid end to end along a line, each as long as its `invoicedAmount`.
 *    The oldest order is first on the line.
 * 2. Each receipt covers a stretch of the line: from everything received before it to
 *    everything received up to and including it. When the invoice has TDS the stretch is
 *    scaled by gross / net, so paying the net amount in full covers the whole line (the
 *    TDS part counts as settled, which is the business rule for invoices with TDS).
 * 3. The part of an order that falls inside a receipt's stretch is the fraction of that
 *    order the receipt pays. The order is credited that fraction of its **exact** due, not
 *    of the rounded invoice amount, so the paise the invoice rounded away never leave an
 *    order short (the under-one-rupee write-off) and no order is credited above its due.
 *
 * The result is recomputed from scratch from the full list of receipts every time, so
 * reverting an earlier receipt moves later receipts' shares automatically and nothing can
 * drift. Per order the credited total is rounded cumulatively, so the rows always add up
 * to exactly the order's credited amount.
 * @param input the invoice figures, its eligible orders (oldest first) and live receipts
 * @returns one row per receipt per order it reaches (rows with nothing to record are omitted)
 */
export function allocateInvoiceReceipts(
  input: AllocationInput,
): AllocationRow[] {
  const { grossAmount, netAmount, tdsAmount, orders, receipts } = input;
  if (receipts.length === 0 || orders.length === 0 || netAmount <= 0) {
    return [];
  }

  // Where each order sits on the line.
  const slots = orders.map((o, i) => {
    const start = orders
      .slice(0, i)
      .reduce((sum, prev) => sum + prev.invoicedAmount, 0);
    return { ...o, start, end: start + o.invoicedAmount };
  });

  // What an order has been credited once `covered` rupees of the line are paid.
  const creditedAt = (
    slot: (typeof slots)[number],
    covered: number,
  ): number => {
    if (slot.invoicedAmount <= 0 || covered <= slot.start) return 0;
    if (covered >= slot.end) return roundToTwoDecimalPlaces(slot.exactDue);
    return roundToTwoDecimalPlaces(
      (slot.exactDue * (covered - slot.start)) / slot.invoicedAmount,
    );
  };
  const tdsOf = (credited: number): number =>
    tdsAmount > 0 && grossAmount > 0
      ? roundToTwoDecimalPlaces((credited * tdsAmount) / grossAmount)
      : 0;

  const rows: AllocationRow[] = [];
  const priorCredit = new Map<string, number>();
  const priorTds = new Map<string, number>();
  let receivedNet = 0;

  for (const receipt of receipts) {
    receivedNet += receipt.amount;
    const covered =
      receivedNet >= netAmount
        ? grossAmount
        : clean((receivedNet * grossAmount) / netAmount);

    for (const slot of slots) {
      const credit = creditedAt(slot, covered);
      const tds = Math.min(tdsOf(credit), credit);
      const paidAmount = roundToTwoDecimalPlaces(
        credit - (priorCredit.get(slot.orderId) ?? 0),
      );
      const tdsShare = roundToTwoDecimalPlaces(
        tds - (priorTds.get(slot.orderId) ?? 0),
      );
      priorCredit.set(slot.orderId, credit);
      priorTds.set(slot.orderId, tds);
      if (paidAmount > 0) {
        rows.push({
          receiptId: receipt.id,
          orderId: slot.orderId,
          paidAmount,
          tdsShare: Math.min(Math.max(tdsShare, 0), paidAmount),
        });
      }
    }
  }
  return rows;
}
