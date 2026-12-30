import {
  buildSettlementAllocation,
  type SettlementSourceInput,
} from './settlement-allocation.util';

const at = (iso: string) => new Date(iso);

/** Two combined orders, each Radiology ₹50 + Diagnostics ₹50, registered in sequence. */
function twoCombined(): SettlementSourceInput[] {
  const o1 = at('2026-03-01T00:00:00Z');
  const o2 = at('2026-03-02T00:00:00Z');
  // Deliberately shuffled, so the util must order them itself.
  return [
    {
      id: 's-o2-d',
      orderId: 'o2-d',
      orderCode: 'ORD-2-D',
      parentOrderId: 'P2',
      section: 'DIAGNOSTICS',
      createdAt: o2,
      collectedAmount: 50,
    },
    {
      id: 's-o1-d',
      orderId: 'o1-d',
      orderCode: 'ORD-1-D',
      parentOrderId: 'P1',
      section: 'DIAGNOSTICS',
      createdAt: o1,
      collectedAmount: 50,
    },
    {
      id: 's-o2-r',
      orderId: 'o2-r',
      orderCode: 'ORD-2-R',
      parentOrderId: 'P2',
      section: 'RADIOLOGY',
      createdAt: o2,
      collectedAmount: 50,
    },
    {
      id: 's-o1-r',
      orderId: 'o1-r',
      orderCode: 'ORD-1-R',
      parentOrderId: 'P1',
      section: 'RADIOLOGY',
      createdAt: o1,
      collectedAmount: 50,
    },
  ];
}

const byOrder = (
  v: ReturnType<typeof buildSettlementAllocation>,
  orderId: string,
) => v.sources.find((s) => s.orderId === orderId)!;

describe('buildSettlementAllocation', () => {
  it('orders sources original-order first, Radiology before Diagnostics within each order', () => {
    const v = buildSettlementAllocation(200, 0, twoCombined());
    expect(v.sources.map((s) => s.orderId)).toEqual([
      'o1-r',
      'o1-d',
      'o2-r',
      'o2-d',
    ]);
  });

  it('nothing settled yet: every source is fully outstanding', () => {
    const v = buildSettlementAllocation(200, 0, twoCombined());
    expect(v.balance).toBe(200);
    for (const s of v.sources) {
      expect(s.target).toBe(50);
      expect(s.settled).toBe(0);
      expect(s.outstanding).toBe(50);
    }
  });

  it("a ₹50 partial settlement clears only the first order's Radiology", () => {
    const v = buildSettlementAllocation(200, 50, twoCombined());
    expect(byOrder(v, 'o1-r').settled).toBe(50);
    expect(byOrder(v, 'o1-r').outstanding).toBe(0);
    expect(byOrder(v, 'o1-d').settled).toBe(0);
    expect(byOrder(v, 'o1-d').outstanding).toBe(50);
    expect(byOrder(v, 'o2-r').settled).toBe(0);
  });

  it('₹150 clears orders 1 (both) + order 2 Radiology, leaving order 2 Diagnostics outstanding', () => {
    const v = buildSettlementAllocation(200, 150, twoCombined());
    expect(byOrder(v, 'o1-r').outstanding).toBe(0);
    expect(byOrder(v, 'o1-d').outstanding).toBe(0);
    expect(byOrder(v, 'o2-r').outstanding).toBe(0);
    expect(byOrder(v, 'o2-d').settled).toBe(0);
    expect(byOrder(v, 'o2-d').outstanding).toBe(50);
  });

  it('a full settlement clears every source', () => {
    const v = buildSettlementAllocation(200, 200, twoCombined());
    for (const s of v.sources) {
      expect(s.settled).toBe(50);
      expect(s.outstanding).toBe(0);
    }
    expect(v.balance).toBe(0);
  });

  it('rolls up per-section totals (Radiology first)', () => {
    const v = buildSettlementAllocation(200, 150, twoCombined());
    expect(v.sections.map((s) => s.section)).toEqual([
      'RADIOLOGY',
      'DIAGNOSTICS',
    ]);
    const rad = v.sections[0]!;
    const diag = v.sections[1]!;
    expect(rad).toMatchObject({
      target: 100,
      settled: 100,
      outstanding: 0,
      orderCount: 2,
    });
    // ₹150 − ₹100 radiology = ₹50 into diagnostics (order 1's).
    expect(diag).toMatchObject({
      target: 100,
      settled: 50,
      outstanding: 50,
      orderCount: 2,
    });
  });

  it('scales targets to the approved amount when it is less than the collected basis', () => {
    const sources: SettlementSourceInput[] = [
      {
        id: 's1',
        orderId: 'o1-r',
        orderCode: 'R',
        parentOrderId: 'P1',
        section: 'RADIOLOGY',
        createdAt: at('2026-03-01T00:00:00Z'),
        collectedAmount: 100,
      },
      {
        id: 's2',
        orderId: 'o1-d',
        orderCode: 'D',
        parentOrderId: 'P1',
        section: 'DIAGNOSTICS',
        createdAt: at('2026-03-01T00:00:00Z'),
        collectedAmount: 100,
      },
    ];
    const v = buildSettlementAllocation(180, 0, sources);
    expect(v.sources.map((s) => s.target)).toEqual([90, 90]);
    // Settling the full approved amount clears all targets exactly.
    const full = buildSettlementAllocation(180, 180, sources);
    for (const s of full.sources) expect(s.outstanding).toBe(0);
  });

  it('is prefix-consistent: cumulative settled gives the same per-source result as summed payouts', () => {
    const src = twoCombined();
    const afterTwoPayouts = buildSettlementAllocation(200, 60 + 70, src);
    const cumulative = buildSettlementAllocation(200, 130, src);
    expect(cumulative.sources).toEqual(afterTwoPayouts.sources);
  });

  it('handles a settlement with no sources', () => {
    const v = buildSettlementAllocation(0, 0, []);
    expect(v.sources).toEqual([]);
    expect(v.sections).toEqual([]);
  });
});
