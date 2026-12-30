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

// The sequencing helper that lays an invoice's source orders Radiology-first,
// order by order, is shared with the settlement settle allocation — see
// `common/utils/section-allocation-order.util`. Re-exported here so this module's
// callers and its spec keep importing it from one place.
export {
  sortSourceOrdersForAllocation,
  type AllocationOrderSort,
} from '../../../common/utils/section-allocation-order.util';

/** Why a part of an invoice's received money could not be put on an order. */
export type UnplacedKind =
  /** The order was cancelled or deleted: the money received for its slot has no order to settle. */
  | 'CANCELLED_OR_DELETED_ORDER'
  /** The order already owes (almost) nothing, for example it was paid some other way: its slot has nothing left to settle. */
  | 'ORDER_ALREADY_SETTLED';

/** One order that holds invoice money which could not be placed on it, with the rupee amount. */
export interface UnplacedNote {
  kind: UnplacedKind;
  orderId: string;
  /** Rupees (2 decimals), in invoice terms (a TDS part, when the invoice has TDS, is included). */
  amount: number;
}

/** What {@link describeUnplacedMoney} needs. */
export interface UnplacedInput {
  /** Invoice gross amount (whole rupees). */
  grossAmount: number;
  /** Invoice net amount = gross - TDS (whole rupees). */
  netAmount: number;
  /** Total of the live INVOICE receipts (whole rupees). */
  receivedNet: number;
  /** EVERY order linked to the invoice, oldest first, with whether the allocation could pay it. */
  links: Array<{ orderId: string; invoicedAmount: number; eligible: boolean }>;
  /** What the allocation credited to each order in total (the sum of its rows' `paidAmount`). */
  creditedByOrder: Map<string, number>;
}

/** What {@link describeUnplacedMoney} found. */
export interface UnplacedReport {
  /** Received money that no order took, in rupees. 0 when it is only rounding (under one rupee). */
  unallocated: number;
  /** Which orders hold that money (or, for a cancelled order, hold a share that moved to later orders). */
  notes: UnplacedNote[];
}

/** Differences under this many rupees are the invoice's own whole-rupee rounding, not lost money. */
const UNPLACED_TOLERANCE = 1;

/**
 * Report the received invoice money that did not end up on an order, so a person can look at it
 * before the backfill is applied. Read-only: it never changes what the allocation does.
 *
 * Two situations are reported, per order:
 * - **Cancelled or deleted order:** the part of the received money that falls on its slot of the invoice.
 *   (The allocation skips such an order, so that money moves to the later orders or stays unplaced.)
 * - **Order already settled:** an order that owes less than its slot (for example it was paid directly after
 *   it was invoiced). The part of the money covering its slot that it could not take.
 *
 * `unallocated` is the money received that no order took at all (received - credited), with the
 * sub-rupee rounding ignored.
 * @param input the invoice figures, every linked order, and what the allocation credited
 * @returns the unplaced total and the orders involved
 */
export function describeUnplacedMoney(input: UnplacedInput): UnplacedReport {
  const { grossAmount, netAmount, receivedNet, links, creditedByOrder } = input;
  if (receivedNet <= 0 || netAmount <= 0 || grossAmount <= 0) {
    return { unallocated: 0, notes: [] };
  }
  // How much of the invoice (in gross rupees) the receipts cover; the same rule the allocation uses.
  const covered =
    receivedNet >= netAmount
      ? grossAmount
      : clean((receivedNet * grossAmount) / netAmount);
  const overlap = (start: number, length: number): number =>
    Math.max(0, Math.min(covered, start + length) - start);

  const notes: UnplacedNote[] = [];

  // Cancelled / deleted orders: their slots on the full line (every order, oldest first).
  let fullStart = 0;
  for (const link of links) {
    if (!link.eligible && link.invoicedAmount > 0) {
      const amount = roundToTwoDecimalPlaces(
        overlap(fullStart, link.invoicedAmount),
      );
      if (amount > 0) {
        notes.push({
          kind: 'CANCELLED_OR_DELETED_ORDER',
          orderId: link.orderId,
          amount,
        });
      }
    }
    fullStart += link.invoicedAmount;
  }

  // Orders that could not take what covers their slot: the line the allocation really uses (eligible orders only).
  let start = 0;
  for (const link of links.filter((l) => l.eligible)) {
    const covering = overlap(start, link.invoicedAmount);
    const credited = creditedByOrder.get(link.orderId) ?? 0;
    const shortfall = roundToTwoDecimalPlaces(covering - credited);
    if (shortfall >= UNPLACED_TOLERANCE) {
      notes.push({
        kind: 'ORDER_ALREADY_SETTLED',
        orderId: link.orderId,
        amount: shortfall,
      });
    }
    start += link.invoicedAmount;
  }

  let credited = 0;
  for (const v of creditedByOrder.values()) credited += v;
  const lost = roundToTwoDecimalPlaces(covered - credited);
  return { unallocated: lost >= UNPLACED_TOLERANCE ? lost : 0, notes };
}
