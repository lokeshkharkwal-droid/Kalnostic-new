import { DiscountMode, LabReportStatus, SampleStatus } from '@prisma/client';
import {
  classifyLine,
  deleteEligibility,
  findTargetRow,
  priceOfRow,
  recomputeLineDiscount,
  recomputeSnapshot,
  type SyncListRow,
  type SyncMoneySnapshot,
} from './price-sync.util';

/** Small deterministic random numbers (mulberry32): a failing case can be replayed from its seed. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (r: () => number, lo: number, hi: number) =>
  lo + Math.floor(r() * (hi - lo + 1));
const money = (n: number) => Math.round(n * 100) / 100;

describe('deleteEligibility: every report status x every sample status, against an independent statement of the rule', () => {
  // The rule in words: nothing is deletable once a report is APPROVED/PUBLISHED; nothing once any other result state exists;
  // nothing once ANY live report exists (a report is created at Accept); nothing once a sample is past "collected";
  // otherwise deletable.
  const LAB_WORK = new Set<SampleStatus>([
    'ACCEPTED',
    'ACQUIRED',
    'HALT',
    'ERROR',
    'STORED',
    'SENT_INTERNAL',
    'FORWARD_EXTERNAL',
    'OUTSOURCED',
    'RETURNED',
    'DISCARDED',
  ] as SampleStatus[]);
  const expected = (reports: LabReportStatus[], samples: SampleStatus[]) => {
    if (reports.some((s) => s === 'APPROVED' || s === 'PUBLISHED'))
      return 'REPORT_APPROVED';
    if (reports.some((s) => s !== 'PENDING')) return 'RESULT_ENTERED';
    if (reports.length > 0 || samples.some((s) => LAB_WORK.has(s)))
      return 'SAMPLE_ACCEPTED';
    return null;
  };
  const reportStatuses = Object.values(LabReportStatus);
  const sampleStatuses = Object.values(SampleStatus);

  it('agrees for each single report x each single sample (including "no report" / "no sample")', () => {
    const wrong: string[] = [];
    for (const rep of [null, ...reportStatuses])
      for (const smp of [null, ...sampleStatuses]) {
        const reports = rep ? [rep] : [];
        const samples = smp ? [smp] : [];
        const got = deleteEligibility({
          reportStatuses: reports,
          sampleStatuses: samples,
        });
        const want = expected(reports, samples);
        if (got.reason !== want || got.canDelete !== (want === null))
          wrong.push(`${rep}/${smp}: got ${got.reason}, wanted ${want}`);
      }
    expect(wrong).toEqual([]);
  });

  it('a panel line (several reports and samples): ONE blocking member blocks the whole line, the worst reason wins', () => {
    const wrong: string[] = [];
    const r = rng(11);
    for (let i = 0; i < 500; i++) {
      const reports = Array.from(
        { length: int(r, 0, 4) },
        () => reportStatuses[int(r, 0, reportStatuses.length - 1)]!,
      );
      const samples = Array.from(
        { length: int(r, 0, 4) },
        () => sampleStatuses[int(r, 0, sampleStatuses.length - 1)]!,
      );
      const got = deleteEligibility({
        reportStatuses: reports,
        sampleStatuses: samples,
      });
      const want = expected(reports, samples);
      if (got.reason !== want)
        wrong.push(
          `${reports.join(',')}|${samples.join(',')}: got ${got.reason}, wanted ${want}`,
        );
    }
    expect(wrong).toEqual([]);
  });

  it('every sample status is classified on purpose: these are the ones treated as "no lab work yet"', () => {
    // If a status is added to the SampleStatus enum, this list fails until someone decides which side it belongs to.
    const noLabWork = sampleStatuses.filter(
      (s) =>
        deleteEligibility({ reportStatuses: [], sampleStatuses: [s] })
          .canDelete,
    );
    expect(noLabWork.sort()).toEqual([
      'CANCELLED',
      'COLLECTED',
      'HOLD',
      'NEW',
      'REPEAT',
    ]);
  });

  it('every report status other than PENDING blocks (a newly added report status is blocked until decided)', () => {
    for (const s of reportStatuses.filter((x) => x !== 'PENDING')) {
      expect(
        deleteEligibility({ reportStatuses: [s], sampleStatuses: [] })
          .canDelete,
      ).toBe(false);
    }
  });

  it('the block messages are the ones the dialog shows, and a deletable line has no message', () => {
    expect(
      deleteEligibility({ reportStatuses: ['APPROVED'], sampleStatuses: [] })
        .message,
    ).toBe('Report approved, cannot be removed.');
    expect(
      deleteEligibility({ reportStatuses: ['SAVED'], sampleStatuses: [] })
        .message,
    ).toBe('Result entered, cannot be removed.');
    expect(
      deleteEligibility({ reportStatuses: [], sampleStatuses: ['ACCEPTED'] })
        .message,
    ).toContain('Sample accepted');
    expect(
      deleteEligibility({ reportStatuses: [], sampleStatuses: [] }),
    ).toEqual({ canDelete: true, reason: null, message: null });
  });
});

describe('findTargetRow and priceOfRow', () => {
  const row = (o: Partial<SyncListRow>): SyncListRow => ({
    id: 'r',
    listId: 'L',
    sourceId: 'S',
    listPrice: 100,
    isActive: true,
    isDefault: true,
    ...o,
  });

  it('matches only on source id, list id, active AND default', () => {
    expect(findTargetRow([row({})], 'S', 'L')?.id).toBe('r');
    expect(findTargetRow([row({ isActive: false })], 'S', 'L')).toBeNull();
    expect(findTargetRow([row({ isDefault: false })], 'S', 'L')).toBeNull();
    expect(findTargetRow([row({ listId: 'OTHER' })], 'S', 'L')).toBeNull();
    expect(findTargetRow([row({ sourceId: 'OTHER' })], 'S', 'L')).toBeNull();
  });

  it('with several variants of one source, the active default one is used, whatever the order', () => {
    const rows = [
      row({ id: 'inactive-default', isActive: false }),
      row({ id: 'active-non-default', isDefault: false }),
      row({ id: 'the-one' }),
    ];
    expect(findTargetRow(rows, 'S', 'L')?.id).toBe('the-one');
    expect(findTargetRow([...rows].reverse(), 'S', 'L')?.id).toBe('the-one');
  });

  it('a missing source id or list id never matches (no guessing by name or code)', () => {
    expect(findTargetRow([row({ sourceId: null })], null, 'L')).toBeNull();
    expect(findTargetRow([row({ sourceId: null })], 'S', 'L')).toBeNull();
    expect(findTargetRow([row({})], 'S', null)).toBeNull();
    expect(findTargetRow([], 'S', 'L')).toBeNull();
  });

  it('emergency price is used only when emergency pricing is on AND it is above zero; a zero falls back to the list price', () => {
    expect(priceOfRow(row({ emergencyPrice: 150 }), true)).toBe(150);
    expect(priceOfRow(row({ emergencyPrice: 150 }), false)).toBe(100);
    expect(priceOfRow(row({ emergencyPrice: 0 }), true)).toBe(100);
    expect(priceOfRow(row({}), true)).toBe(100);
  });
});

describe('classifyLine', () => {
  const target: SyncListRow = {
    id: 't',
    listId: 'NEW',
    sourceId: 'S',
    listPrice: 500,
    emergencyPrice: 900,
    isActive: true,
    isDefault: true,
  };

  it('a DIRECT line is never touched, whatever else is true', () => {
    expect(
      classifyLine({
        kind: 'DIRECT',
        priceListId: null,
        targetListId: 'NEW',
        targetRow: null,
        emergencyPricing: true,
      }),
    ).toEqual({ status: 'DIRECT', newPrice: null });
  });

  it('no target list at all: every line stays as it is, never "off-list"', () => {
    for (const kind of ['TEST', 'PANEL'] as const)
      expect(
        classifyLine({
          kind,
          priceListId: 'OLD',
          targetListId: null,
          targetRow: null,
          emergencyPricing: false,
        }).status,
      ).toBe('UNCHANGED');
  });

  it('a line already priced from the target list is UNCHANGED even when a row exists with another price', () => {
    expect(
      classifyLine({
        kind: 'TEST',
        priceListId: 'NEW',
        targetListId: 'NEW',
        targetRow: target,
        emergencyPricing: false,
      }),
    ).toEqual({ status: 'UNCHANGED', newPrice: null });
  });

  it('a line with an UNKNOWN price list is re-priced when the target row exists, off-list when not', () => {
    expect(
      classifyLine({
        kind: 'TEST',
        priceListId: null,
        targetListId: 'NEW',
        targetRow: target,
        emergencyPricing: false,
      }).status,
    ).toBe('REPRICED');
    expect(
      classifyLine({
        kind: 'TEST',
        priceListId: null,
        targetListId: 'NEW',
        targetRow: null,
        emergencyPricing: false,
      }).status,
    ).toBe('OFF_LIST');
  });

  it('emergency pricing applies to tests only; a panel line always takes the list price', () => {
    expect(
      classifyLine({
        kind: 'TEST',
        priceListId: 'OLD',
        targetListId: 'NEW',
        targetRow: target,
        emergencyPricing: true,
      }).newPrice,
    ).toBe(900);
    expect(
      classifyLine({
        kind: 'PANEL',
        priceListId: 'OLD',
        targetListId: 'NEW',
        targetRow: target,
        emergencyPricing: true,
      }).newPrice,
    ).toBe(500);
  });

  it('a target price of 0 is a real price (a free test), not "missing"', () => {
    expect(
      classifyLine({
        kind: 'TEST',
        priceListId: 'OLD',
        targetListId: 'NEW',
        targetRow: { ...target, listPrice: 0, emergencyPrice: 0 },
        emergencyPricing: false,
      }),
    ).toEqual({ status: 'REPRICED', newPrice: 0 });
  });
});

describe('recomputeLineDiscount: properties over random inputs', () => {
  it('always lands in [0, price], at 2 decimals, whatever the stored discount', () => {
    const r = rng(7);
    for (let i = 0; i < 3000; i++) {
      const price = int(r, -50, 5000);
      const mode = [DiscountMode.PERCENT, DiscountMode.AMOUNT, null][
        int(r, 0, 2)
      ]!;
      const out = recomputeLineDiscount(price, {
        discount: money(r() * 6000 - 100),
        discountMode: mode,
        discountValue: r() < 0.1 ? null : money(r() * 150 - 10),
      });
      expect(out).toBeGreaterThanOrEqual(0);
      expect(out).toBeLessThanOrEqual(Math.max(price, 0));
      expect(Math.abs(out * 100 - Math.round(out * 100))).toBeLessThan(1e-6);
    }
  });

  it('a PERCENT discount keeps its percentage; an AMOUNT one keeps its amount until the price drops below it', () => {
    expect(
      recomputeLineDiscount(800, {
        discount: 100,
        discountMode: DiscountMode.PERCENT,
        discountValue: 10,
      }),
    ).toBe(80);
    expect(
      recomputeLineDiscount(801, {
        discount: 0,
        discountMode: DiscountMode.PERCENT,
        discountValue: 7,
      }),
    ).toBe(56.07);
    expect(
      recomputeLineDiscount(800, {
        discount: 100,
        discountMode: DiscountMode.AMOUNT,
        discountValue: 100,
      }),
    ).toBe(100);
    expect(
      recomputeLineDiscount(60, {
        discount: 100,
        discountMode: DiscountMode.AMOUNT,
        discountValue: 100,
      }),
    ).toBe(60);
    expect(
      recomputeLineDiscount(800, {
        discount: 25,
        discountMode: null,
        discountValue: null,
      }),
    ).toBe(25); // legacy line, no mode
    expect(
      recomputeLineDiscount(0, {
        discount: 25,
        discountMode: DiscountMode.AMOUNT,
        discountValue: 25,
      }),
    ).toBe(0); // free test
  });

  it('a PERCENT discount over 100% can never make a line cost less than nothing', () => {
    expect(
      recomputeLineDiscount(500, {
        discount: 0,
        discountMode: DiscountMode.PERCENT,
        discountValue: 250,
      }),
    ).toBe(500);
  });
});

describe('recomputeSnapshot: properties over random orders', () => {
  const makeStored = (
    r: () => number,
  ): {
    stored: SyncMoneySnapshot;
    lines: { unitPrice: number; discount: number }[];
    paid: number;
  } => {
    const lines = Array.from({ length: int(r, 1, 7) }, () => {
      const unitPrice = int(r, 0, 4000);
      return {
        unitPrice,
        discount: money(
          Math.min(unitPrice, r() < 0.4 ? r() * unitPrice * 0.5 : 0),
        ),
      };
    });
    const gross = lines.reduce((s, l) => s + l.unitPrice, 0);
    const lineDisc = money(lines.reduce((s, l) => s + l.discount, 0));
    const pct = r() < 0.4;
    const orderDiscount = money(
      pct
        ? Math.round((gross * 10) / 100)
        : Math.min(r() * 300, Math.max(gross - lineDisc, 0)),
    );
    const net = money(Math.max(gross - lineDisc - orderDiscount, 0));
    const tds = r() < 0.3 ? Math.round(net * 0.1) : 0;
    return {
      stored: {
        totalAmount: gross,
        orderDiscount,
        orderDiscountMode:
          orderDiscount > 0
            ? pct
              ? DiscountMode.PERCENT
              : DiscountMode.AMOUNT
            : null,
        orderDiscountValue:
          orderDiscount > 0 ? (pct ? 10 : orderDiscount) : null,
        netDiscount: money(gross - net),
        netAmount: net,
        payableAmount: money(net - tds),
        remainingBalance: 0,
        tdsDeduction: tds,
      },
      lines,
      paid: money(r() * net * 1.2),
    };
  };

  it('keeps every figure consistent for 3000 random orders and random new prices', () => {
    const r = rng(2026);
    for (let i = 0; i < 3000; i++) {
      const { stored, lines, paid } = makeStored(r);
      const newLines = lines.map((l) => {
        const unitPrice = int(r, 0, 5000);
        return { unitPrice, discount: money(Math.min(unitPrice, l.discount)) };
      });
      const s = recomputeSnapshot({ stored, lines: newLines, paidTotal: paid });
      const gross = newLines.reduce((sum, l) => sum + l.unitPrice, 0);
      const lineDisc = money(newLines.reduce((sum, l) => sum + l.discount, 0));
      expect(s.totalAmount).toBe(gross);
      expect(s.orderDiscount).toBeGreaterThanOrEqual(0);
      expect(s.orderDiscount).toBeLessThanOrEqual(
        Math.max(money(gross - lineDisc), 0) + 0.005,
      );
      expect(s.netAmount).toBeGreaterThanOrEqual(0);
      expect(s.netAmount).toBeCloseTo(
        Math.max(gross - lineDisc - s.orderDiscount, 0),
        2,
      );
      expect(s.netDiscount).toBeCloseTo(gross - s.netAmount, 2);
      expect(s.payableAmount).toBeGreaterThanOrEqual(0);
      expect(s.remainingBalance).toBeGreaterThanOrEqual(0);
      expect(s.remainingBalance).toBeCloseTo(
        Math.max(s.payableAmount - paid, 0),
        2,
      );
      expect(s.tdsDeduction).toBeGreaterThanOrEqual(0);
      expect(s.tdsDeduction).toBeLessThanOrEqual(s.netAmount + 1);
      if (
        stored.orderDiscountMode === DiscountMode.PERCENT &&
        stored.orderDiscountValue != null
      ) {
        // a PERCENT order discount stays its percentage of the NEW gross (unless the room left is smaller)
        const wanted = money(
          Math.min(
            (gross * stored.orderDiscountValue) / 100,
            Math.max(gross - lineDisc, 0),
          ),
        );
        expect(s.orderDiscount).toBeCloseTo(wanted, 2);
      }
    }
  });

  it('is idempotent: running the snapshot again on its own output with the same lines changes nothing', () => {
    const r = rng(99);
    for (let i = 0; i < 2000; i++) {
      const { stored, lines, paid } = makeStored(r);
      const newLines = lines.map((l) => ({
        unitPrice: int(r, 0, 5000),
        discount: l.discount,
      }));
      const once = recomputeSnapshot({
        stored,
        lines: newLines.map((l) => ({
          ...l,
          discount: Math.min(l.discount, l.unitPrice),
        })),
        paidTotal: paid,
      });
      const twice = recomputeSnapshot({
        stored: once,
        lines: newLines.map((l) => ({
          ...l,
          discount: Math.min(l.discount, l.unitPrice),
        })),
        paidTotal: paid,
      });
      expect(twice).toEqual(once);
    }
  });

  it('never moves the amount already paid, and shows an overpaid order with a zero balance (the surplus is a refund, not a negative balance)', () => {
    const stored: SyncMoneySnapshot = {
      totalAmount: 1000,
      orderDiscount: 0,
      orderDiscountMode: null,
      orderDiscountValue: null,
      netDiscount: 0,
      netAmount: 1000,
      payableAmount: 1000,
      remainingBalance: 0,
      tdsDeduction: 0,
    };
    const s = recomputeSnapshot({
      stored,
      lines: [{ unitPrice: 600, discount: 0 }],
      paidTotal: 1000,
    });
    expect(s.netAmount).toBe(600);
    expect(s.remainingBalance).toBe(0);
  });

  it('a fixed order discount bigger than the new room is cut down to the room, so net is 0, never negative', () => {
    const stored: SyncMoneySnapshot = {
      totalAmount: 1000,
      orderDiscount: 900,
      orderDiscountMode: DiscountMode.AMOUNT,
      orderDiscountValue: 900,
      netDiscount: 900,
      netAmount: 100,
      payableAmount: 100,
      remainingBalance: 100,
      tdsDeduction: 0,
    };
    const s = recomputeSnapshot({
      stored,
      lines: [{ unitPrice: 300, discount: 0 }],
      paidTotal: 0,
    });
    expect(s.orderDiscount).toBe(300);
    expect(s.netAmount).toBe(0);
    expect(s.payableAmount).toBe(0);
  });

  it('an order with every line deleted (no lines) collapses to zero rather than throwing', () => {
    const stored: SyncMoneySnapshot = {
      totalAmount: 500,
      orderDiscount: 0,
      orderDiscountMode: null,
      orderDiscountValue: null,
      netDiscount: 0,
      netAmount: 500,
      payableAmount: 500,
      remainingBalance: 500,
      tdsDeduction: 50,
    };
    const s = recomputeSnapshot({ stored, lines: [], paidTotal: 0 });
    expect(s.netAmount).toBe(0);
    expect(s.payableAmount).toBeGreaterThanOrEqual(0);
  });
});
