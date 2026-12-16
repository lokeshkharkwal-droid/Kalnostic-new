import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — payment record not found within the tenant. */
export class PaymentDetailsNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'PAYMENT_DETAILS_NOT_FOUND',
      'Payment record not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 422 — the parent order does not exist in the caller's tenant. */
export class PaymentOrderNotFoundException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'PAYMENT_ORDER_NOT_FOUND',
      'The referenced order does not exist in this tenant',
      { orderId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the payment would exceed the order's pending (net − already-paid) amount. */
export class PaymentOverpaymentException extends KaltrosException {
  constructor(pending: number, attempted: number) {
    super(
      'PAYMENT_OVERPAYMENT',
      'The payment amount exceeds the pending balance for this order',
      { pending, attempted },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the parent order is cancelled, so no further payments are allowed. */
export class PaymentOrderCancelledException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'PAYMENT_ORDER_CANCELLED',
      'The referenced order is cancelled; no further payments are allowed',
      { orderId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 409 — the payment has already been reverted (cannot revert twice). */
export class PaymentAlreadyRevertedException extends KaltrosException {
  constructor(id: string) {
    super(
      'PAYMENT_ALREADY_REVERTED',
      'This payment has already been reverted',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the payment cannot be reverted because its order has been consolidated
 * into an invoice. The collected money is now tracked on the invoice ledger, so
 * reverting the order-level payment would desync the two. Revert the invoice
 * receipt instead (or cancel the invoice to free the order first).
 */
export class PaymentRevertBlockedOrderInvoicedException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'PAYMENT_REVERT_BLOCKED_ORDER_INVOICED',
      'This payment cannot be reverted because its order has been invoiced',
      { orderId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — money cannot be taken, edited, deleted or refunded on an order that is on an
 * invoice. Once an invoice exists, every rupee for the order goes through the invoice
 * (its receipts are shared out to the orders automatically), so a payment taken
 * on the order directly would be collected twice. To change the order's payments,
 * cancel the invoice first: that frees the order again.
 */
export class PaymentBlockedOrderInvoicedException extends KaltrosException {
  constructor(
    orderId: string,
    action: 'create' | 'update' | 'delete' | 'online' | 'refund',
  ) {
    super(
      'PAYMENT_BLOCKED_ORDER_INVOICED',
      'This order is on an invoice, so payments for it must be recorded on the invoice. Cancel the invoice first if the order needs to change.',
      { orderId, action },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 403 — the current user is not the order's creator and the branch's
 * `BillingMenu_AllowCollectionOfAmountByOtherUser` setting is off, so they may
 * not collect/modify payments against another user's order.
 */
export class PaymentCollectionByOtherUserNotAllowedException extends KaltrosException {
  constructor(orderId: string, createdBy: string, actorId: string | null) {
    super(
      'PAYMENT_COLLECTION_BY_OTHER_USER_NOT_ALLOWED',
      'You are not allowed to collect payment for an order created by another user',
      { orderId, createdBy, actorId },
      HttpStatus.FORBIDDEN,
    );
  }
}
