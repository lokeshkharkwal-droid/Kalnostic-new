import { DiscountMode, LabReportStatus, SampleStatus } from '@prisma/client';
import { roundToTwoDecimalPlaces } from '../../../common/utils';
import { orderDiscountAmount } from './billing-totals';

/**
 * Pure rules of "Sync price" (Update Order after a Referral Panel change): which
 * order lines can be re-priced from the new pricing list, which are off-list, what
 * the new totals are, and when a line may be deleted. No I/O here, so every rule is
 * unit-tested (price-sync.util.spec.ts); `OrderPriceSyncService` does the reading
 * and writing.
 */

/** What kind of order line a rule is looking at. */
export type SyncLineKind = 'TEST' | 'PANEL' | 'DIRECT';

/** The part of a pricing-list row ("BranchLabTest" / "BranchLabPanel") a re-price needs. */
export interface SyncListRow {
  id: string;
  /** The pricing list the row belongs to. */
  listId: string | null;
  /** The Master Data test / panel the row was copied from (the stable identity). */
  sourceId: string | null;
  listPrice: number;
  /** Emergency price (tests only); 0 / undefined = none. */
  emergencyPrice?: number;
  isActive: boolean;
  isDefault: boolean;
}

/** Outcome of comparing one order line with the order's new pricing list. */
export type SyncLineStatus =
  /** Free-text line: has no pricing list, never touched. */
  | 'DIRECT'
  /** Already priced from the new list: nothing to do. */
  | 'UNCHANGED'
  /** The new list prices this test / panel: it is re-priced to `newPrice`. */
  | 'REPRICED'
  /** The new list does not carry this test / panel: the user chooses Delete / Continue. */
  | 'OFF_LIST';

/**
 * The price a pricing-list row charges: the Emergency Price when the order is
 * emergency-priced and the row has one above 0 (the same rule as Create Order),
 * otherwise the list price.
 * @param row the pricing-list row
 * @param emergencyPricing whether the order is billed at emergency prices
 */
export function priceOfRow(
  row: SyncListRow,
  emergencyPricing: boolean,
): number {
  const emergency = row.emergencyPrice ?? 0;
  return emergencyPricing && emergency > 0 ? emergency : row.listPrice;
}

/**
 * The row of the NEW list that stands for a test / panel: same Master Data source,
 * in the target list, the active default variant. Matching is by source id only -
 * never by name or code, which are editable and not unique. A line whose own row has
 * no source (a branch-only item) can never be matched, so it is off-list.
 * @param rows candidate rows (already limited to the branch, not deleted)
 * @param sourceId the Master Data id of the line's current row
 * @param targetListId the order's new test / panel list
 */
export function findTargetRow(
  rows: SyncListRow[],
  sourceId: string | null,
  targetListId: string | null,
): SyncListRow | null {
  if (!sourceId || !targetListId) return null;
  return (
    rows.find(
      (r) =>
        r.sourceId === sourceId &&
        r.listId === targetListId &&
        r.isActive &&
        r.isDefault,
    ) ?? null
  );
}

/**
 * The list a line's current price came from: the explicit `rateListId` a previous
 * sync recorded, else the list of the row the line points at (what it was sold from).
 */
export function currentPriceListOf(line: {
  rateListId: string | null;
  rowListId: string | null;
}): string | null {
  return line.rateListId ?? line.rowListId;
}

/**
 * Classify one order line against the order's new list.
 * @param input.kind line kind
 * @param input.priceListId the list the line's current price came from
 * @param input.targetListId the order's new list for this kind
 * @param input.targetRow the matching row of the new list, or null
 * @param input.emergencyPricing whether the order is emergency-priced
 */
export function classifyLine(input: {
  kind: SyncLineKind;
  priceListId: string | null;
  targetListId: string | null;
  targetRow: SyncListRow | null;
  emergencyPricing: boolean;
}): { status: SyncLineStatus; newPrice: number | null } {
  if (input.kind === 'DIRECT') return { status: 'DIRECT', newPrice: null };
  // No target list to price against (none resolved): never guess - every line stays as it is,
  // instead of every test being reported "not in the new list".
  if (input.targetListId == null)
    return { status: 'UNCHANGED', newPrice: null };
  if (
    input.targetListId != null &&
    input.priceListId != null &&
    input.priceListId === input.targetListId
  ) {
    return { status: 'UNCHANGED', newPrice: null };
  }
  if (input.targetRow) {
    return {
      status: 'REPRICED',
      newPrice: priceOfRow(
        input.targetRow,
        input.emergencyPricing && input.kind === 'TEST',
      ),
    };
  }
  return { status: 'OFF_LIST', newPrice: null };
}

/**
 * Whether a line's price has been reconciled with the order's current list. A line is
 * "not synced" when the list it was last reviewed against (a sync's `priceReviewedListId`,
 * else the list its price came from) differs from the order's list for its kind.
 * Direct lines and orders with no list recorded are always "synced".
 */
export function isLineSynced(input: {
  kind: SyncLineKind;
  priceReviewedListId: string | null;
  rateListId: string | null;
  rowListId: string | null;
  orderListId: string | null;
}): boolean {
  if (input.kind === 'DIRECT' || input.orderListId == null) return true;
  const reviewed =
    input.priceReviewedListId ??
    currentPriceListOf({
      rateListId: input.rateListId,
      rowListId: input.rowListId,
    });
  return reviewed == null || reviewed === input.orderListId;
}

/** A line discount as stored on `OrderItem`. */
export interface SyncLineDiscount {
  /** The computed discount amount. */
  discount: number;
  discountMode: DiscountMode | null;
  /** The number the user typed: a percentage for PERCENT, rupees for AMOUNT. */
  discountValue: number | null;
}

/**
 * A line's discount after its price changed. A PERCENT discount keeps its percentage
 * (so the patient does not end up paying more or less than intended); an AMOUNT
 * discount (and a legacy one with no mode) keeps its amount. Never below 0 and never
 * above the new price.
 * @param newPrice the line's new unit price
 * @param d the stored discount
 */
export function recomputeLineDiscount(
  newPrice: number,
  d: SyncLineDiscount,
): number {
  const price = Math.max(newPrice, 0);
  if (d.discountMode === DiscountMode.PERCENT && d.discountValue != null) {
    return roundToTwoDecimalPlaces(
      Math.min(Math.max((price * d.discountValue) / 100, 0), price),
    );
  }
  return roundToTwoDecimalPlaces(Math.min(Math.max(d.discount, 0), price));
}

/** The order-level money snapshot stored on the canonical `PaymentDetails` row. */
export interface SyncMoneySnapshot {
  totalAmount: number;
  orderDiscount: number;
  orderDiscountMode: DiscountMode | null;
  orderDiscountValue: number | null;
  netDiscount: number;
  netAmount: number;
  payableAmount: number;
  remainingBalance: number;
  tdsDeduction: number;
}

/**
 * The order's money snapshot after its lines were re-priced.
 *
 * Gross, line and order discount and net are recomputed from the lines (a PERCENT
 * order discount keeps its percentage of the new gross, the same rule as
 * `computeBillingTotals`). Everything else the snapshot carries - sample and visit
 * charges, wallet and points - is NOT recomputed: the payable amount moves by exactly
 * the change in net (and in TDS), so those terms stay as the front end saved them.
 * TDS keeps its percentage of net, rounded to a whole rupee like the front end does.
 * @param input.stored the snapshot as stored
 * @param input.lines each live line's new unit price and discount amount
 * @param input.paidTotal everything paid on the order so far (payments only)
 */
export function recomputeSnapshot(input: {
  stored: SyncMoneySnapshot;
  lines: { unitPrice: number; discount: number }[];
  paidTotal: number;
}): SyncMoneySnapshot {
  const { stored, lines, paidTotal } = input;
  const gross = roundToTwoDecimalPlaces(
    lines.reduce((s, l) => s + l.unitPrice, 0),
  );
  const lineDiscount = roundToTwoDecimalPlaces(
    lines.reduce((s, l) => s + l.discount, 0),
  );
  const room = Math.max(gross - lineDiscount, 0);
  const orderDiscount = roundToTwoDecimalPlaces(
    stored.orderDiscountMode != null && stored.orderDiscountValue != null
      ? Math.min(
          orderDiscountAmount(
            stored.orderDiscountMode,
            stored.orderDiscountValue,
            gross,
          ),
          room,
        )
      : Math.min(Math.max(stored.orderDiscount, 0), room),
  );
  const netAmount = roundToTwoDecimalPlaces(
    Math.max(gross - lineDiscount - orderDiscount, 0),
  );
  const netDiscount = roundToTwoDecimalPlaces(Math.max(gross - netAmount, 0));
  const tdsDeduction =
    stored.tdsDeduction > 0 && stored.netAmount > 0
      ? Math.round((netAmount * stored.tdsDeduction) / stored.netAmount)
      : stored.tdsDeduction;
  const payableAmount = roundToTwoDecimalPlaces(
    Math.max(
      stored.payableAmount +
        (netAmount - stored.netAmount) -
        (tdsDeduction - stored.tdsDeduction),
      0,
    ),
  );
  const remainingBalance = roundToTwoDecimalPlaces(
    Math.max(payableAmount - paidTotal, 0),
  );
  return {
    totalAmount: gross,
    orderDiscount,
    orderDiscountMode: stored.orderDiscountMode,
    orderDiscountValue: stored.orderDiscountValue,
    netDiscount,
    netAmount,
    payableAmount,
    remainingBalance,
    tdsDeduction,
  };
}

/** Why Delete is not offered for an off-list line. */
export type DeleteBlockReason =
  | 'REPORT_APPROVED'
  | 'RESULT_ENTERED'
  | 'SAMPLE_ACCEPTED';

/** Sample statuses at which the lab has taken the tube in (lab work has started). */
const LAB_WORK_SAMPLE_STATUSES: ReadonlySet<SampleStatus> = new Set([
  SampleStatus.ACCEPTED,
  SampleStatus.ACQUIRED,
  SampleStatus.HALT,
  SampleStatus.ERROR,
  SampleStatus.STORED,
  SampleStatus.SENT_INTERNAL,
  SampleStatus.FORWARD_EXTERNAL,
  SampleStatus.OUTSOURCED,
  SampleStatus.RETURNED,
  SampleStatus.DISCARDED,
]);

/** The words shown in the dialog's tooltip for each block reason. */
export const DELETE_BLOCK_MESSAGES: Record<DeleteBlockReason, string> = {
  REPORT_APPROVED: 'Report approved, cannot be removed.',
  RESULT_ENTERED: 'Result entered, cannot be removed.',
  SAMPLE_ACCEPTED:
    'Sample accepted, lab work has started. Use Continue at previous price.',
};

/**
 * Whether an off-list test / panel may be deleted during a price sync. Stricter than
 * the ordinary Update Order delete (which allows a Saved / Validation Pending result):
 *  - a report approved or published: never;
 *  - any other result state (saved, validation pending, result done, provisional,
 *    error reported, rejected, partly filled): never;
 *  - an accepted sample, or any live report at all (a report exists only once a
 *    sample was accepted): never - the lab's work stays, so the line cannot be dropped;
 *  - a test not collected, or collected but not yet accepted: allowed.
 * For a panel line the statuses of every member's report and sample are passed.
 * @param input.reportStatuses effective status of every live report of the line
 * @param input.sampleStatuses status of every live sample carrying the line
 */
export function deleteEligibility(input: {
  reportStatuses: LabReportStatus[];
  sampleStatuses: SampleStatus[];
}): {
  canDelete: boolean;
  reason: DeleteBlockReason | null;
  message: string | null;
} {
  const blocked = (reason: DeleteBlockReason) => ({
    canDelete: false,
    reason,
    message: DELETE_BLOCK_MESSAGES[reason],
  });
  const { reportStatuses, sampleStatuses } = input;
  if (
    reportStatuses.some(
      (s) => s === LabReportStatus.APPROVED || s === LabReportStatus.PUBLISHED,
    )
  ) {
    return blocked('REPORT_APPROVED');
  }
  if (reportStatuses.some((s) => s !== LabReportStatus.PENDING)) {
    return blocked('RESULT_ENTERED');
  }
  if (
    reportStatuses.length > 0 ||
    sampleStatuses.some((s) => LAB_WORK_SAMPLE_STATUSES.has(s))
  ) {
    return blocked('SAMPLE_ACCEPTED');
  }
  return { canDelete: true, reason: null, message: null };
}
