import { PaymentGatewayProvider } from '@prisma/client';

/**
 * Provider-agnostic online payment-gateway seam. One adapter implements this per
 * provider (PayU today); `PaymentGatewayService` and the dispatcher depend only
 * on this interface, so adding Razorpay/Stripe later is a new adapter, not a
 * rewrite. Mirrors the pluggable `citrus / payu / pinelab` dispatch in the legacy
 * EzHealthTrack `_payment_gateway_includes.php`.
 */

/** Everything an adapter needs to build a gateway hand-off for one transaction. */
export interface GatewayInitiationInput {
  /** Our merchant transaction id (the gateway `txnid`) — unique, hash-covered. */
  merchantTxnId: string;
  /** Amount to collect, in rupees (up to 2 decimal places). */
  amount: number;
  /** Short human description shown on the gateway page, e.g. "Lab bill ORD-00001". */
  productInfo: string;
  /** Payer identity the gateway requires. */
  customer: { firstName: string; email: string; phone: string };
  /** Absolute backend URL the gateway POSTs back to on success. */
  successUrl: string;
  /** Absolute backend URL the gateway POSTs back to on failure/cancel. */
  failureUrl: string;
  /**
   * Opaque context echoed back (and hash-protected) by the gateway so the
   * verified callback can resolve the tenant/branch/order without trusting an
   * unauthenticated request body. Carried in PayU's `udf1..udf5`.
   */
  udf: { tenantId: string; branchId: string; orderId: string; context: string };
}

/** The hand-off an adapter produces — an auto-submitting form POST to the gateway. */
export interface GatewayInitiation {
  provider: PaymentGatewayProvider;
  /** Always a form POST for PayU's hosted checkout. */
  method: 'POST';
  /** The gateway endpoint the browser form targets (sandbox vs production host). */
  action: string;
  /** The form fields to POST (includes the signed `hash`). */
  fields: Record<string, string>;
  /** The SHA-512 request hash, also stored on the transaction for audit. */
  requestHash: string;
}

/** Normalised outcome the gateway reported, as parsed from its callback body. */
export type GatewayCallbackStatus =
  | 'SUCCESS'
  | 'FAILED'
  | 'CANCELLED'
  | 'PENDING';

/** An adapter's structured reading of a raw provider callback. */
export interface GatewayCallbackResult {
  merchantTxnId: string;
  providerPaymentId: string | null;
  providerReference: string | null;
  status: GatewayCallbackStatus;
  /** Amount the gateway reports it processed (rupees), for cross-checking. */
  amount: number | null;
  /** Did the response signature verify? A false here must block any ledger write. */
  isHashValid: boolean;
  /** The echoed context (tenant/branch/order/context) — trustworthy ONLY if `isHashValid`. */
  udf: { tenantId: string; branchId: string; orderId: string; context: string };
  /** Provider-supplied failure/cancel reason, when not successful. */
  failureReason: string | null;
  /** The raw callback payload, persisted verbatim for audit/dispute. */
  raw: Record<string, unknown>;
}

/** One concrete gateway integration. Stateless — all per-request data is passed in. */
export interface PaymentGatewayAdapter {
  /** The provider this adapter handles. */
  readonly provider: PaymentGatewayProvider;
  /** Whether this provider has the config it needs to run (keys/host present). */
  isConfigured(): boolean;
  /** Build the auto-submit form hand-off for a transaction (generates the request hash). */
  buildInitiation(input: GatewayInitiationInput): GatewayInitiation;
  /** Verify + parse a raw provider callback into a normalised result. */
  parseCallback(body: Record<string, unknown>): GatewayCallbackResult;
}
