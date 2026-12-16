import {
  formatInvoiceReport,
  type InvoiceBackfillReport,
} from './invoice-allocation-backfill';

/** The text a person reads in a dry run before deciding to apply: what changes per order, and every unplaced-money warning. */
const report = (
  over: Partial<InvoiceBackfillReport> = {},
): InvoiceBackfillReport => ({
  invoice: { id: 'i1', invoiceNo: 'INV-0042' },
  result: {
    created: 2,
    updated: 0,
    reverted: 0,
    orderIds: ['o1', 'o2'],
    unallocated: 0,
    unplaced: [],
  },
  orders: [
    {
      orderId: 'o1',
      orderCode: 'ORD-00001',
      allocated: 300,
      paymentBefore: 'NOT_PAID',
      paymentAfter: 'PAID',
      billBefore: 'NOT_PAID',
      billAfter: 'PAID',
    },
    {
      orderId: 'o2',
      orderCode: 'ORD-00002',
      allocated: 150,
      paymentBefore: 'NOT_PAID',
      paymentAfter: 'PARTIALLY_PAID',
      billBefore: 'NOT_PAID',
      billAfter: 'PARTIALLY_PAID',
    },
  ],
  codes: { o1: 'ORD-00001', o2: 'ORD-00002', o3: 'ORD-00003' },
  ...over,
});

describe('formatInvoiceReport', () => {
  it('a dry run lists every changed order: code, rupees, and status before -> after', () => {
    const lines = formatInvoiceReport(report(), false);
    expect(lines[0]).toBe(
      'INV-0042: 2 row(s) to create, 0 to update, 0 to revert; 2 order(s) change',
    );
    expect(lines[1]).toBe(
      '    ORD-00001: +Rs 300.00 | payment Not Paid -> Paid | bill Not Paid -> Paid',
    );
    expect(lines[2]).toBe(
      '    ORD-00002: +Rs 150.00 | payment Not Paid -> Partially Paid | bill Not Paid -> Partially Paid',
    );
    expect(lines).toHaveLength(3);
  });

  it('an applied run uses the past tense', () => {
    expect(formatInvoiceReport(report(), true)[0]).toBe(
      'INV-0042: 2 row(s) created, 0 updated, 0 reverted; 2 order(s) change',
    );
  });

  it('a share taken back off an order (a reverted receipt) shows as a minus', () => {
    const lines = formatInvoiceReport(
      report({
        orders: [
          {
            orderId: 'o1',
            orderCode: 'ORD-00001',
            allocated: -300,
            paymentBefore: 'PAID',
            paymentAfter: 'NOT_PAID',
            billBefore: 'PAID',
            billAfter: 'NOT_PAID',
          },
        ],
      }),
      false,
    );
    expect(lines[1]).toContain('-Rs 300.00');
  });

  it('every unplaced-money case is a WARNING that names the order', () => {
    const lines = formatInvoiceReport(
      report({
        result: {
          created: 1,
          updated: 0,
          reverted: 0,
          orderIds: ['o1'],
          unallocated: 600,
          unplaced: [
            { kind: 'CANCELLED_OR_DELETED_ORDER', orderId: 'o3', amount: 300 },
            { kind: 'ORDER_ALREADY_SETTLED', orderId: 'o2', amount: 300 },
          ],
        },
      }),
      false,
    );
    const warnings = lines.filter((l) => l.includes('WARNING'));
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain('ORD-00003');
    expect(warnings[0]).toContain('Rs 300.00');
    expect(warnings[0]).toContain('cancelled or deleted');
    expect(warnings[1]).toContain('ORD-00002');
    expect(warnings[1]).toContain('paid some other way');
    expect(warnings[2]).toContain('INV-0042');
    expect(warnings[2]).toContain('Rs 600.00');
    expect(warnings[2]).toContain('human look');
  });

  it('an invoice with nothing to change and nothing to warn about prints nothing; one with only a warning still prints', () => {
    const quiet = report({
      result: {
        created: 0,
        updated: 0,
        reverted: 0,
        orderIds: [],
        unallocated: 0,
        unplaced: [],
      },
      orders: [],
    });
    expect(formatInvoiceReport(quiet, false)).toEqual([]);
    const warned = formatInvoiceReport(
      {
        ...quiet,
        result: { ...quiet.result, unallocated: 100 },
      },
      false,
    );
    expect(warned[0]).toBe('INV-0042: no change, but:');
    expect(warned[1]).toContain('WARNING');
  });
});
