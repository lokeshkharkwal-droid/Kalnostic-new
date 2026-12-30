import { OrderStatus, Prisma } from '@prisma/client';
import { PaymentDetailsService } from './payment-details.service';
import {
  PaymentBlockedOrderInvoicedException,
  PaymentRevertBlockedOrderInvoicedException,
} from './exceptions/payment-details.exceptions';

/**
 * Once an order is on an invoice, all of its money goes through the invoice. Taking, editing, deleting, reverting or collecting
 * online a payment directly on the order is refused (409), and nothing is written. When the order is not on an invoice, or its
 * invoice was cancelled (the link is soft-deleted), the same actions work as before.
 */
function build(opts: { invoiced: boolean }) {
  const invoiceSourceOrder = {
    findFirst: jest
      .fn()
      .mockResolvedValue(opts.invoiced ? { id: 'link1' } : null),
  };
  const withTenant = jest
    .fn()
    .mockImplementation((_t: string, fn: (tx: unknown) => unknown) => fn(tx));
  // A stored row for the response mapper: every money field is a Decimal, the ids are the ones used here.
  const stored: Record<string, unknown> = { id: 'p1', orderId: 'o1' };
  const row = new Proxy(stored, {
    get: (target, key: string) =>
      key in target ? target[key] : new Prisma.Decimal(0),
  });
  // the in-transaction re-check locks the order row and looks the invoice link up through the same `tx`
  const tx = {
    paymentDetails: { update: jest.fn().mockResolvedValue(row) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    invoiceSourceOrder,
    order: { findFirst: jest.fn().mockResolvedValue({ referralPanel: null }) },
  };
  const prisma = {
    invoiceSourceOrder,
    withTenant,
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1',
        branchId: 'b1',
        status: OrderStatus.ORDER,
        createdBy: null,
        cancellationCharge: 0,
      }),
    },
  };
  const service = new PaymentDetailsService(
    prisma as never,
    {} as never,
    {} as never,
    {
      debitForPaymentInTx: jest.fn(),
      refundToWalletInTx: jest.fn(),
    } as never,
    { emit: jest.fn() } as never,
  );
  const s = service as unknown as Record<
    string,
    jest.Mock | ((...a: unknown[]) => unknown)
  >;
  jest.spyOn(service, 'findById').mockResolvedValue({
    id: 'p1',
    orderId: 'o1',
    revertedAt: null,
    entryType: 'PAYMENT',
    paidAmount: 100,
    refundAmount: 0,
  } as never);
  s.assertCanCollectForOrder = jest.fn().mockResolvedValue(undefined);
  s.assertCanCollect = jest.fn().mockResolvedValue(undefined);
  s.recomputePaymentStatus = jest.fn().mockResolvedValue(undefined);
  return { service, prisma, tx, invoiceSourceOrder, withTenant };
}

describe('payments on an order that is on an invoice are refused', () => {
  it('creating a payment: PAYMENT_BLOCKED_ORDER_INVOICED, no row written', async () => {
    const m = build({ invoiced: true });
    await expect(
      m.service.create('t1', 'u1', {
        orderId: 'o1',
        paidAmount: 100,
        paymentMode: 'CASH',
      } as never),
    ).rejects.toMatchObject({ errorCode: 'PAYMENT_BLOCKED_ORDER_INVOICED' });
    expect(m.withTenant).not.toHaveBeenCalled();
  });

  it('editing a payment is refused, nothing written', async () => {
    const m = build({ invoiced: true });
    await expect(
      m.service.update('p1', 't1', 'u1', { paidAmount: 50 }),
    ).rejects.toBeInstanceOf(PaymentBlockedOrderInvoicedException);
    expect(m.withTenant).not.toHaveBeenCalled();
  });

  it('deleting a payment is refused, nothing written (it would corrupt the order to Paid with net 0)', async () => {
    const m = build({ invoiced: true });
    await expect(m.service.remove('p1', 't1', 'u1')).rejects.toBeInstanceOf(
      PaymentBlockedOrderInvoicedException,
    );
    expect(m.withTenant).not.toHaveBeenCalled();
  });

  it('reverting a payment is refused with its own code (revert the invoice receipt instead)', async () => {
    const m = build({ invoiced: true });
    await expect(m.service.revert('p1', 't1', 'u1')).rejects.toBeInstanceOf(
      PaymentRevertBlockedOrderInvoicedException,
    );
    expect(m.withTenant).not.toHaveBeenCalled();
  });

  it('an order on an invoice is detected by an ACTIVE link to a NON-deleted invoice, in this tenant only', async () => {
    const m = build({ invoiced: true });
    await m.service.remove('p1', 't1', 'u1').catch(() => undefined);
    expect(m.invoiceSourceOrder.findFirst).toHaveBeenCalledWith({
      where: {
        tenantId: 't1',
        orderId: 'o1',
        deletedAt: null,
        invoice: { deletedAt: null },
      },
      select: { id: true },
    });
  });
});

describe('an order that is NOT on an invoice (or whose invoice was cancelled) keeps working as before', () => {
  it('delete and update go through to the ledger', async () => {
    const m = build({ invoiced: false });
    await expect(m.service.remove('p1', 't1', 'u1')).resolves.toBeDefined();
    expect(m.tx.paymentDetails.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { deletedAt: expect.any(Date) as unknown },
    });
    const u = build({ invoiced: false });
    await expect(
      u.service.update('p1', 't1', 'u1', { reference: 'x' }),
    ).resolves.toBeDefined();
  });

  it('revert goes through the same way', async () => {
    const m = build({ invoiced: false });
    await expect(
      m.service.revert('p1', 't1', 'u1', 'wrong amount'),
    ).resolves.toBeDefined();
    expect(m.tx.paymentDetails.update).toHaveBeenCalled();
  });
});
