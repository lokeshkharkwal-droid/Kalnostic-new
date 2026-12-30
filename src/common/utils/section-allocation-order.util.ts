/**
 * Shared, pure helpers for distributing finance money across an invoice's or a
 * settlement's source orders **in the same sequence**: original-order first and,
 * inside one combined (diagnostic + radiology) order, **Radiology before
 * Diagnostics**. Used by the invoice receive-payment allocation and the settlement
 * settle allocation so both clear a combined order Radiology-first, order by order.
 */

/**
 * The fields {@link sortSourceOrdersForAllocation} needs from a source order to
 * place it in the sequence money must reach it.
 */
export interface AllocationOrderSort {
  /** The order's own id. */
  orderId: string;
  /**
   * The combined-order PARENT this sub-order belongs to, or NULL for a standalone
   * order. Used to keep a combined order's two section sub-orders adjacent.
   */
  parentOrderId: string | null;
  /** `RADIOLOGY` / `DIAGNOSTICS` / `OPD` / null (standalone, inferred by the caller). */
  section: string | null;
  /** When the order was registered — the cross-order sequence key (oldest first). */
  createdAt: Date;
}

/** RADIOLOGY settles before DIAGNOSTICS within one combined order; anything else last. */
export function sectionRank(section: string | null): number {
  if (section === 'RADIOLOGY') return 0;
  if (section === 'DIAGNOSTICS') return 1;
  return 2;
}

/**
 * Order a set of source orders into the exact sequence the money must reach them:
 *
 * 1. **Original-order sequence** — oldest registration first. A combined order's two
 *    sub-orders share one PARENT, so they are grouped and the group is placed by the
 *    group's earliest `createdAt`; standalone orders are their own group.
 * 2. **Radiology before Diagnostics** — inside one combined order the RADIOLOGY
 *    sub-order comes before the DIAGNOSTICS sub-order, so a partial amount clears
 *    Radiology first and leaves any Diagnostics balance outstanding.
 *
 * Grouping by PARENT (not raw `createdAt`) is what guarantees the two children stay
 * adjacent and in Radiology→Diagnostics order even though they were created in the
 * same instant (their own `createdAt` tie would otherwise fall to an arbitrary id).
 * Stable and pure: returns a new array and never mutates the input.
 * @param items the rows to order (anything carrying an order)
 * @param get extracts the ordering fields from a row
 * @returns a new array in money-reaches-it-first order
 */
export function sortSourceOrdersForAllocation<T>(
  items: T[],
  get: (t: T) => AllocationOrderSort,
): T[] {
  const groupKey = (t: T): string => {
    const o = get(t);
    return o.parentOrderId ?? o.orderId;
  };
  // Earliest createdAt per combined group, so a group is placed by its oldest member.
  const groupTime = new Map<string, number>();
  for (const t of items) {
    const key = groupKey(t);
    const at = get(t).createdAt.getTime();
    const prev = groupTime.get(key);
    if (prev === undefined || at < prev) groupTime.set(key, at);
  }
  return [...items].sort((a, b) => {
    const ka = groupKey(a);
    const kb = groupKey(b);
    const oa = get(a);
    const ob = get(b);
    return (
      (groupTime.get(ka) ?? 0) - (groupTime.get(kb) ?? 0) ||
      ka.localeCompare(kb) ||
      sectionRank(oa.section) - sectionRank(ob.section) ||
      oa.orderId.localeCompare(ob.orderId)
    );
  });
}

/**
 * Split a whole-rupee `total` across buckets in proportion to `weights`, returning
 * whole-rupee parts that sum to EXACTLY `total` (largest-remainder rounding: the
 * leftover rupees go to the buckets with the biggest fractional shares, ties by
 * lowest index). When every weight is 0 (or there are no buckets) each part is 0.
 * @param total the whole-rupee amount to split
 * @param weights one weight per bucket (e.g. each source's collected amount)
 * @returns one integer part per bucket, summing to `total`
 */
export function distributeIntByWeight(
  total: number,
  weights: number[],
): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0 || total <= 0) return weights.map(() => 0);
  const ideal = weights.map((w) => (total * w) / sum);
  const floors = ideal.map((x) => Math.floor(x));
  let leftover = Math.round(total) - floors.reduce((s, x) => s + x, 0);
  // Indices by descending fractional remainder (stable on the original index).
  const order = ideal
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  const result = [...floors];
  for (let k = 0; k < order.length && leftover > 0; k++) {
    const idx = order[k]!.i;
    result[idx] = (result[idx] ?? 0) + 1;
    leftover -= 1;
  }
  return result;
}

/**
 * Fill `total` into the ordered buckets one at a time, each capped at its `caps`
 * value, until the money runs out — the sequential "clear this fully before moving
 * on" allocation. Returns the amount placed in each bucket (sums to
 * `min(total, Σcaps)`). Pure.
 * @param total the whole-rupee amount to place
 * @param caps per-bucket capacity, in the order they must be filled
 * @returns the amount placed in each bucket, in the same order
 */
export function fillSequentially(total: number, caps: number[]): number[] {
  let remaining = Math.max(0, total);
  return caps.map((cap) => {
    const take = Math.max(0, Math.min(remaining, cap));
    remaining -= take;
    return take;
  });
}
