import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentGatewayProvider } from '@prisma/client';
import {
  GatewayCallbackResult,
  GatewayCallbackStatus,
  GatewayInitiation,
  GatewayInitiationInput,
  PaymentGatewayAdapter,
} from './payment-gateway-provider.interface';

/** PayU hosted-checkout hosts, selected by `PAYU_MODE`. */
const PAYU_HOSTS = {
  sandbox: 'https://test.payu.in/_payment',
  production: 'https://secure.payu.in/_payment',
} as const;

/** Coerce an unknown form value to a string; non-primitives collapse to ''. */
function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/**
 * PayU adapter — a faithful Prisma/Nest port of the legacy EzHealthTrack
 * `PayuController` (`actionPrepare` / `actionReturn`) and the production
 * `secure.payu.in/_payment` contract.
 *
 * ## Hashing (PayU's SHA-512 scheme)
 * - **Request** (we → PayU):
 *   `sha512(key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||SALT)`
 * - **Response** (PayU → us, the same fields in reverse with status prefixed):
 *   `sha512(SALT|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key)`
 *   compared (lower-cased) against the posted `hash`. A mismatch means the
 *   callback is forged/tampered and the caller must reject it — which also makes
 *   the hash-protected `udf*` context (tenant/branch/order) safe to trust.
 *
 * Credentials come from the platform-default env config (`PAYU_MERCHANT_KEY` /
 * `PAYU_MERCHANT_SALT`), mirroring EzHealthTrack's single production merchant
 * account. Per-tenant merchant accounts are a planned follow-up.
 */
@Injectable()
export class PayuProvider implements PaymentGatewayAdapter {
  readonly provider = PaymentGatewayProvider.PAYU;

  constructor(private readonly config: ConfigService) {}

  /** Configured once the master switch is on and a merchant key + salt exist. */
  isConfigured(): boolean {
    return (
      this.config.get<boolean>('paymentGateway.enabled') === true &&
      !!this.config.get<string>('paymentGateway.payu.merchantKey') &&
      !!this.config.get<string>('paymentGateway.payu.merchantSalt')
    );
  }

  /** Build the auto-submit PayU form fields + the signed request hash. */
  buildInitiation(input: GatewayInitiationInput): GatewayInitiation {
    const key =
      this.config.get<string>('paymentGateway.payu.merchantKey') ?? '';
    const salt =
      this.config.get<string>('paymentGateway.payu.merchantSalt') ?? '';
    // Post the exact amount string we hash, so PayU's recomputation matches.
    const amount = input.amount.toFixed(2);
    const { udf } = input;
    const udf1 = udf.tenantId;
    const udf2 = udf.branchId;
    const udf3 = udf.orderId;
    const udf4 = udf.context;
    const udf5 = '';

    const hashString = [
      key,
      input.merchantTxnId,
      amount,
      input.productInfo,
      input.customer.firstName,
      input.customer.email,
      udf1,
      udf2,
      udf3,
      udf4,
      udf5,
    ].join('|');
    const requestHash = createHash('sha512')
      .update(`${hashString}||||||${salt}`)
      .digest('hex');

    const fields: Record<string, string> = {
      key,
      txnid: input.merchantTxnId,
      amount,
      productinfo: input.productInfo,
      firstname: input.customer.firstName,
      email: input.customer.email,
      phone: input.customer.phone,
      surl: input.successUrl,
      furl: input.failureUrl,
      udf1,
      udf2,
      udf3,
      udf4,
      udf5,
      hash: requestHash,
    };

    return {
      provider: this.provider,
      method: 'POST',
      action: this.host(),
      fields,
      requestHash,
    };
  }

  /** Verify PayU's response hash and normalise the callback body. */
  parseCallback(body: Record<string, unknown>): GatewayCallbackResult {
    const key =
      this.config.get<string>('paymentGateway.payu.merchantKey') ?? '';
    const salt =
      this.config.get<string>('paymentGateway.payu.merchantSalt') ?? '';

    // Use the values PayU posted VERBATIM (notably `amount`) — the response hash
    // is computed over PayU's own strings, so re-deriving them would mismatch.
    const txnid = str(body.txnid);
    const amountStr = str(body.amount);
    const productinfo = str(body.productinfo);
    const firstname = str(body.firstname);
    const email = str(body.email);
    const status = str(body.status);
    const udf1 = str(body.udf1);
    const udf2 = str(body.udf2);
    const udf3 = str(body.udf3);
    const udf4 = str(body.udf4);
    const udf5 = str(body.udf5);
    const postedHash = str(body.hash).toLowerCase();
    // PayU prepends `additionalCharges` to the response-hash string whenever it
    // applies a surcharge/convenience fee (common on cards). Omitting it falsely
    // rejects every surcharged payment as a signature mismatch; absent, the hash
    // is the plain reversed sequence.
    const additionalCharges = str(body.additionalCharges);

    const reverse = [
      salt,
      status,
      '', // the five empty udf10..udf6 fields (→ the six-pipe gap), mirroring the request
      '',
      '',
      '',
      '',
      udf5,
      udf4,
      udf3,
      udf2,
      udf1,
      email,
      firstname,
      productinfo,
      amountStr,
      txnid,
      key,
    ].join('|');
    const hashInput = additionalCharges
      ? `${additionalCharges}|${reverse}`
      : reverse;
    const expectedHash = createHash('sha512')
      .update(hashInput)
      .digest('hex')
      .toLowerCase();
    const isHashValid = !!postedHash && postedHash === expectedHash;

    return {
      merchantTxnId: txnid,
      providerPaymentId: str(body.mihpayid) || null,
      providerReference:
        str(body.bank_ref_num) || str(body.payuMoneyId) || null,
      status: this.mapStatus(status),
      amount: amountStr ? Number(amountStr) : null,
      isHashValid,
      udf: { tenantId: udf1, branchId: udf2, orderId: udf3, context: udf4 },
      failureReason:
        this.mapStatus(status) === 'SUCCESS'
          ? null
          : str(body.error_Message) ||
            str(body.field9) ||
            str(body.error) ||
            null,
      raw: body,
    };
  }

  /** Map PayU's `status` string onto our normalised callback status. */
  private mapStatus(status: string): GatewayCallbackStatus {
    switch (status.toLowerCase()) {
      case 'success':
        return 'SUCCESS';
      case 'pending':
        return 'PENDING';
      case 'cancel':
      case 'cancelled':
      case 'usercancelled':
        return 'CANCELLED';
      default:
        return 'FAILED';
    }
  }

  /** The PayU host for the configured mode (production unless explicitly sandbox). */
  private host(): string {
    const mode = this.config.get<string>('paymentGateway.payu.mode');
    return mode === 'production' ? PAYU_HOSTS.production : PAYU_HOSTS.sandbox;
  }
}
