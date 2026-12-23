import { DiscountMode, LabReportStatus, SampleStatus } from '@prisma/client';
import {
  classifyLine,
  deleteEligibility,
  findTargetRow,
  isLineSynced,
  priceOfRow,
  recomputeLineDiscount,
  recomputeSnapshot,
  SyncListRow,
  SyncMoneySnapshot,
} from './price-sync.util';

const row = (over: Partial<SyncListRow> = {}): SyncListRow => ({
  id: 'row-new',
  listId: 'list-abc',
  sourceId: 'src-1',
  listPrice: 800,
  emergencyPrice: 0,
  isActive: true,
  isDefault: true,
  ...over,
});

describe('priceOfRow', () => {
  it('charges the list price normally', () => {
    expect(priceOfRow(row({ emergencyPrice: 1200 }), false)).toBe(800);
  });
  it('charges the emergency price when the order is emergency-priced and it is above 0', () => {
    expect(priceOfRow(row({ emergencyPrice: 1200 }), true)).toBe(1200);
  });
  it('falls back to the list price when the row has no emergency price', () => {
    expect(priceOfRow(row({ emergencyPrice: 0 }), true)).toBe(800);
    expect(priceOfRow(row({ emergencyPrice: undefined }), true)).toBe(800);
  });
});

describe('findTargetRow', () => {
  it('matches by Master Data source in the target list (active default variant)', () => {
    const rows = [
      row({ id: 'other-list', listId: 'list-walkin' }),
      row({ id: 'wanted' }),
    ];
    expect(findTargetRow(rows, 'src-1', 'list-abc')?.id).toBe('wanted');
  });
  it('never matches an inactive row or a non-default variant', () => {
    expect(
      findTargetRow([row({ isActive: false })], 'src-1', 'list-abc'),
    ).toBeNull();
    expect(
      findTargetRow([row({ isDefault: false })], 'src-1', 'list-abc'),
    ).toBeNull();
  });
  it('never matches a different source, even with the same name or code', () => {
    expect(
      findTargetRow([row({ sourceId: 'src-2' })], 'src-1', 'list-abc'),
    ).toBeNull();
  });
  it('cannot match a line whose own row has no source (branch-only item)', () => {
    expect(
      findTargetRow([row({ sourceId: null })], null, 'list-abc'),
    ).toBeNull();
  });
  it('returns null when the order has no target list', () => {
    expect(findTargetRow([row()], 'src-1', null)).toBeNull();
  });
});

describe('classifyLine', () => {
  const base = {
    kind: 'TEST' as const,
    priceListId: 'list-walkin',
    targetListId: 'list-abc',
    targetRow: row(),
    emergencyPricing: false,
  };
  it('never touches a free-text line', () => {
    expect(classifyLine({ ...base, kind: 'DIRECT' })).toEqual({
      status: 'DIRECT',
      newPrice: null,
    });
  });
  it('leaves a line already priced from the new list alone', () => {
    expect(classifyLine({ ...base, priceListId: 'list-abc' }).status).toBe(
      'UNCHANGED',
    );
  });
  it('re-prices a line the new list carries', () => {
    expect(classifyLine(base)).toEqual({ status: 'REPRICED', newPrice: 800 });
  });
  it('marks a line the new list does not carry as off-list', () => {
    expect(classifyLine({ ...base, targetRow: null })).toEqual({
      status: 'OFF_LIST',
      newPrice: null,
    });
  });
  it('uses the emergency price for a test but never for a panel', () => {
    const withEmergency = row({ emergencyPrice: 1200 });
    expect(
      classifyLine({
        ...base,
        targetRow: withEmergency,
        emergencyPricing: true,
      }).newPrice,
    ).toBe(1200);
    expect(
      classifyLine({
        ...base,
        kind: 'PANEL',
        targetRow: withEmergency,
        emergencyPricing: true,
      }).newPrice,
    ).toBe(800);
  });
  it('treats a line with an unknown price list as needing a look (off-list when no row)', () => {
    expect(
      classifyLine({ ...base, priceListId: null, targetRow: null }).status,
    ).toBe('OFF_LIST');
  });
});

describe('isLineSynced', () => {
  const l = {
    kind: 'TEST' as const,
    priceReviewedListId: null,
    rateListId: null,
    rowListId: 'list-walkin',
    orderListId: 'list-abc',
  };
  it('is not synced when the line still comes from the old list', () => {
    expect(isLineSynced(l)).toBe(false);
  });
  it('is synced once a sync reviewed it against the order list (even if kept at its old price)', () => {
    expect(isLineSynced({ ...l, priceReviewedListId: 'list-abc' })).toBe(true);
  });
  it('is synced when its row already belongs to the order list', () => {
    expect(isLineSynced({ ...l, rowListId: 'list-abc' })).toBe(true);
  });
  it('is not synced when a later panel change moved the order list again', () => {
    expect(
      isLineSynced({
        ...l,
        priceReviewedListId: 'list-abc',
        orderListId: 'list-xyz',
      }),
    ).toBe(false);
  });
  it('treats free-text lines and orders with no list as synced', () => {
    expect(isLineSynced({ ...l, kind: 'DIRECT' })).toBe(true);
    expect(isLineSynced({ ...l, orderListId: null })).toBe(true);
  });
});

describe('recomputeLineDiscount', () => {
  it('keeps a percentage discount as the same percentage of the new price', () => {
    expect(
      recomputeLineDiscount(800, {
        discount: 100,
        discountMode: DiscountMode.PERCENT,
        discountValue: 10,
      }),
    ).toBe(80);
  });
  it('keeps a fixed amount discount as the same amount', () => {
    expect(
      recomputeLineDiscount(800, {
        discount: 100,
        discountMode: DiscountMode.AMOUNT,
        discountValue: 100,
      }),
    ).toBe(100);
  });
  it('keeps a legacy discount (no mode) as an amount', () => {
    expect(
      recomputeLineDiscount(800, {
        discount: 100,
        discountMode: null,
        discountValue: null,
      }),
    ).toBe(100);
  });
  it('never exceeds the new price', () => {
    expect(
      recomputeLineDiscount(60, {
        discount: 100,
        discountMode: DiscountMode.AMOUNT,
        discountValue: 100,
      }),
    ).toBe(60);
  });
  it('keeps two decimal places', () => {
    expect(
      recomputeLineDiscount(333, {
        discount: 0,
        discountMode: DiscountMode.PERCENT,
        discountValue: 12.5,
      }),
    ).toBe(41.63);
  });
});

describe('recomputeSnapshot', () => {
  const stored = (
    over: Partial<SyncMoneySnapshot> = {},
  ): SyncMoneySnapshot => ({
    totalAmount: 3850,
    orderDiscount: 0,
    orderDiscountMode: null,
    orderDiscountValue: null,
    netDiscount: 0,
    netAmount: 3850,
    payableAmount: 3850,
    remainingBalance: 2850,
    tdsDeduction: 0,
    ...over,
  });

  it('moves gross, net, payable and balance with the new prices', () => {
    const out = recomputeSnapshot({
      stored: stored(),
      lines: [
        { unitPrice: 1500, discount: 0 },
        { unitPrice: 1800, discount: 0 },
      ],
      paidTotal: 1000,
    });
    expect(out.totalAmount).toBe(3300);
    expect(out.netAmount).toBe(3300);
    expect(out.payableAmount).toBe(3300);
    expect(out.remainingBalance).toBe(2300);
    expect(out.netDiscount).toBe(0);
  });

  it('keeps a percentage ORDER discount as the same percentage of the new gross', () => {
    const out = recomputeSnapshot({
      stored: stored({
        totalAmount: 4000,
        orderDiscount: 400,
        orderDiscountMode: DiscountMode.PERCENT,
        orderDiscountValue: 10,
        netDiscount: 400,
        netAmount: 3600,
        payableAmount: 3600,
      }),
      lines: [{ unitPrice: 3000, discount: 0 }],
      paidTotal: 0,
    });
    expect(out.orderDiscount).toBe(300);
    expect(out.netAmount).toBe(2700);
    expect(out.payableAmount).toBe(2700);
    expect(out.netDiscount).toBe(300);
  });

  it('keeps a fixed ORDER discount amount (never more than the new room)', () => {
    const out = recomputeSnapshot({
      stored: stored({
        orderDiscount: 500,
        netAmount: 3350,
        payableAmount: 3350,
        totalAmount: 3850,
        netDiscount: 500,
      }),
      lines: [{ unitPrice: 400, discount: 0 }],
      paidTotal: 0,
    });
    expect(out.orderDiscount).toBe(400);
    expect(out.netAmount).toBe(0);
  });

  it('subtracts line discounts before the order discount', () => {
    const out = recomputeSnapshot({
      stored: stored({
        totalAmount: 1000,
        netAmount: 1000,
        payableAmount: 1000,
      }),
      lines: [{ unitPrice: 1000, discount: 100 }],
      paidTotal: 0,
    });
    expect(out.netAmount).toBe(900);
    expect(out.netDiscount).toBe(100);
  });

  it('leaves sample / visit charges alone: payable moves by exactly the change in net', () => {
    // stored net 3600 + visit 100 = payable 3700
    const out = recomputeSnapshot({
      stored: stored({
        totalAmount: 3600,
        netAmount: 3600,
        payableAmount: 3700,
        remainingBalance: 3700,
      }),
      lines: [{ unitPrice: 2700, discount: 0 }],
      paidTotal: 0,
    });
    expect(out.netAmount).toBe(2700);
    expect(out.payableAmount).toBe(2800);
  });

  it('keeps TDS as the same percentage of net, to a whole rupee', () => {
    // net 1000, TDS 100 (10%), payable 900
    const out = recomputeSnapshot({
      stored: stored({
        totalAmount: 1000,
        netAmount: 1000,
        payableAmount: 900,
        tdsDeduction: 100,
      }),
      lines: [{ unitPrice: 800, discount: 0 }],
      paidTotal: 0,
    });
    expect(out.tdsDeduction).toBe(80);
    expect(out.payableAmount).toBe(720);
  });

  it('floors the balance at 0 when the patient has paid more than the new payable', () => {
    const out = recomputeSnapshot({
      stored: stored(),
      lines: [{ unitPrice: 500, discount: 0 }],
      paidTotal: 1000,
    });
    expect(out.payableAmount).toBe(500);
    expect(out.remainingBalance).toBe(0);
  });
});

describe('deleteEligibility', () => {
  const ok = { canDelete: true, reason: null, message: null };

  it('allows a test that is registered and not collected (no sample, no report)', () => {
    expect(
      deleteEligibility({ reportStatuses: [], sampleStatuses: [] }),
    ).toEqual(ok);
    expect(
      deleteEligibility({
        reportStatuses: [],
        sampleStatuses: [SampleStatus.NEW],
      }),
    ).toEqual(ok);
  });

  it('allows a test collected but not yet accepted', () => {
    expect(
      deleteEligibility({
        reportStatuses: [],
        sampleStatuses: [SampleStatus.COLLECTED],
      }),
    ).toEqual(ok);
    expect(
      deleteEligibility({
        reportStatuses: [],
        sampleStatuses: [SampleStatus.HOLD],
      }),
    ).toEqual(ok);
  });

  it('blocks an accepted sample, with or without a report yet', () => {
    const accepted = deleteEligibility({
      reportStatuses: [],
      sampleStatuses: [SampleStatus.ACCEPTED],
    });
    expect(accepted.canDelete).toBe(false);
    expect(accepted.reason).toBe('SAMPLE_ACCEPTED');
    expect(accepted.message).toMatch(/Sample accepted/);
    expect(
      deleteEligibility({
        reportStatuses: [LabReportStatus.PENDING],
        sampleStatuses: [SampleStatus.ACCEPTED],
      }).reason,
    ).toBe('SAMPLE_ACCEPTED');
  });

  it('blocks any live report even when the sample looks early (a report exists only after acceptance)', () => {
    expect(
      deleteEligibility({
        reportStatuses: [LabReportStatus.PENDING],
        sampleStatuses: [SampleStatus.REPEAT],
      }).reason,
    ).toBe('SAMPLE_ACCEPTED');
  });

  it.each([
    LabReportStatus.PARTIAL_PENDING,
    LabReportStatus.SAVED,
    LabReportStatus.VALIDATION_PENDING,
    LabReportStatus.RESULT_DONE,
    LabReportStatus.PROVISIONAL,
    LabReportStatus.ERROR_REPORTED,
    LabReportStatus.RESULT_REJECTED,
  ])('blocks a result entered but not approved (%s)', (status) => {
    const r = deleteEligibility({
      reportStatuses: [status],
      sampleStatuses: [SampleStatus.ACCEPTED],
    });
    expect(r.canDelete).toBe(false);
    expect(r.reason).toBe('RESULT_ENTERED');
  });

  it.each([LabReportStatus.APPROVED, LabReportStatus.PUBLISHED])(
    'blocks an approved report (%s)',
    (status) => {
      const r = deleteEligibility({
        reportStatuses: [status],
        sampleStatuses: [SampleStatus.ACCEPTED],
      });
      expect(r.reason).toBe('REPORT_APPROVED');
      expect(r.message).toBe('Report approved, cannot be removed.');
    },
  );

  it('uses the strictest reason across a panel line with several member reports', () => {
    const r = deleteEligibility({
      reportStatuses: [LabReportStatus.PENDING, LabReportStatus.APPROVED],
      sampleStatuses: [SampleStatus.ACCEPTED, SampleStatus.ACCEPTED],
    });
    expect(r.reason).toBe('REPORT_APPROVED');
  });

  it.each([
    SampleStatus.ACQUIRED,
    SampleStatus.HALT,
    SampleStatus.ERROR,
    SampleStatus.STORED,
    SampleStatus.SENT_INTERNAL,
    SampleStatus.FORWARD_EXTERNAL,
    SampleStatus.OUTSOURCED,
    SampleStatus.RETURNED,
    SampleStatus.DISCARDED,
  ])('blocks once the lab has taken the tube in (%s)', (status) => {
    expect(
      deleteEligibility({ reportStatuses: [], sampleStatuses: [status] })
        .canDelete,
    ).toBe(false);
  });
});
