import { CreditPanelPaymentBlockedException } from './credit-panel-payment-blocked.exception';

/** The client-facing text: KaltrosException keeps it in the response body (`error.message`). */
const messageOf = (e: { getResponse(): unknown }): string =>
  (e.getResponse() as { error: { message: string } }).error.message;

/**
 * The refusal staff see when they try to take a payment on a Credit-panel order. A tester read an older wording ("recorded on its
 * invoice") as "an invoice already exists", so the message now says the invoice has to be created, and where.
 */
describe('CreditPanelPaymentBlockedException', () => {
  const e = new CreditPanelPaymentBlockedException('o1', 'create');

  it('keeps its code, status and context (the screens and the API clients depend on them)', () => {
    expect(e.errorCode).toBe('PAYMENT_BLOCKED_CREDIT_PANEL_ORDER');
    expect(e.getStatus()).toBe(409);
    expect(e.context).toEqual({ orderId: 'o1', action: 'create' });
  });

  it('says the payment cannot be taken on the order, and where to create the invoice', () => {
    expect(messageOf(e)).toContain('Credit panel');
    expect(messageOf(e)).toContain(
      'a payment cannot be taken on the order itself',
    );
    expect(messageOf(e)).toContain('create the invoice in Finance');
    expect(messageOf(e)).toContain('Outstandings');
  });

  it('never reads as if an invoice already exists', () => {
    expect(messageOf(e)).not.toMatch(/already/i);
  });
});
