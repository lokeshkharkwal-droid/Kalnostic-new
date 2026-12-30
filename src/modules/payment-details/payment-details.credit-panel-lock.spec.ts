/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { OrderStatus } from '@prisma/client';
import { PaymentDetailsService } from './payment-details.service';

/**
 * An order billed to a Credit (postpaid) panel is paid through the panel's invoice. Taking a NEW ordinary payment on it
 * (Make Payment) is refused with PAYMENT_BLOCKED_CREDIT_PANEL_ORDER (409), and nothing is written. A walk-in order, a Cash
 * or Prepaid panel's order, and a payment of 0 are never refused. Money already on the order is not touched, and the invoice
 * lock keeps its own code and comes first.
 */
function build(opts: {
  clientType?: string | null;
  invoiced?: boolean;
  status?: OrderStatus;
}) {
  const orderFindFirst = jest.fn().mockResolvedValue({
    id: 'o1',
    branchId: 'b1',
    status: opts.status ?? OrderStatus.ORDER,
    createdBy: null,
    cancellationCharge: { toNumber: () => 0 },
    referralPanel: opts.clientType ? { clientType: opts.clientType } : null,
  });
  const withTenant = jest.fn().mockRejectedValue(new Error('REACHED_WRITE'));
  const prisma = {
    order: { findFirst: orderFindFirst },
    invoiceSourceOrder: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.invoiced ? { id: 'link' } : null),
    },
    withTenant,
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
  (service as unknown as Record<string, unknown>).assertCanCollect = jest
    .fn()
    .mockResolvedValue(undefined);
  return { service, withTenant, orderFindFirst };
}
const dto = (paidAmount: number) =>
  ({ orderId: 'o1', paidAmount, paymentMode: 'CASH' }) as never;

describe('Make Payment on a Credit-panel order', () => {
  it('is refused with PAYMENT_BLOCKED_CREDIT_PANEL_ORDER and nothing is written', async () => {
    const m = build({ clientType: 'POSTPAID' });
    await expect(m.service.create('t1', 'u1', dto(500))).rejects.toMatchObject({
      errorCode: 'PAYMENT_BLOCKED_CREDIT_PANEL_ORDER',
    });
    expect(m.withTenant).not.toHaveBeenCalled();
  });

  it('answers 409 with a message that points to the invoice', async () => {
    const m = build({ clientType: 'POSTPAID' });
    const err = await m.service.create('t1', 'u1', dto(500)).catch((e) => e);
    const http = err as {
      getStatus: () => number;
      getResponse: () => { error: { code: string; message: string } };
    };
    expect(http.getStatus()).toBe(409);
    const body = http.getResponse().error;
    expect(body.code).toBe('PAYMENT_BLOCKED_CREDIT_PANEL_ORDER');
    expect(body.message).toMatch(/invoice/i);
    expect(body.message).toMatch(/Credit panel/);
  });

  it.each(['CASH', 'PREPAID'])(
    'is NOT refused for a %s panel',
    async (clientType) => {
      const m = build({ clientType });
      await expect(m.service.create('t1', 'u1', dto(500))).rejects.toThrow(
        'REACHED_WRITE',
      );
    },
  );

  it('is NOT refused for a walk-in order (no panel)', async () => {
    const m = build({ clientType: null });
    await expect(m.service.create('t1', 'u1', dto(500))).rejects.toThrow(
      'REACHED_WRITE',
    );
  });

  it('is NOT refused for a payment of 0 (it adds no money)', async () => {
    const m = build({ clientType: 'POSTPAID' });
    await expect(m.service.create('t1', 'u1', dto(0))).rejects.toThrow(
      'REACHED_WRITE',
    );
  });

  it('is NOT refused when no amount is given (it adds no money)', async () => {
    const m = build({ clientType: 'POSTPAID' });
    await expect(
      m.service.create('t1', 'u1', {
        orderId: 'o1',
        paymentMode: 'CASH',
      } as never),
    ).rejects.toThrow('REACHED_WRITE');
  });

  it('keeps the invoice lock first: an invoiced Credit-panel order says "on an invoice"', async () => {
    const m = build({ clientType: 'POSTPAID', invoiced: true });
    await expect(m.service.create('t1', 'u1', dto(500))).rejects.toMatchObject({
      errorCode: 'PAYMENT_BLOCKED_ORDER_INVOICED',
    });
  });

  it('looks the panel type up in this tenant only', async () => {
    const m = build({ clientType: 'POSTPAID' });
    await m.service.create('t1', 'u1', dto(500)).catch(() => undefined);
    const calls = m.orderFindFirst.mock.calls.map(
      (c) => (c[0] as { where: Record<string, unknown> }).where,
    );
    expect(
      calls.every((w) => w.tenantId === 't1' && w.deletedAt === null),
    ).toBe(true);
  });

  it('a cancelled order is still refused as cancelled (its own code comes first)', async () => {
    const m = build({ clientType: 'POSTPAID', status: OrderStatus.CANCELLED });
    await expect(m.service.create('t1', 'u1', dto(500))).rejects.toMatchObject({
      errorCode: 'PAYMENT_ORDER_CANCELLED',
    });
  });
});

/**
 * Editing a payment can add money too: raising its amount on a Credit-panel order is refused like a new payment. Keeping or
 * lowering the amount, and editing only the mode, date, reference or notes, is allowed.
 */
describe('Editing a payment on a Credit-panel order', () => {
  const buildEdit = (clientType: string | null, paid = 300) => {
    const m = build({ clientType });
    jest.spyOn(m.service, 'findById').mockResolvedValue({
      id: 'p1',
      orderId: 'o1',
      paidAmount: paid,
      entryType: 'PAYMENT',
      revertedAt: null,
    } as never);
    (m.service as unknown as Record<string, unknown>).assertCanCollectForOrder =
      jest.fn().mockResolvedValue(undefined);
    return m;
  };
  const edit = (m: ReturnType<typeof buildEdit>, dto: object) =>
    m.service.update('p1', 't1', 'u1', dto);

  it('refuses a higher amount with PAYMENT_BLOCKED_CREDIT_PANEL_ORDER and writes nothing', async () => {
    const m = buildEdit('POSTPAID');
    await expect(edit(m, { paidAmount: 301 })).rejects.toMatchObject({
      errorCode: 'PAYMENT_BLOCKED_CREDIT_PANEL_ORDER',
    });
    expect(m.withTenant).not.toHaveBeenCalled();
  });

  it.each([
    ['the same amount', { paidAmount: 300 }],
    ['a lower amount', { paidAmount: 100 }],
    ['an amount of 0', { paidAmount: 0 }],
    ['only the reference and notes', { reference: 'r', notes: 'n' }],
    ['only the mode', { paymentMode: 'UPI' }],
  ])('allows %s', async (_label, dto) => {
    const m = buildEdit('POSTPAID');
    await expect(edit(m, dto)).rejects.toThrow('REACHED_WRITE');
  });

  it.each(['CASH', 'PREPAID', null])(
    'allows a higher amount on a %s order',
    async (clientType) => {
      const m = buildEdit(clientType);
      await expect(edit(m, { paidAmount: 900 })).rejects.toThrow(
        'REACHED_WRITE',
      );
    },
  );

  it('keeps the invoice lock first', async () => {
    const m = buildEdit('POSTPAID');
    const svc = m.service as unknown as {
      prisma: { invoiceSourceOrder: { findFirst: jest.Mock } };
    };
    svc.prisma.invoiceSourceOrder.findFirst.mockResolvedValue({ id: 'l' });
    await expect(edit(m, { paidAmount: 900 })).rejects.toMatchObject({
      errorCode: 'PAYMENT_BLOCKED_ORDER_INVOICED',
    });
  });
});

/**
 * The checks made before the transaction can be overtaken (an invoice created, or the panel changed to a Credit panel, in
 * between), so they run again INSIDE the transaction, after the order row is locked and through the transaction's own client.
 */
describe('the in-transaction re-check', () => {
  const buildTx = (opts: {
    invoiced?: boolean;
    clientType?: string | null;
  }) => {
    const calls: string[] = [];
    const tx = {
      $queryRaw: jest.fn().mockImplementation(() => {
        calls.push('lock');
        return Promise.resolve([]);
      }),
      invoiceSourceOrder: {
        findFirst: jest.fn().mockImplementation(() => {
          calls.push('invoice-check');
          return Promise.resolve(opts.invoiced ? { id: 'l' } : null);
        }),
      },
      order: {
        findFirst: jest.fn().mockImplementation(() => {
          calls.push('panel-check');
          return Promise.resolve({
            referralPanel: opts.clientType
              ? { clientType: opts.clientType }
              : null,
          });
        }),
      },
      paymentDetails: {
        aggregate: jest.fn().mockImplementation(() => {
          calls.push('write-started');
          return Promise.reject(new Error('REACHED_WRITE'));
        }),
      },
    };
    const m = build({ clientType: null });
    // the early checks pass (as if they ran before the competing change); the transaction is real
    const svc = m.service as unknown as Record<string, unknown>;
    svc.assertOrderNotInvoiced = jest.fn().mockResolvedValue(undefined);
    svc.assertOrderNotCreditPanel = jest.fn().mockResolvedValue(undefined);
    (svc.prisma as { withTenant: jest.Mock }).withTenant = jest
      .fn()
      .mockImplementation((_t: string, fn: (t: unknown) => unknown) => fn(tx));
    return { service: m.service, calls };
  };

  it('stops an invoice that appeared after the early check, before anything is written', async () => {
    const m = buildTx({ invoiced: true });
    await expect(m.service.create('t1', 'u1', dto(100))).rejects.toMatchObject({
      errorCode: 'PAYMENT_BLOCKED_ORDER_INVOICED',
    });
    expect(m.calls).toEqual(['lock', 'invoice-check']);
  });

  it('stops a Credit panel that appeared after the early check, before anything is written', async () => {
    const m = buildTx({ clientType: 'POSTPAID' });
    await expect(m.service.create('t1', 'u1', dto(100))).rejects.toMatchObject({
      errorCode: 'PAYMENT_BLOCKED_CREDIT_PANEL_ORDER',
    });
    expect(m.calls).toEqual(['lock', 'invoice-check', 'panel-check']);
  });

  it('locks the order row FIRST, then checks, then goes on to the write', async () => {
    const m = buildTx({});
    await expect(m.service.create('t1', 'u1', dto(100))).rejects.toThrow(
      'REACHED_WRITE',
    );
    expect(m.calls.slice(0, 3)).toEqual([
      'lock',
      'invoice-check',
      'panel-check',
    ]);
    expect(m.calls).toContain('write-started');
  });

  it('a payment of 0 only needs the invoice check (no money is added)', async () => {
    const m = buildTx({ clientType: 'POSTPAID' });
    await expect(m.service.create('t1', 'u1', dto(0))).rejects.toThrow(
      'REACHED_WRITE',
    );
    expect(m.calls).not.toContain('panel-check');
  });
});
