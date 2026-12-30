import {
  PaymentGatewayProvider,
  PaymentGatewayTransaction,
  PaymentGatewayTxnStatus,
} from '@prisma/client';

/** Domain/response shape for a gateway transaction — `amount` as plain `number`. */
export type PaymentGatewayTransactionEntity = Omit<
  PaymentGatewayTransaction,
  'amount'
> & { amount: number };

/**
 * Coerce the Prisma `Decimal` `amount` to a plain `number` immediately after a
 * read (arithmetic must never touch a raw `Prisma.Decimal` — see
 * `mapPaymentDetails`).
 */
export function mapGatewayTransaction(
  row: PaymentGatewayTransaction,
): PaymentGatewayTransactionEntity {
  return { ...row, amount: row.amount.toNumber() };
}

/**
 * What an `initiate` call returns to the frontend: enough to auto-submit a form
 * POST to the gateway (the FE mirrors EzHealthTrack's `PayUHandleICP` — build a
 * hidden form from `redirect.fields` and submit it to `redirect.action`).
 */
export interface GatewayInitiationResponse {
  /** Our transaction id (the gateway `txnid`) — the handle for status polling. */
  merchantTxnId: string;
  provider: PaymentGatewayProvider;
  redirect: {
    method: 'POST';
    action: string;
    fields: Record<string, string>;
  };
}

/** Minimal status projection for the FE result page / polling. */
export interface GatewayTransactionStatusView {
  merchantTxnId: string;
  provider: PaymentGatewayProvider;
  status: PaymentGatewayTxnStatus;
  amount: number;
  /** Target of the payment — exactly one is set (`orderId` for an order payment,
   *  `invoiceId` for an INVOICE-context payment). */
  orderId: string | null;
  invoiceId: string | null;
  providerPaymentId: string | null;
  providerReference: string | null;
  failureReason: string | null;
}
