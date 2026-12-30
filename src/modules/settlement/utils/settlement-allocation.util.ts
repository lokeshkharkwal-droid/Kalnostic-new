import {
  distributeIntByWeight,
  fillSequentially,
  sortSourceOrdersForAllocation,
} from '../../../common/utils/section-allocation-order.util';

/** A settlement source's service section (null only for a legacy/unsectioned order). */
export type SettlementSection = 'RADIOLOGY' | 'DIAGNOSTICS' | 'OPD' | null;

/** One settlement source payment, with everything the allocation needs. */
export interface SettlementSourceInput {
  /** The `SettlementSourcePayment` link id. */
  id: string;
  orderId: string;
  orderCode: string | null;
  /** Combined-order PARENT id (null for a standalone order). */
  parentOrderId: string | null;
  section: SettlementSection;
  createdAt: Date;
  /** This source's collected (reserved) basis — the cap on what it can be settled. */
  collectedAmount: number;
}

/** One source order after allocation: its settle target, settled and outstanding. */
export interface SettlementSourceAllocation {
  id: string;
  orderId: string;
  orderCode: string | null;
  parentOrderId: string | null;
  section: SettlementSection;
  /** This source's share of the settlement's approved amount (what it can be settled to). */
  target: number;
  /** How much of the target the recorded payouts have cleared so far. */
  settled: number;
  /** Target − settled: what is still owed for this order/section. */
  outstanding: number;
}

/** Target/settled/outstanding rolled up for one section (Radiology or Diagnostics). */
export interface SettlementSectionTotal {
  section: SettlementSection;
  target: number;
  settled: number;
  outstanding: number;
  /** How many source orders fall in this section. */
  orderCount: number;
}

/** The whole settle breakdown: per source (in clear order), per section, and the roll-up. */
export interface SettlementAllocationView {
  /** Sources in the exact clear order (original-order sequence, Radiology first). */
  sources: SettlementSourceAllocation[];
  /** Per-section totals (Radiology, then Diagnostics, then anything else). */
  sections: SettlementSectionTotal[];
  approvedAmount: number;
  settledAmount: number;
  balance: number;
}

const SECTION_ORDER: SettlementSection[] = [
  'RADIOLOGY',
  'DIAGNOSTICS',
  'OPD',
  null,
];

/**
 * Build the per-order / per-section "settled vs outstanding" breakdown of a
 * settlement's payout, allocating it **Radiology-first, order by order**.
 *
 * The breakdown is DERIVED, not stored: the approved amount and each source's
 * collected amount are fixed at creation, so each source's settle **target** (its
 * share of the approved amount) is stable; the cumulative **settled** amount only
 * grows. Sequential fill is prefix-consistent, so filling the cumulative settled
 * amount into the ordered targets gives exactly the same result as summing each
 * payout's own allocation — which is why no per-source column is needed.
 *
 * Order: original-order sequence (oldest registration first); inside one combined
 * order the Radiology sub-order before the Diagnostics one. So a partial settlement
 * clears each order's Radiology, then its Diagnostics, before moving to the next.
 * @param approvedAmount the settlement's approved amount (Σ of all targets)
 * @param settledAmount the cumulative amount paid out so far
 * @param sources the settlement's source payments (any order; this sorts them)
 * @returns the ordered per-source rows, per-section totals and the running balance
 */
export function buildSettlementAllocation(
  approvedAmount: number,
  settledAmount: number,
  sources: SettlementSourceInput[],
): SettlementAllocationView {
  const ordered = sortSourceOrdersForAllocation(sources, (s) => ({
    orderId: s.orderId,
    parentOrderId: s.parentOrderId,
    section: s.section,
    createdAt: s.createdAt,
  }));

  // Each source's slice of the approved amount (Σ targets == approvedAmount), then
  // the settled amount poured into those slices in order (Radiology first).
  const targets = distributeIntByWeight(
    approvedAmount,
    ordered.map((s) => s.collectedAmount),
  );
  const settledParts = fillSequentially(settledAmount, targets);

  const sourcesOut: SettlementSourceAllocation[] = ordered.map((s, i) => {
    const target = targets[i] ?? 0;
    const settled = settledParts[i] ?? 0;
    return {
      id: s.id,
      orderId: s.orderId,
      orderCode: s.orderCode,
      parentOrderId: s.parentOrderId,
      section: s.section,
      target,
      settled,
      outstanding: target - settled,
    };
  });

  const bySection = new Map<string, SettlementSectionTotal>();
  for (const s of sourcesOut) {
    const key = s.section ?? 'UNSECTIONED';
    const agg = bySection.get(key) ?? {
      section: s.section,
      target: 0,
      settled: 0,
      outstanding: 0,
      orderCount: 0,
    };
    agg.target += s.target;
    agg.settled += s.settled;
    agg.outstanding += s.outstanding;
    agg.orderCount += 1;
    bySection.set(key, agg);
  }
  const sections = [...bySection.values()].sort(
    (a, b) =>
      SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section),
  );

  return {
    sources: sourcesOut,
    sections,
    approvedAmount,
    settledAmount,
    balance: approvedAmount - settledAmount,
  };
}
