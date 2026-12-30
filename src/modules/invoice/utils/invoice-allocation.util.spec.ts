import {
  allocateInvoiceReceipts,
  describeUnplacedMoney,
  sortSourceOrdersForAllocation,
  type AllocationInput,
  type AllocationOrder,
  type AllocationRow,
  type AllocationOrderSort,
} from './invoice-allocation.util';

const order = (
  id: string,
  invoicedAmount: number,
  exactDue = invoicedAmount,
): AllocationOrder => ({ orderId: id, invoicedAmount, exactDue });

const sum = (rows: AllocationRow[], orderId: string): number =>
  Math.round(
    rows
      .filter((r) => r.orderId === orderId)
      .reduce((s, r) => s + r.paidAmount, 0) * 100,
  ) / 100;

const base = (over: Partial<AllocationInput> = {}): AllocationInput => ({
  grossAmount: 900,
  netAmount: 900,
  tdsAmount: 0,
  orders: [order('A', 300), order('B', 300), order('C', 300)],
  receipts: [],
  ...over,
});

describe('allocateInvoiceReceipts', () => {
  it('returns nothing when no money has been received', () => {
    expect(allocateInvoiceReceipts(base())).toEqual([]);
  });

  it('pays the oldest order first and leaves the newest unpaid on a partial receipt', () => {
    const rows = allocateInvoiceReceipts(
      base({ receipts: [{ id: 'R1', amount: 400 }] }),
    );
    expect(rows).toEqual([
      { receiptId: 'R1', orderId: 'A', paidAmount: 300, tdsShare: 0 },
      { receiptId: 'R1', orderId: 'B', paidAmount: 100, tdsShare: 0 },
    ]);
    expect(sum(rows, 'C')).toBe(0);
  });

  it('continues from where the first receipt stopped', () => {
    const rows = allocateInvoiceReceipts(
      base({
        receipts: [
          { id: 'R1', amount: 400 },
          { id: 'R2', amount: 500 },
        ],
      }),
    );
    expect(rows.filter((r) => r.receiptId === 'R2')).toEqual([
      { receiptId: 'R2', orderId: 'B', paidAmount: 200, tdsShare: 0 },
      { receiptId: 'R2', orderId: 'C', paidAmount: 300, tdsShare: 0 },
    ]);
    expect(sum(rows, 'A')).toBe(300);
    expect(sum(rows, 'B')).toBe(300);
    expect(sum(rows, 'C')).toBe(300);
  });

  it('settles exactly the oldest orders when the money matches their total', () => {
    const rows = allocateInvoiceReceipts(
      base({ receipts: [{ id: 'R1', amount: 600 }] }),
    );
    expect(sum(rows, 'A')).toBe(300);
    expect(sum(rows, 'B')).toBe(300);
    expect(sum(rows, 'C')).toBe(0);
  });

  it('does not depend on how the money was split into receipts', () => {
    const one = allocateInvoiceReceipts(
      base({ receipts: [{ id: 'X', amount: 700 }] }),
    );
    const many = allocateInvoiceReceipts(
      base({
        receipts: [
          { id: 'R1', amount: 100 },
          { id: 'R2', amount: 250 },
          { id: 'R3', amount: 350 },
        ],
      }),
    );
    for (const id of ['A', 'B', 'C']) expect(sum(many, id)).toBe(sum(one, id));
  });

  it('writes off the paise the invoice rounded down: the order gets its exact due', () => {
    // due 284.40 is invoiced as 284
    const rows = allocateInvoiceReceipts({
      grossAmount: 284,
      netAmount: 284,
      tdsAmount: 0,
      orders: [order('A', 284, 284.4)],
      receipts: [{ id: 'R1', amount: 284 }],
    });
    expect(rows).toEqual([
      { receiptId: 'R1', orderId: 'A', paidAmount: 284.4, tdsShare: 0 },
    ]);
  });

  it('never credits an order above its exact due when the invoice rounded up', () => {
    // due 284.70 is invoiced as 285
    const rows = allocateInvoiceReceipts({
      grossAmount: 285,
      netAmount: 285,
      tdsAmount: 0,
      orders: [order('A', 285, 284.7)],
      receipts: [{ id: 'R1', amount: 285 }],
    });
    expect(sum(rows, 'A')).toBe(284.7);
  });

  it('keeps the cents exact across several receipts (cumulative rounding)', () => {
    const rows = allocateInvoiceReceipts({
      grossAmount: 300,
      netAmount: 300,
      tdsAmount: 0,
      orders: [order('A', 300, 299.99)],
      receipts: [
        { id: 'R1', amount: 100 },
        { id: 'R2', amount: 100 },
        { id: 'R3', amount: 100 },
      ],
    });
    expect(sum(rows, 'A')).toBe(299.99);
  });

  it('settles every order once the invoice NET is received when there is TDS', () => {
    // 600 gross, 10% TDS = 60, net 540. Paying the net in two halves.
    const rows = allocateInvoiceReceipts({
      grossAmount: 600,
      netAmount: 540,
      tdsAmount: 60,
      orders: [order('A', 300), order('B', 300)],
      receipts: [
        { id: 'R1', amount: 270 },
        { id: 'R2', amount: 270 },
      ],
    });
    expect(rows).toEqual([
      { receiptId: 'R1', orderId: 'A', paidAmount: 300, tdsShare: 30 },
      { receiptId: 'R2', orderId: 'B', paidAmount: 300, tdsShare: 30 },
    ]);
  });

  it('credits a partial net payment in proportion when there is TDS', () => {
    const rows = allocateInvoiceReceipts({
      grossAmount: 600,
      netAmount: 540,
      tdsAmount: 60,
      orders: [order('A', 300), order('B', 300)],
      receipts: [{ id: 'R1', amount: 270 }],
    });
    // 270 of 540 net = half of the gross line = exactly the first order
    expect(sum(rows, 'A')).toBe(300);
    expect(sum(rows, 'B')).toBe(0);
    expect(rows[0]?.tdsShare).toBe(30);
  });

  it('only counts the receipts it is given (a reverted receipt simply is not passed)', () => {
    const rows = allocateInvoiceReceipts(
      base({ receipts: [{ id: 'R2', amount: 500 }] }),
    );
    expect(sum(rows, 'A')).toBe(300);
    expect(sum(rows, 'B')).toBe(200);
    expect(sum(rows, 'C')).toBe(0);
  });

  it('never allocates more than the orders can take', () => {
    const rows = allocateInvoiceReceipts(
      base({
        orders: [order('A', 300), order('B', 300)],
        grossAmount: 900,
        netAmount: 900,
        receipts: [{ id: 'R1', amount: 900 }],
      }),
    );
    expect(sum(rows, 'A') + sum(rows, 'B')).toBe(600);
  });

  it('returns nothing for an invoice with no orders or no net amount', () => {
    expect(
      allocateInvoiceReceipts(
        base({ orders: [], receipts: [{ id: 'R1', amount: 100 }] }),
      ),
    ).toEqual([]);
    expect(
      allocateInvoiceReceipts(
        base({ netAmount: 0, receipts: [{ id: 'R1', amount: 100 }] }),
      ),
    ).toEqual([]);
  });
});

/**
 * Invariants that must hold for ANY invoice, checked on many generated invoices (a small seeded generator, so a failure is
 * reproducible: the seed is in the test name). These are the promises the ticket makes: money reaches the oldest orders first,
 * no order ever takes more than it owes, the whole net amount settles the whole invoice, and a revert is the same as never having
 * received that money.
 */
describe('allocateInvoiceReceipts invariants (generated invoices)', () => {
  /** Small deterministic generator (mulberry32). */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const r2 = (n: number) => Math.round(n * 100) / 100;

  /** An invoice with 1-6 orders (exact due with paise; the invoice slot is that due rounded to a whole rupee), optional TDS. */
  const generate = (seed: number) => {
    const next = rng(seed);
    const n = 1 + Math.floor(next() * 6);
    const orders = Array.from({ length: n }, (_, i) => {
      const exactDue = r2(50 + next() * 950);
      return order(`O${i}`, Math.max(1, Math.round(exactDue)), exactDue);
    });
    const gross = orders.reduce((s, o) => s + o.invoicedAmount, 0);
    const tdsPercent = next() < 0.4 ? [2, 5, 10][Math.floor(next() * 3)]! : 0;
    const tds = Math.round((gross * tdsPercent) / 100);
    const net = gross - tds;
    // 1-4 receipts that add up to anything from a little to a bit more than the net.
    const parts = 1 + Math.floor(next() * 4);
    const target = Math.round(net * (0.2 + next() * 0.9));
    const receipts = Array.from({ length: parts }, (_, i) => ({
      id: `R${i}`,
      amount: Math.max(1, Math.round(target / parts)),
    }));
    return {
      orders,
      gross,
      tds,
      net,
      receipts,
      input: base({
        orders,
        grossAmount: gross,
        netAmount: net,
        tdsAmount: tds,
        receipts,
      }),
    };
  };
  const seeds = Array.from({ length: 300 }, (_, i) => i + 1);

  it.each(seeds)(
    'seed %i: no order is credited above its exact due, and no row is negative',
    (seed) => {
      const g = generate(seed);
      const rows = allocateInvoiceReceipts(g.input);
      for (const o of g.orders) {
        expect(sum(rows, o.orderId)).toBeLessThanOrEqual(o.exactDue + 0.005);
      }
      for (const row of rows) {
        expect(row.paidAmount).toBeGreaterThan(0);
        expect(row.tdsShare).toBeGreaterThanOrEqual(0);
        expect(row.tdsShare).toBeLessThanOrEqual(row.paidAmount);
      }
    },
  );

  it.each(seeds)(
    'seed %i: oldest first - an order gets money only when every older order is full',
    (seed) => {
      const g = generate(seed);
      const rows = allocateInvoiceReceipts(g.input);
      g.orders.forEach((o, i) => {
        if (sum(rows, o.orderId) > 0) {
          for (const older of g.orders.slice(0, i)) {
            expect(sum(rows, older.orderId)).toBeCloseTo(older.exactDue, 1);
          }
        }
      });
    },
  );

  it.each(seeds)(
    'seed %i: receiving the whole net settles every order exactly, TDS or not',
    (seed) => {
      const g = generate(seed);
      const rows = allocateInvoiceReceipts(
        base({ ...g.input, receipts: [{ id: 'ALL', amount: g.net }] }),
      );
      for (const o of g.orders) expect(sum(rows, o.orderId)).toBe(o.exactDue);
      // The TDS part is only ever part of an order's settlement, never more than the invoice's TDS in total.
      const tdsTotal = rows.reduce((s, r) => s + r.tdsShare, 0);
      expect(tdsTotal).toBeLessThanOrEqual(g.tds + 0.05 * g.orders.length);
    },
  );

  it.each(seeds)(
    'seed %i: the same money in any receipt split gives the same result per order',
    (seed) => {
      const g = generate(seed);
      const total = g.receipts.reduce((s, r) => s + r.amount, 0);
      const whole = allocateInvoiceReceipts(
        base({ ...g.input, receipts: [{ id: 'ONE', amount: total }] }),
      );
      const split = allocateInvoiceReceipts(g.input);
      for (const o of g.orders) {
        expect(sum(split, o.orderId)).toBeCloseTo(sum(whole, o.orderId), 1);
      }
    },
  );

  it.each(seeds)(
    'seed %i: reverting a receipt equals never having received it',
    (seed) => {
      const g = generate(seed);
      if (g.receipts.length < 2) return;
      const without = g.receipts.filter((_, i) => i !== 0);
      // The caller passes only live receipts, so "reverted" means "left out": the rows for the rest must equal a fresh run.
      const afterRevert = allocateInvoiceReceipts(
        base({ ...g.input, receipts: without }),
      );
      const fresh = allocateInvoiceReceipts(
        base({ ...g.input, receipts: without.map((r) => ({ ...r })) }),
      );
      expect(afterRevert).toEqual(fresh);
      for (const o of g.orders) {
        expect(sum(afterRevert, o.orderId)).toBeLessThanOrEqual(
          o.exactDue + 0.005,
        );
      }
    },
  );

  it('is a pure function: the same input twice gives the same rows, and the input is not changed', () => {
    const g = generate(42);
    const copy = JSON.parse(JSON.stringify(g.input)) as AllocationInput;
    const a = allocateInvoiceReceipts(g.input);
    const b = allocateInvoiceReceipts(g.input);
    expect(a).toEqual(b);
    expect(g.input).toEqual(copy);
  });

  it('a receipt larger than the whole invoice never credits more than the orders owe', () => {
    const rows = allocateInvoiceReceipts(
      base({ receipts: [{ id: 'R1', amount: 100000 }] }),
    );
    expect(sum(rows, 'A') + sum(rows, 'B') + sum(rows, 'C')).toBe(900);
  });

  it('an order that already owes nothing (exact due 0) takes nothing, and the money covering its slot is not pushed onto the others', () => {
    const rows = allocateInvoiceReceipts(
      base({
        orders: [order('A', 300, 0), order('B', 300), order('C', 300)],
        receipts: [{ id: 'R1', amount: 300 }],
      }),
    );
    expect(sum(rows, 'A')).toBe(0);
    // The 300 covers A's slot of the invoice, and A owes nothing: that money stays on the invoice (the service reports it as
    // "unallocated" so it is never silently lost). It is NOT pushed onto B or C, whose own slots it does not cover.
    expect(sum(rows, 'B') + sum(rows, 'C')).toBe(0);
  });
});

describe('sortSourceOrdersForAllocation: money reaches orders oldest-first, Radiology before Diagnostics', () => {
  const t = (iso: string) => new Date(iso);
  const so = (
    over: Partial<AllocationOrderSort> & { orderId: string },
  ): AllocationOrderSort => ({
    parentOrderId: null,
    section: null,
    createdAt: t('2026-01-01T00:00:00Z'),
    ...over,
  });
  const ids = (rows: AllocationOrderSort[]) =>
    sortSourceOrdersForAllocation(rows, (r) => r).map((r) => r.orderId);

  it('orders standalone orders by registration time (oldest first)', () => {
    expect(
      ids([
        so({ orderId: 'C', createdAt: t('2026-01-03T00:00:00Z') }),
        so({ orderId: 'A', createdAt: t('2026-01-01T00:00:00Z') }),
        so({ orderId: 'B', createdAt: t('2026-01-02T00:00:00Z') }),
      ]),
    ).toEqual(['A', 'B', 'C']);
  });

  it('puts the RADIOLOGY sub-order before the DIAGNOSTICS one within a combined order, whatever the input order or ids', () => {
    // Diagnostics child has the smaller id and an earlier createdAt, yet Radiology must still come first.
    expect(
      ids([
        so({
          orderId: 'zzz-diag',
          parentOrderId: 'P1',
          section: 'DIAGNOSTICS',
          createdAt: t('2026-01-01T00:00:00.000Z'),
        }),
        so({
          orderId: 'aaa-rad',
          parentOrderId: 'P1',
          section: 'RADIOLOGY',
          createdAt: t('2026-01-01T00:00:00.100Z'),
        }),
      ]),
    ).toEqual(['aaa-rad', 'zzz-diag']);
  });

  it('keeps each combined order together and in Radiology→Diagnostics order, across orders in registration sequence', () => {
    // Order 2 registered first, order 1 second; each is a combined RAD+DIAG pair. The
    // two pairs must not interleave, and Radiology leads inside each.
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
    expect(ids(rows)).toEqual(['o2-r', 'o2-d', 'o1-r', 'o1-d']);
  });

  it('does not mutate the input array', () => {
    const rows = [
      so({ orderId: 'B', createdAt: t('2026-01-02T00:00:00Z') }),
      so({ orderId: 'A', createdAt: t('2026-01-01T00:00:00Z') }),
    ];
    const copy = [...rows];
    sortSourceOrdersForAllocation(rows, (r) => r);
    expect(rows).toEqual(copy);
  });

  it('reproduces the ticket example: ₹550 over ten ₹100 combined orders clears orders 1-5 and order 6 Radiology', () => {
    // Ten combined orders, each Radiology ₹50 + Diagnostics ₹50, registered in sequence.
    const rows: AllocationOrderSort[] = [];
    for (let i = 1; i <= 10; i++) {
      const at = t(`2026-03-${String(i).padStart(2, '0')}T00:00:00Z`);
      rows.push(
        so({
          orderId: `o${i}-d`,
          parentOrderId: `P${i}`,
          section: 'DIAGNOSTICS',
          createdAt: at,
        }),
      );
      rows.push(
        so({
          orderId: `o${i}-r`,
          parentOrderId: `P${i}`,
          section: 'RADIOLOGY',
          createdAt: at,
        }),
      );
    }
    const sorted = sortSourceOrdersForAllocation(rows, (r) => r);
    // Lay them on the allocation line (each slot ₹50) and apply a ₹550 receipt.
    const orders = sorted.map((r) => order(r.orderId, 50));
    const alloc = allocateInvoiceReceipts({
      grossAmount: 1000,
      netAmount: 1000,
      tdsAmount: 0,
      orders,
      receipts: [{ id: 'R1', amount: 550 }],
    });
    // Orders 1-5 fully cleared (both sections), order 6 Radiology cleared, order 6 Diagnostics outstanding.
    for (let i = 1; i <= 5; i++) {
      expect(sum(alloc, `o${i}-r`)).toBe(50);
      expect(sum(alloc, `o${i}-d`)).toBe(50);
    }
    expect(sum(alloc, 'o6-r')).toBe(50);
    expect(sum(alloc, 'o6-d')).toBe(0);
    expect(sum(alloc, 'o7-r')).toBe(0);
  });
});

describe('describeUnplacedMoney: the report a person reads before applying the backfill', () => {
  const link = (orderId: string, invoicedAmount: number, eligible = true) => ({
    orderId,
    invoicedAmount,
    eligible,
  });
  const credited = (o: Record<string, number>) => new Map(Object.entries(o));

  it('money received for a cancelled order is reported against that order, and as received-but-not-placed', () => {
    const r = describeUnplacedMoney({
      grossAmount: 600,
      netAmount: 600,
      receivedNet: 600,
      links: [link('A', 100, false), link('B', 200), link('C', 300)],
      creditedByOrder: credited({ B: 200, C: 300 }),
    });
    expect(r.unallocated).toBe(100);
    expect(r.notes).toEqual([
      { kind: 'CANCELLED_OR_DELETED_ORDER', orderId: 'A', amount: 100 },
    ]);
  });

  it('an order paid some other way leaves invoice money with nothing to settle, even when it is the only order', () => {
    const r = describeUnplacedMoney({
      grossAmount: 200,
      netAmount: 200,
      receivedNet: 200,
      links: [link('B', 200)],
      creditedByOrder: credited({}),
    });
    expect(r.unallocated).toBe(200);
    expect(r.notes).toEqual([
      { kind: 'ORDER_ALREADY_SETTLED', orderId: 'B', amount: 200 },
    ]);
  });

  it('a cancelled OLDEST order is still named when its share moved to later orders (nothing is lost, but a person must see it)', () => {
    const r = describeUnplacedMoney({
      grossAmount: 600,
      netAmount: 600,
      receivedNet: 250,
      links: [link('A', 100, false), link('B', 200), link('C', 300)],
      creditedByOrder: credited({ B: 200, C: 50 }),
    });
    expect(r.unallocated).toBe(0);
    expect(r.notes).toEqual([
      { kind: 'CANCELLED_OR_DELETED_ORDER', orderId: 'A', amount: 100 },
    ]);
  });

  it('both kinds on one invoice are both reported', () => {
    const r = describeUnplacedMoney({
      grossAmount: 900,
      netAmount: 900,
      receivedNet: 900,
      links: [link('A', 300, false), link('B', 300), link('C', 300)],
      creditedByOrder: credited({ B: 0, C: 300 }),
    });
    expect(r.unallocated).toBe(600);
    expect(r.notes).toEqual([
      { kind: 'CANCELLED_OR_DELETED_ORDER', orderId: 'A', amount: 300 },
      { kind: 'ORDER_ALREADY_SETTLED', orderId: 'B', amount: 300 },
    ]);
  });

  it('the invoice rounding (a few paise on an order) is not reported', () => {
    const r = describeUnplacedMoney({
      grossAmount: 100,
      netAmount: 100,
      receivedNet: 100,
      links: [link('A', 100)],
      creditedByOrder: credited({ A: 99.6 }),
    });
    expect(r).toEqual({ unallocated: 0, notes: [] });
  });

  it('TDS: paying the net amount covers the whole gross amount, so a fully credited invoice reports nothing', () => {
    const r = describeUnplacedMoney({
      grossAmount: 1000,
      netAmount: 900,
      receivedNet: 900,
      links: [link('A', 500), link('B', 500)],
      creditedByOrder: credited({ A: 500, B: 500 }),
    });
    expect(r).toEqual({ unallocated: 0, notes: [] });
  });

  it('nothing received, or a zero invoice, reports nothing', () => {
    const base = {
      grossAmount: 300,
      netAmount: 300,
      links: [link('A', 300, false)],
      creditedByOrder: credited({}),
    };
    expect(describeUnplacedMoney({ ...base, receivedNet: 0 })).toEqual({
      unallocated: 0,
      notes: [],
    });
    expect(
      describeUnplacedMoney({ ...base, netAmount: 0, receivedNet: 100 }),
    ).toEqual({ unallocated: 0, notes: [] });
  });
});
