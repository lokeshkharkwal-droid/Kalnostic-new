import {
  InvoicePaymentFor,
  InvoicePaymentStatus,
  OrderStatus,
} from '@prisma/client';
import { InvoiceAllocationService } from './invoice-allocation.service';
import { recomputePaymentStatusInTx } from '../payment-details/utils/recompute-payment-status.util';

// The status recompute has its own tests; here we only check WHICH orders it is asked to refresh.
jest.mock('../payment-details/utils/recompute-payment-status.util', () => ({
  recomputePaymentStatusInTx: jest.fn().mockResolvedValue(undefined),
}));
const recompute = recomputePaymentStatusInTx as jest.Mock;
beforeEach(() => recompute.mockClear());

/**
 * The service that turns an invoice's receipts into payment rows on its orders. These tests run it on an in-memory fake of the
 * transaction client: they check WHAT it writes (rows, amounts, markers, reverts) and what it must not write (dry run, nothing
 * changed, cancelled orders). The arithmetic itself is covered in `invoice-allocation.util.spec.ts`.
 */
type Row = {
  id: string;
  orderId: string;
  invoicePaymentId: string;
  paidAmount: number;
  tdsDeduction: number;
  revertedAt: Date | null;
};

function build(opts: {
  invoice?: Partial<{
    grossAmount: number;
    netAmount: number;
    tdsAmount: number;
    paymentStatus: InvoicePaymentStatus;
  }>;
  receipts: Array<{
    id: string;
    amount: number;
    revertedAt?: Date | null;
    paymentFor?: InvoicePaymentFor;
  }>;
  orders: Array<{
    id: string;
    amount: number;
    createdAt: string;
    status?: OrderStatus;
    net?: number;
    deletedAt?: Date | null;
  }>;
  existing?: Row[];
}) {
  const rows: Row[] = [...(opts.existing ?? [])];
  const created: Array<Record<string, unknown>> = [];
  const updated: Array<{ id: string; data: Record<string, unknown> }> = [];
  const tx = {
    invoice: {
      findFirst: jest.fn().mockResolvedValue({
        invoiceNo: 'INV-0001',
        grossAmount: 900,
        netAmount: 900,
        tdsAmount: 0,
        paymentStatus: InvoicePaymentStatus.PARTIAL,
        ...opts.invoice,
      }),
    },
    invoicePayment: {
      findMany: jest.fn().mockResolvedValue(
        opts.receipts.map((r) => ({
          paymentFor: InvoicePaymentFor.INVOICE,
          paymentMode: 'BANK_TRANSFER',
          reference: 'REF',
          paymentDate: new Date('2026-12-01'),
          revertedAt: null,
          ...r,
        })),
      ),
    },
    invoiceSourceOrder: {
      findMany: jest.fn().mockResolvedValue(
        opts.orders.map((o) => ({
          orderId: o.id,
          invoicedAmount: o.amount,
          order: {
            id: o.id,
            status: o.status ?? OrderStatus.ORDER,
            branchId: 'br1',
            createdAt: new Date(o.createdAt),
            cancellationCharge: 0,
            deletedAt: o.deletedAt ?? null,
          },
        })),
      ),
    },
    paymentDetails: {
      // exact due per order: the order's net snapshot minus ordinary payments (none here)
      groupBy: jest.fn().mockImplementation(() =>
        Promise.resolve(
          opts.orders.map((o) => ({
            orderId: o.id,
            _sum: {
              netAmount: o.net ?? o.amount,
              paidAmount: 0,
              refundAmount: 0,
              refundCharge: 0,
            },
          })),
        ),
      ),
      findMany: jest.fn().mockImplementation(() => Promise.resolve(rows)),
      create: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          created.push(data);
          return Promise.resolve(data);
        }),
      update: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            updated.push({ id: where.id, data });
            return Promise.resolve({});
          },
        ),
    },
  };
  const service = new InvoiceAllocationService();
  const run = (dryRun = false) =>
    service.reallocate(tx as never, 't1', 'inv1', 'actor1', { dryRun });
  return { run, tx, created, updated };
}

const ordersABC = [
  { id: 'C', amount: 300, createdAt: '2026-12-03T10:00:00Z' },
  { id: 'A', amount: 300, createdAt: '2026-12-01T10:00:00Z' },
  { id: 'B', amount: 300, createdAt: '2026-12-02T10:00:00Z' },
];

describe('InvoiceAllocationService.reallocate', () => {
  it('writes one marked payment row per order the money reaches, oldest order first', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 450 }],
      orders: ordersABC,
    });
    const result = await m.run();
    // Orders come in newest-first here on purpose: the service must sort them by creation time itself.
    expect(m.created.map((c) => [c.orderId, c.paidAmount])).toEqual([
      ['A', 300],
      ['B', 150],
    ]);
    expect(m.created.every((c) => c.invoicePaymentId === 'R1')).toBe(true);
    expect(result.created).toBe(2);
    expect(result.orderIds.sort()).toEqual(['A', 'B']);
  });

  it('the rows carry money only: no net or total snapshot, no refund, marked as a BILL payment with the receipt details', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 300 }],
      orders: ordersABC,
    });
    await m.run();
    const row = m.created[0]!;
    expect(row).toMatchObject({
      tenantId: 't1',
      branchId: 'br1',
      orderId: 'A',
      totalAmount: 0,
      netAmount: 0,
      paymentMode: 'BANK_TRANSFER',
      reference: 'REF',
      collectedBy: 'actor1',
      entryType: 'PAYMENT',
      transactionType: 'BILL',
      invoicePaymentId: 'R1',
    });
    expect(String(row.notes)).toContain('INV-0001');
  });

  it('a dry run writes nothing at all but still reports what it would do', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 450 }],
      orders: ordersABC,
    });
    const result = await m.run(true);
    expect(m.tx.paymentDetails.create).not.toHaveBeenCalled();
    expect(m.tx.paymentDetails.update).not.toHaveBeenCalled();
    expect(recompute).not.toHaveBeenCalled();
    expect(result.created).toBe(2);
  });

  it('is idempotent: rows that already match the plan are not touched', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 450 }],
      orders: ordersABC,
      existing: [
        {
          id: 'p1',
          orderId: 'A',
          invoicePaymentId: 'R1',
          paidAmount: 300,
          tdsDeduction: 0,
          revertedAt: null,
        },
        {
          id: 'p2',
          orderId: 'B',
          invoicePaymentId: 'R1',
          paidAmount: 150,
          tdsDeduction: 0,
          revertedAt: null,
        },
      ],
    });
    const result = await m.run();
    expect(result).toMatchObject({
      created: 0,
      updated: 0,
      reverted: 0,
      orderIds: [],
    });
    expect(m.created).toEqual([]);
    expect(m.updated).toEqual([]);
  });

  it('a row whose share changed is updated in place, not duplicated', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 450 }],
      orders: ordersABC,
      existing: [
        {
          id: 'p1',
          orderId: 'A',
          invoicePaymentId: 'R1',
          paidAmount: 300,
          tdsDeduction: 0,
          revertedAt: null,
        },
        {
          id: 'p2',
          orderId: 'B',
          invoicePaymentId: 'R1',
          paidAmount: 100,
          tdsDeduction: 0,
          revertedAt: null,
        },
      ],
    });
    const result = await m.run();
    expect(result.updated).toBe(1);
    expect(m.updated).toEqual([
      { id: 'p2', data: { paidAmount: 150, tdsDeduction: 0 } },
    ]);
    expect(m.created).toEqual([]);
  });

  it('a reverted receipt: its rows are zeroed and marked reverted with the original amount kept, once', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 450, revertedAt: new Date('2026-12-05') }],
      orders: ordersABC,
      existing: [
        {
          id: 'p1',
          orderId: 'A',
          invoicePaymentId: 'R1',
          paidAmount: 300,
          tdsDeduction: 0,
          revertedAt: null,
        },
        {
          id: 'p2',
          orderId: 'B',
          invoicePaymentId: 'R1',
          paidAmount: 150,
          tdsDeduction: 0,
          revertedAt: null,
        },
      ],
    });
    const result = await m.run();
    expect(result.reverted).toBe(2);
    expect(m.updated.map((u) => u.id)).toEqual(['p1', 'p2']);
    expect(m.updated[0]!.data).toMatchObject({
      paidAmount: 0,
      tdsDeduction: 0,
      revertedBy: 'actor1',
      revertReason: 'Invoice receipt reverted',
      revertedAmount: 300,
    });
    expect(m.created).toEqual([]);
    // Running again on already-reverted rows changes nothing.
    const again = build({
      receipts: [{ id: 'R1', amount: 450, revertedAt: new Date('2026-12-05') }],
      orders: ordersABC,
      existing: [
        {
          id: 'p1',
          orderId: 'A',
          invoicePaymentId: 'R1',
          paidAmount: 0,
          tdsDeduction: 0,
          revertedAt: new Date(),
        },
      ],
    });
    expect((await again.run()).reverted).toBe(0);
  });

  it('a revert moves the surviving receipt up the line (R1 reverted, R2 re-shared from the oldest order)', async () => {
    const m = build({
      receipts: [
        { id: 'R1', amount: 400, revertedAt: new Date('2026-12-05') },
        { id: 'R2', amount: 500 },
      ],
      orders: ordersABC,
      existing: [
        {
          id: 'p1',
          orderId: 'A',
          invoicePaymentId: 'R1',
          paidAmount: 300,
          tdsDeduction: 0,
          revertedAt: null,
        },
        {
          id: 'p2',
          orderId: 'B',
          invoicePaymentId: 'R1',
          paidAmount: 100,
          tdsDeduction: 0,
          revertedAt: null,
        },
        {
          id: 'p3',
          orderId: 'B',
          invoicePaymentId: 'R2',
          paidAmount: 200,
          tdsDeduction: 0,
          revertedAt: null,
        },
        {
          id: 'p4',
          orderId: 'C',
          invoicePaymentId: 'R2',
          paidAmount: 300,
          tdsDeduction: 0,
          revertedAt: null,
        },
      ],
    });
    await m.run();
    // R1's rows are reverted; R2 (500) now lands on A 300 + B 200 (C gets nothing).
    expect(m.updated.find((u) => u.id === 'p1')!.data).toMatchObject({
      revertedAmount: 300,
    });
    expect(m.updated.find((u) => u.id === 'p4')!.data).toEqual({
      paidAmount: 0,
      tdsDeduction: 0,
    });
    expect(
      m.created.map((c) => [c.orderId, c.paidAmount, c.invoicePaymentId]),
    ).toEqual([['A', 300, 'R2']]);
  });

  it('a cancelled order, a deleted order and a zero slot are never given money; it flows to the next order and is reported when nothing can take it', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 900 }],
      orders: [
        {
          id: 'A',
          amount: 300,
          createdAt: '2026-12-01T10:00:00Z',
          status: OrderStatus.CANCELLED,
        },
        { id: 'B', amount: 300, createdAt: '2026-12-02T10:00:00Z' },
        {
          id: 'C',
          amount: 300,
          createdAt: '2026-12-03T10:00:00Z',
          deletedAt: new Date(),
        },
      ],
    });
    const result = await m.run();
    expect(m.created.map((c) => c.orderId)).toEqual(['B']);
    expect(m.created[0]!.paidAmount).toBe(300);
    // The ₹600 received for the cancelled order A and the deleted order C has no order to settle: it is reported, per order.
    expect(result.unallocated).toBe(600);
    expect(result.unplaced).toEqual([
      { kind: 'CANCELLED_OR_DELETED_ORDER', orderId: 'A', amount: 300 },
      { kind: 'CANCELLED_OR_DELETED_ORDER', orderId: 'C', amount: 300 },
    ]);
  });

  it('an order already paid some other way takes nothing, and the invoice money covering its slot is reported against that order', async () => {
    const m = build({
      invoice: { grossAmount: 600, netAmount: 600 },
      receipts: [{ id: 'R1', amount: 600 }],
      orders: [
        { id: 'A', amount: 300, createdAt: '2026-12-01T10:00:00Z' },
        // owes nothing any more: the patient paid it directly after it was invoiced
        { id: 'B', amount: 300, createdAt: '2026-12-02T10:00:00Z', net: 0 },
      ],
    });
    const result = await m.run();
    expect(m.created.map((c) => c.orderId)).toEqual(['A']);
    expect(result.unallocated).toBe(300);
    expect(result.unplaced).toEqual([
      { kind: 'ORDER_ALREADY_SETTLED', orderId: 'B', amount: 300 },
    ]);
  });

  it('a normal fully paid invoice reports nothing unplaced, and a dry run reports the same as a real run', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 900 }],
      orders: [
        { id: 'A', amount: 300, createdAt: '2026-12-01T10:00:00Z' },
        { id: 'B', amount: 300, createdAt: '2026-12-02T10:00:00Z' },
        { id: 'C', amount: 300, createdAt: '2026-12-03T10:00:00Z' },
      ],
    });
    const dry = await m.run(true);
    expect(dry.unallocated).toBe(0);
    expect(dry.unplaced).toEqual([]);
    const real = await m.run();
    expect({ u: real.unallocated, n: real.unplaced }).toEqual({
      u: dry.unallocated,
      n: dry.unplaced,
    });
  });

  it('only INVOICE receipts count: a TDS receipt never settles an order', async () => {
    const m = build({
      receipts: [{ id: 'T1', amount: 100, paymentFor: InvoicePaymentFor.TDS }],
      orders: ordersABC,
    });
    const result = await m.run();
    expect(m.created).toEqual([]);
    expect(result.created).toBe(0);
  });

  it('with TDS the rows record the TDS share separately, so it settles the order but is not cash', async () => {
    const m = build({
      invoice: { grossAmount: 600, netAmount: 540, tdsAmount: 60 },
      receipts: [{ id: 'R1', amount: 540 }],
      orders: [
        { id: 'A', amount: 300, createdAt: '2026-12-01T10:00:00Z' },
        { id: 'B', amount: 300, createdAt: '2026-12-02T10:00:00Z' },
      ],
    });
    await m.run();
    expect(
      m.created.map((c) => [c.orderId, c.paidAmount, c.tdsDeduction]),
    ).toEqual([
      ['A', 300, 30],
      ['B', 300, 30],
    ]);
  });

  it('a missing invoice changes nothing', async () => {
    const m = build({ receipts: [], orders: [] });
    m.tx.invoice.findFirst.mockResolvedValue(null);
    expect(await m.run()).toMatchObject({
      created: 0,
      updated: 0,
      reverted: 0,
      orderIds: [],
    });
  });

  it('every write refreshes the status of exactly the orders it touched', async () => {
    const m = build({
      receipts: [{ id: 'R1', amount: 450 }],
      orders: ordersABC,
    });
    await m.run();
    // The status of exactly the touched orders is refreshed (A and B, not C), each with the tenant.
    expect(
      (recompute.mock.calls as unknown[][]).map((c) => [c[1], c[2]]).sort(),
    ).toEqual([
      ['t1', 'A'],
      ['t1', 'B'],
    ]);
  });
});
