import { PaymentGatewayService } from './payment-gateway.service';

/**
 * Starting an online payment (patient pay link or staff-started) for an order billed to a Credit panel is refused: the panel
 * pays through its invoice. An invoiced order keeps its own code. A payment the gateway has ALREADY confirmed is not checked
 * here (`recordGatewayPayment` is the callback side), so received money is always recorded.
 */
const guard = (order: unknown) =>
  (
    Object.create(PaymentGatewayService.prototype) as unknown as {
      assertNotInvoiced: (o: unknown) => void;
    }
  ).assertNotInvoiced(order);

const order = (over: Record<string, unknown>) => ({
  id: 'o1',
  hasInvoice: false,
  referralPanel: null,
  ...over,
});

describe('starting an online payment', () => {
  it('is refused on a Credit-panel order (409, PAYMENT_BLOCKED_CREDIT_PANEL_ORDER)', () => {
    expect(() =>
      guard(order({ referralPanel: { clientType: 'POSTPAID' } })),
    ).toThrow(
      expect.objectContaining({
        errorCode: 'PAYMENT_BLOCKED_CREDIT_PANEL_ORDER',
      }) as Error,
    );
  });

  it.each(['CASH', 'PREPAID'])(
    'is allowed on a %s panel order',
    (clientType) => {
      expect(() =>
        guard(order({ referralPanel: { clientType } })),
      ).not.toThrow();
    },
  );

  it('is allowed on a walk-in order', () => {
    expect(() => guard(order({}))).not.toThrow();
  });

  it('keeps the invoice code for an invoiced order, even on a Credit panel', () => {
    expect(() =>
      guard(
        order({ hasInvoice: true, referralPanel: { clientType: 'POSTPAID' } }),
      ),
    ).toThrow(
      expect.objectContaining({
        errorCode: 'PAYMENT_BLOCKED_ORDER_INVOICED',
      }) as Error,
    );
  });
});
