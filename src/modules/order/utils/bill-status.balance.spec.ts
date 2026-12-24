import { OrderStatus } from '@prisma/client';
import { recomputeBillStatusInTx } from './bill-status';

/**
 * The stored `balance_amount` column (patient portal tile, Billings sort) is what the order still owes: net minus what is still
 * PAID after refunds. Money already refunded counts as owed again, like the stored status and the Billings list row read it.
 * A cancelled order keeps its old figure.
 */
const row = (over: Record<string, unknown>) => ({
  totalAmount: 0,
  orderDiscount: 0,
  netAmount: 0,
  orderDiscountMode: null,
  orderDiscountValue: null,
  paidAmount: 0,
  refundAmount: 0,
  refundCharge: 0,
  ...over,
});

const run = async (
  payments: unknown[],
  status: OrderStatus = OrderStatus.ORDER,
  cancellationCharge = 0,
) => {
  const update = jest.fn().mockResolvedValue({});
  const tx = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        status,
        cancellationCharge,
        payments,
        items: [],
      }),
      update,
    },
  };
  await recomputeBillStatusInTx(tx as never, 't1', 'o1');
  return (update.mock.calls[0] as [{ data: Record<string, number> }])[0].data;
};
const main = (paid: number) =>
  row({ totalAmount: 1000, netAmount: 1000, paidAmount: paid });

describe('stored balance_amount', () => {
  it('is net - paid when nothing was refunded', async () => {
    const d = await run([main(400)]);
    expect(d).toMatchObject({ paidAmount: 400, balanceAmount: 600 });
  });

  it('a payment that was fully refunded is owed again (paid 500, refunded 500: owes 1,000)', async () => {
    const d = await run([main(500), row({ refundAmount: 500 })]);
    expect(d).toMatchObject({
      paidAmount: 500, // the gross paid column is unchanged
      refundedAmount: 500,
      balanceAmount: 1000,
    });
  });

  it('a partial refund and a refund charge are added back', async () => {
    const d = await run([
      main(500),
      row({ refundAmount: 100, refundCharge: 50 }),
    ]);
    expect(d.balanceAmount).toBe(650);
  });

  it('an overpayment that was returned owes nothing', async () => {
    const d = await run([main(1200), row({ refundAmount: 200 })]);
    expect(d.balanceAmount).toBe(0);
  });

  it('is never negative', async () => {
    const d = await run([main(1500)]);
    expect(d.balanceAmount).toBe(0);
  });

  it('a refund larger than the payment cannot push the balance above the net', async () => {
    const d = await run([main(100), row({ refundAmount: 500 })]);
    expect(d.balanceAmount).toBe(1000);
  });

  it('a CANCELLED order keeps its old figure (net - gross paid)', async () => {
    const d = await run(
      [main(1000), row({ refundAmount: 1000 })],
      OrderStatus.CANCELLED,
    );
    expect(d.balanceAmount).toBe(0);
  });

  it('rounds to whole rupees (the column is a sort/portal figure)', async () => {
    const d = await run([main(500.4), row({ refundAmount: 100.2 })]);
    expect(d.balanceAmount).toBe(600); // 1000 - 400.2
  });
});
