import {
  distributeIntByWeight,
  fillSequentially,
  sortSourceOrdersForAllocation,
  type AllocationOrderSort,
} from './section-allocation-order.util';

describe('distributeIntByWeight', () => {
  it('returns the weights themselves when the total equals their sum', () => {
    expect(distributeIntByWeight(300, [100, 100, 100])).toEqual([
      100, 100, 100,
    ]);
  });

  it('splits proportionally and always sums to the total (largest-remainder)', () => {
    const parts = distributeIntByWeight(100, [1, 1, 1]);
    expect(parts.reduce((s, p) => s + p, 0)).toBe(100);
    // 33.33 each → floors 33,33,33 (=99); the leftover rupee goes to the first.
    expect(parts).toEqual([34, 33, 33]);
  });

  it('scales down fairly when the total is less than the sum of weights', () => {
    const parts = distributeIntByWeight(90, [50, 50]);
    expect(parts).toEqual([45, 45]);
    expect(parts.reduce((s, p) => s + p, 0)).toBe(90);
  });

  it('never exceeds a bucket weight (its collected cap)', () => {
    const weights = [50, 50, 50];
    const parts = distributeIntByWeight(90, weights);
    parts.forEach((p, i) => expect(p).toBeLessThanOrEqual(weights[i]!));
  });

  it('handles empty, zero total and all-zero weights', () => {
    expect(distributeIntByWeight(100, [])).toEqual([]);
    expect(distributeIntByWeight(0, [10, 20])).toEqual([0, 0]);
    expect(distributeIntByWeight(100, [0, 0])).toEqual([0, 0]);
  });
});

describe('fillSequentially', () => {
  it('fills each bucket fully before moving to the next', () => {
    expect(
      fillSequentially(550, [50, 50, 50, 50, 50, 50, 50, 50, 50, 50]),
    ).toEqual([50, 50, 50, 50, 50, 50, 50, 50, 50, 50]);
  });

  it('clears the Radiology slot and leaves the Diagnostics slot outstanding on a partial amount', () => {
    // One order: Radiology 50, Diagnostics 50; only 50 to place.
    expect(fillSequentially(50, [50, 50])).toEqual([50, 0]);
  });

  it('stops when the money runs out and never over-fills', () => {
    expect(fillSequentially(120, [50, 50, 50])).toEqual([50, 50, 20]);
    expect(fillSequentially(1000, [50, 50])).toEqual([50, 50]);
  });

  it('returns zeros for no money', () => {
    expect(fillSequentially(0, [50, 50])).toEqual([0, 0]);
  });
});

describe('sortSourceOrdersForAllocation (shared home)', () => {
  const t = (iso: string) => new Date(iso);
  const so = (
    over: Partial<AllocationOrderSort> & { orderId: string },
  ): AllocationOrderSort => ({
    parentOrderId: null,
    section: null,
    createdAt: t('2026-01-01T00:00:00Z'),
    ...over,
  });

  it('keeps each combined order together, Radiology before Diagnostics, in registration order', () => {
    const rows: AllocationOrderSort[] = [
      so({
        orderId: 'o1-d',
        parentOrderId: 'P1',
        section: 'DIAGNOSTICS',
        createdAt: t('2026-02-10T00:00:00Z'),
      }),
      so({
        orderId: 'o1-r',
        parentOrderId: 'P1',
        section: 'RADIOLOGY',
        createdAt: t('2026-02-10T00:00:00Z'),
      }),
      so({
        orderId: 'o2-d',
        parentOrderId: 'P2',
        section: 'DIAGNOSTICS',
        createdAt: t('2026-02-01T00:00:00Z'),
      }),
      so({
        orderId: 'o2-r',
        parentOrderId: 'P2',
        section: 'RADIOLOGY',
        createdAt: t('2026-02-01T00:00:00Z'),
      }),
    ];
    expect(
      sortSourceOrdersForAllocation(rows, (r) => r).map((r) => r.orderId),
    ).toEqual(['o2-r', 'o2-d', 'o1-r', 'o1-d']);
  });
});
