import { OrderStatus, PaymentMode } from '@prisma/client';
import { PaymentDetailsService } from './payment-details.service';

/**
 * Make Payment (`POST /payments`) must record WHO took the money. Without it the
 * Collection report credits the receipt to the order's creator, whoever collected it.
 */
describe('PaymentDetailsService.create — collector', () => {
  it('stamps the logged-in person as the collector', async () => {
    // The saved row: every money column is a Decimal the entity mapper reads.
    const row = new Proxy(
      {},
      {
        get: () => ({ toNumber: () => 0 }),
      },
    );
    const create = jest.fn((_args: { data: Record<string, unknown> }) =>
      Promise.resolve(row),
    );
    const order = {
      id: 'o1',
      branchId: 'b1',
      status: OrderStatus.ORDER,
      createdBy: 'collector',
      cancellationCharge: { toNumber: () => 0 },
    };
    const tx = { paymentDetails: { create } };
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(order) },
      withTenant: (_t: string, fn: (t: typeof tx) => Promise<unknown>) =>
        fn(tx),
    };
    const service = Object.create(
      PaymentDetailsService.prototype,
    ) as PaymentDetailsService;
    Object.assign(service, { prisma, eventEmitter: { emitAsync: jest.fn() } });
    // Every guard and follow-up write has its own spec; only the row matters here.
    for (const name of Object.getOwnPropertyNames(
      PaymentDetailsService.prototype,
    ))
      if (name !== 'constructor' && name !== 'create')
        jest
          .spyOn(service as unknown as Record<string, () => unknown>, name)
          .mockImplementation(() => Promise.resolve(undefined));

    await service.create('t1', 'collector', {
      orderId: 'o1',
      paidAmount: 100,
      paymentMode: PaymentMode.CASH,
    });
    expect(create.mock.calls[0]![0].data).toMatchObject({
      paidAmount: 100,
      collectedBy: 'collector',
    });
  });
});
