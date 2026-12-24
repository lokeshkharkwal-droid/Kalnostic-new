import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from './kaltros.exception';

/**
 * 409 - the order is billed to a Credit (postpaid) panel, so the panel's payment must be recorded on the panel's
 * invoice, not as an ordinary payment on the order. Raised when new money would be collected on such an order
 * (Make Payment, Create Order, Update Order, or starting an online payment). Money already on the order is not
 * affected, and a Cash or Prepaid panel or a walk-in order is never refused.
 */
export class CreditPanelPaymentBlockedException extends KaltrosException {
  constructor(
    orderId: string | null,
    action: 'create' | 'update' | 'online' | 'order',
  ) {
    super(
      'PAYMENT_BLOCKED_CREDIT_PANEL_ORDER',
      "This order is billed to a Credit panel, so a payment cannot be taken on the order itself. The panel pays through an invoice: create the invoice in Finance (Reports → Outstandings, B2B tab), then record the panel's payment on that invoice.",
      { orderId, action },
      HttpStatus.CONFLICT,
    );
  }
}
