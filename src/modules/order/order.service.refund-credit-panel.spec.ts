import { OrderStatus } from '@prisma/client';
import { OrderService } from './order.service';

// The bill-status rollup reads many tables; it has its own specs.
jest.mock('./utils/bill-status', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    './utils/bill-status',
  );
  return {
    ...actual,
    recomputeBillStatusInTx: jest.fn().mockResolvedValue(undefined),
  };
});

/** `expect.stringMatching` typed as `unknown`, so it can sit inside `toMatchObject`. */
const expectCode = (re: RegExp): unknown => expect.stringMatching(re);

/** `expect.objectContaining` typed as `unknown`, so it nests inside other matchers. */
const objMatching = (o: Record<string, unknown>): unknown =>
  expect.objectContaining(o);

/**
 * "Refund Without Cancellation" on an order of a Credit (postpaid) panel. The panel owes the
 * order amount, so the patient's payment is refundable (after "Sync price" moved a paid order
 * onto the panel). A Cash / no-panel order still refunds only an OVERPAYMENT.
 */
describe('OrderService.refund - Credit panel order', () => {
  const service = new OrderService(
    ...(Array(13).fill(undefined) as ConstructorParameters<
      typeof OrderService
    >),
  );
  const paymentCreate = jest.fn();
  const orderUpdate = jest.fn();
  const aggregate = jest.fn();
  const panelFindFirst = jest.fn();

  const setup = (opts: {
    clientType?: string | null;
    status?: OrderStatus;
    net: number;
    paid: number;
    refunded?: number;
    allowPartial?: boolean;
  }) => {
    [paymentCreate, orderUpdate, aggregate, panelFindFirst].forEach((m) =>
      m.mockReset(),
    );
    aggregate.mockResolvedValue({
      _sum: {
        netAmount: opts.net,
        paidAmount: opts.paid,
        refundAmount: opts.refunded ?? 0,
        refundCharge: 0,
      },
    });
    panelFindFirst.mockResolvedValue(
      opts.clientType ? { clientType: opts.clientType } : null,
    );
    const tx = {
      paymentDetails: { aggregate, create: paymentCreate },
      // `findFirst` feeds the combined-order parent-aggregate sync that now runs
      // after a refund; a standalone order has no parent, so it is a no-op.
      order: {
        update: orderUpdate,
        findFirst: jest.fn().mockResolvedValue({ parentOrderId: null }),
      },
    };
    Object.assign(service as unknown as Record<string, unknown>, {
      findById: jest.fn().mockResolvedValue({
        id: 'o1',
        status: opts.status ?? OrderStatus.ORDER,
        branchId: 'b1',
        referralPanelId: opts.clientType ? 'p1' : null,
        cancellationCharge: 0,
      }),
      assertNotInvoiced: jest.fn().mockResolvedValue(undefined),
      registrationSettingsService: {
        getForBranch: jest.fn().mockResolvedValue({
          CancellationAndRefund_AllowRefund: true,
          CancellationAndRefund_RefundChargesApplicable: false,
          CancellationAndRefund_AllowPartialRefund: opts.allowPartial ?? true,
        }),
      },
      eventEmitter: { emitAsync: jest.fn().mockResolvedValue(undefined) },
      prisma: {
        referralPanel: { findFirst: panelFindFirst },
        withTenant: jest.fn((_t: string, fn: (t: unknown) => unknown) =>
          fn(tx),
        ),
      },
    });
  };
  const refund = (amount: number) =>
    service.refund('o1', 't1', 'u1', { amount, paymentMode: 'CASH' } as never);

  it('refunds what the patient paid: a ₹3850 order, ₹1000 paid, refund ₹1000', async () => {
    setup({ clientType: 'POSTPAID', net: 3850, paid: 1000 });
    await refund(1000);
    expect(paymentCreate).toHaveBeenCalledWith(
      objMatching({
        data: objMatching({
          entryType: 'REFUND',
          refundAmount: 1000,
        }),
      }),
    );
    // Nothing paid any more: the panel's receivable is the full order amount again.
    expect(orderUpdate).toHaveBeenCalledWith(
      objMatching({
        data: objMatching({ paymentStatus: 'NOT_PAID' }),
      }),
    );
  });

  it('cannot refund more than the patient paid', async () => {
    setup({ clientType: 'POSTPAID', net: 3850, paid: 1000 });
    await expect(refund(1500)).rejects.toMatchObject({
      errorCode: expectCode(/REFUND/),
    });
    expect(paymentCreate).not.toHaveBeenCalled();
  });

  it('takes refunds already made off the cap (paid 1000, refunded 400: at most 600 more)', async () => {
    setup({ clientType: 'POSTPAID', net: 3850, paid: 1000, refunded: 400 });
    await expect(refund(700)).rejects.toBeDefined();
    expect(paymentCreate).not.toHaveBeenCalled();
    await refund(600);
    expect(paymentCreate).toHaveBeenCalledTimes(1);
  });

  it('once everything paid is refunded there is nothing left to refund', async () => {
    setup({ clientType: 'POSTPAID', net: 3850, paid: 1000, refunded: 1000 });
    await expect(refund(1)).rejects.toMatchObject({
      errorCode: 'NOTHING_TO_REFUND',
    });
  });

  it('a Cash panel behaves like a normal order: no overpayment, nothing to refund', async () => {
    setup({ clientType: 'CASH', net: 3850, paid: 1000 });
    await expect(refund(500)).rejects.toMatchObject({
      errorCode: 'NOTHING_TO_REFUND',
    });
  });

  it('a Prepaid panel behaves like a normal order too (only Credit changes the rule)', async () => {
    setup({ clientType: 'PREPAID', net: 3850, paid: 1000 });
    await expect(refund(500)).rejects.toMatchObject({
      errorCode: 'NOTHING_TO_REFUND',
    });
  });

  it('a walk-in order still refunds only the overpayment (net 1800, paid 3000 -> 1200)', async () => {
    setup({ clientType: null, net: 1800, paid: 3000 });
    await expect(refund(1300)).rejects.toBeDefined();
    await refund(1200);
    expect(paymentCreate).toHaveBeenCalledTimes(1);
  });

  it('a Credit panel order with partial refunds switched off must refund the whole payment in one go', async () => {
    setup({
      clientType: 'POSTPAID',
      net: 3850,
      paid: 1000,
      allowPartial: false,
    });
    await expect(refund(400)).rejects.toMatchObject({
      errorCode: expectCode(/PARTIAL/),
    });
    await refund(1000);
    expect(paymentCreate).toHaveBeenCalledTimes(1);
  });
});
