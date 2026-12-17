import type { OrderAuditChange } from '../../order-audit-trail/entities/order-audit-trail.entity';
import {
  fieldChange,
  humanizeEnum,
} from '../../order-audit-trail/utils/order-audit-diff';
import type { PaymentDetailsEntity } from '../entities/payment-details.entity';

/** The payment fields shown on an order's Audit Trail. */
type PaymentAuditFields = Pick<
  PaymentDetailsEntity,
  'paidAmount' | 'refundAmount' | 'paymentMode' | 'reference' | 'paymentDate'
>;

/** A payment date as `YYYY-MM-DD` (the ledger date the user picked). */
function dateOnly(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

/**
 * "Payment" section rows of an order's Audit Trail for one payment row: the
 * payment as it was (`before`, null = new payment) against the payment as it is
 * (`after`, null = deleted). The order's Paid / Due / status follow from the
 * order snapshot diff ("Billing" section).
 */
export function paymentAuditChanges(
  before: PaymentAuditFields | null,
  after: PaymentAuditFields | null,
): OrderAuditChange[] {
  const b = before ?? null;
  const a = after ?? null;
  return [
    fieldChange(
      'Payment',
      'payment.paidAmount',
      'Payment Amount',
      'money',
      b?.paidAmount ?? 0,
      a?.paidAmount ?? 0,
    ),
    fieldChange(
      'Payment',
      'payment.refundAmount',
      'Refund Amount',
      'money',
      b?.refundAmount ?? 0,
      a?.refundAmount ?? 0,
    ),
    fieldChange(
      'Payment',
      'payment.paymentMode',
      'Payment Mode',
      'text',
      humanizeEnum(b?.paymentMode),
      humanizeEnum(a?.paymentMode),
    ),
    fieldChange(
      'Payment',
      'payment.reference',
      'Txn ID / Ref',
      'text',
      b?.reference ?? null,
      a?.reference ?? null,
    ),
    fieldChange(
      'Payment',
      'payment.paymentDate',
      'Payment Date',
      'date',
      dateOnly(b?.paymentDate),
      dateOnly(a?.paymentDate),
    ),
  ].filter((c): c is OrderAuditChange => c !== null);
}
