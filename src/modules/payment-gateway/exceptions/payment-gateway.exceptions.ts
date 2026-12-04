import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/**
 * Typed exceptions for the payment-gateway module. Each carries a machine-readable
 * `errorCode` + a client-safe message; the `context` is logged server-side only.
 */

/** 503 — the online payment gateway is switched off for this deployment. */
export class PaymentGatewayDisabledException extends KaltrosException {
  constructor() {
    super(
      'PAYMENT_GATEWAY_DISABLED',
      'Online payment is not available right now.',
      {},
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

/** 503 — gateway enabled but missing credentials / return URL config. */
export class PaymentGatewayNotConfiguredException extends KaltrosException {
  constructor(provider: string, missing: string) {
    super(
      'PAYMENT_GATEWAY_NOT_CONFIGURED',
      'Online payment is temporarily unavailable.',
      { provider, missing },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

/** 400 — a provider was requested that has no wired adapter. */
export class UnsupportedPaymentGatewayException extends KaltrosException {
  constructor(provider: string) {
    super(
      'UNSUPPORTED_PAYMENT_GATEWAY',
      'This payment method is not supported.',
      { provider },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 422 — the bill has no outstanding balance to pay. */
export class NothingToPayException extends KaltrosException {
  constructor(orderId: string, outstanding: number) {
    super(
      'PAYMENT_GATEWAY_NOTHING_TO_PAY',
      'This bill has no outstanding amount to pay.',
      { orderId, outstanding },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — the gateway transaction referenced by a callback/status lookup is unknown. */
export class GatewayTransactionNotFoundException extends KaltrosException {
  constructor(merchantTxnId: string) {
    super(
      'GATEWAY_TRANSACTION_NOT_FOUND',
      'Payment transaction not found.',
      { merchantTxnId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 400 — a callback failed signature verification (forged/tampered). */
export class GatewayCallbackInvalidException extends KaltrosException {
  constructor(reason: string, context: Record<string, unknown> = {}) {
    super(
      'GATEWAY_CALLBACK_INVALID',
      'The payment confirmation could not be verified.',
      { reason, ...context },
      HttpStatus.BAD_REQUEST,
    );
  }
}
