import { OrderStatus } from '@prisma/client';
import { OrderService } from './order.service';

/**
 * The "outstanding" figure (what an order still owes) must take REFUNDS into account, the way the order's stored balance and
 * status already do. The Outstanding report and the amount of a panel invoice both come from it. Without this, a payment that
 * was refunded still looked paid: an order whose patient payment was returned (for example when it moved to a Credit panel)
 * was invoiced for less than the panel owes.
 */
type Figures = {
  gross: number;
  net: number;
  paid: number;
  due: number;
  refundAmount: number;
};

const svc = Object.create(OrderService.prototype) as unknown as {
  orderLevelFigures: (o: unknown, report: string) => Figures;
  getOutstandingInfoForOrders: (
    tx: unknown,
    tenantId: string,
    ids: string[],
  ) => Promise<Map<string, { due: number }>>;
};

const base = {
  totalAmount: 3850,
  orderDiscount: 0,
  netAmount: 3850,
  orderDiscountMode: null,
  orderDiscountValue: null,
  tdsDeduction: 0,
  refundAmount: 0,
  refundCharge: 0,
  invoicePaymentId: null as string | null,
  paidAmount: 0,
  paymentMode: 'CASH',
};
/** A row that carries money only (no order snapshot): a later payment, a refund, an invoice share. */
const money = (over: Record<string, unknown>) => ({
  ...base,
  totalAmount: 0,
  netAmount: 0,
  ...over,
});
const pay = (amount: number, mode = 'CASH') => ({
  ...base,
  paidAmount: amount,
  paymentMode: mode,
});
const refund = (amount: number, charge = 0) =>
  money({ refundAmount: amount, refundCharge: charge });
const order = (payments: unknown[], over: Record<string, unknown> = {}) => ({
  status: OrderStatus.ORDER,
  cancellationCharge: 0,
  items: [],
  payments,
  ...over,
});
const fig = (o: unknown, report = 'outstanding') =>
  svc.orderLevelFigures(o, report);

describe('Outstanding figure is refund-aware', () => {
  it('an order with no refund is unchanged: due = net - paid', () => {
    const f = fig(order([pay(500)]));
    expect(f).toMatchObject({ net: 3850, paid: 500, due: 3350 });
  });

  it('Ravi: ₹500 paid and ₹500 refunded - the order owes the full ₹3,850 again (this is the amount the panel is invoiced)', () => {
    const f = fig(order([pay(500), refund(500)]));
    expect(f.due).toBe(3850);
    expect(f.paid).toBe(0);
    expect(f.net).toBe(3850);
  });

  it('a partial refund adds back only what was refunded', () => {
    expect(fig(order([pay(500), refund(200)])).due).toBe(3550);
  });

  it('several refunds add up', () => {
    expect(fig(order([pay(500), refund(100), refund(150)])).due).toBe(3600);
  });

  it('a retained refund charge is not counted as paid either', () => {
    // paid 500, 450 returned, 50 kept as a charge: nothing is left as payment
    expect(fig(order([pay(500), refund(450, 50)])).due).toBe(3850);
  });

  it('a surplus refund (overpayment returned) leaves the order fully paid, as before', () => {
    // net 3850, paid 4000, refund 150: effective paid 3850 -> owes nothing
    const f = fig(order([pay(4000), refund(150)]));
    expect(f.due).toBe(0);
  });

  it('a later payment after a refund is counted', () => {
    expect(
      fig(order([pay(500), refund(500), money({ paidAmount: 1000 })])).due,
    ).toBe(2850);
  });

  it('the paid figure follows the same rule (paid + due = net)', () => {
    const f = fig(order([pay(500), refund(200)]));
    expect(f.paid + f.due).toBe(f.net);
  });

  it('refund larger than paid cannot make paid negative (floored at 0)', () => {
    const f = fig(order([pay(100), refund(500)]));
    expect(f.paid).toBe(0);
    expect(f.due).toBe(3850);
  });

  it('wallet money and the invoice TDS share count as paid before the refund is taken off', () => {
    const f = fig(
      order([
        pay(200),
        money({ paidAmount: 300, paymentMode: 'WALLET' }),
        refund(100),
      ]),
    );
    expect(f.paid).toBe(400);
    expect(f.due).toBe(3450);
    const withTds = fig(
      order([
        pay(500),
        money({
          paidAmount: 3350,
          tdsDeduction: 150,
          invoicePaymentId: 'r1',
        }),
      ]),
    );
    expect(withTds.paid).toBe(3850);
    expect(withTds.due).toBe(0);
  });

  it('works with paise', () => {
    const f = fig(order([pay(500.25), refund(100.1)]));
    expect(f.paid).toBe(400.15);
    expect(f.due).toBe(3449.85);
  });

  it('after the refund and a full invoice payment the order owes nothing (₹500 refunded, ABC pays ₹3,850)', () => {
    const f = fig(
      order([
        pay(500),
        refund(500),
        money({ paidAmount: 3850, invoicePaymentId: 'r1' }),
      ]),
    );
    expect(f.due).toBe(0);
    expect(f.paid).toBe(3850);
  });

  it('a partly paid invoice leaves the rest as due', () => {
    const f = fig(
      order([
        pay(500),
        refund(500),
        money({ paidAmount: 1000, invoicePaymentId: 'r1' }),
      ]),
    );
    expect(f.due).toBe(2850);
  });

  describe('what does NOT change', () => {
    it('a cancelled order keeps its old figure (it owes nothing, and is never invoiced)', () => {
      const f = fig(
        order([pay(1000), refund(1000)], {
          status: OrderStatus.CANCELLED,
        }),
        'outstanding',
      );
      expect(f.paid).toBe(1000);
      expect(f.due).toBe(2850);
    });

    it('the Collection report counts money actually received, refunds are shown separately', () => {
      const f = fig(order([pay(500), refund(500)]), 'collection');
      expect(f.paid).toBe(500);
      expect(f.refundAmount).toBe(500);
    });

    it('the Billing report keeps its figure', () => {
      const f = fig(order([pay(500), refund(500)]), 'billing');
      expect(f.paid).toBe(500);
      expect(f.due).toBe(3350);
    });

    it('the Refund and Cancel reports keep their figure', () => {
      expect(fig(order([pay(500), refund(500)]), 'refund').paid).toBe(500);
      expect(fig(order([pay(500), refund(500)]), 'cancel').paid).toBe(500);
    });
  });
});

describe('getOutstandingInfoForOrders (what a panel invoice is created from)', () => {
  const run = async (payments: unknown[]) => {
    const tx = {
      order: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'o1',
            status: OrderStatus.ORDER,
            cancellationCharge: 0,
            items: [],
            payments,
            referralPanelId: 'panel',
            referredByDoctorId: null,
            internalReferralId: null,
            externalReferralId: null,
          },
        ]),
      },
    };
    const info = await svc.getOutstandingInfoForOrders(tx, 't1', ['o1']);
    return info.get('o1');
  };

  it('Path 2: the patient was refunded first, so the invoice is for the full ₹3,850', async () => {
    expect((await run([pay(500), refund(500)]))?.due).toBe(3850);
  });

  it('Path 1: the patient payment stays, so the invoice is ₹3,350 (nothing counted twice)', async () => {
    expect((await run([pay(500)]))?.due).toBe(3350);
  });

  it('a partial refund is added back', async () => {
    expect((await run([pay(500), refund(200)]))?.due).toBe(3550);
  });

  it('an order that was never paid is invoiced for the full amount', async () => {
    expect((await run([pay(0)]))?.due).toBe(3850);
  });

  it('keeps the four party ids next to the figure', async () => {
    const tx = {
      order: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'o1',
            status: OrderStatus.ORDER,
            cancellationCharge: 0,
            items: [],
            payments: [pay(0)],
            referralPanelId: 'panel',
            referredByDoctorId: 'doc',
            internalReferralId: null,
            externalReferralId: null,
          },
        ]),
      },
    };
    const info = await svc.getOutstandingInfoForOrders(tx, 't1', ['o1']);
    expect(info.get('o1')).toMatchObject({
      referralPanelId: 'panel',
      referredByDoctorId: 'doc',
    });
  });
});
