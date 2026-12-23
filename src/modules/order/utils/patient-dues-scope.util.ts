import { Prisma } from '@prisma/client';

/**
 * Which of a patient's old orders count as the PATIENT's previous dues.
 *
 * Only an order the patient is answerable for counts:
 *  - an order billed to a referral panel (any panel type) is the panel's due, never the patient's;
 *  - an order on an active finance invoice is the invoiced party's due, and its money goes through the invoice.
 * Taking the panel off an order (back to a walk-in) or cancelling its invoice (which removes the active link) makes it
 * the patient's due again.
 *
 * "Active invoice link" is the same test `OrderService.assertNotInvoiced` uses: a non-deleted `InvoiceSourceOrder`
 * whose invoice is not deleted. This single definition is used by the dues total, the dues screen and the booking of
 * cleared dues, so the three can never disagree.
 */
export const PATIENT_DUE_ORDER_SCOPE: Prisma.OrderWhereInput = {
  referralPanelId: null,
  invoiceLinks: { none: { deletedAt: null, invoice: { deletedAt: null } } },
};

/**
 * The same rule as {@link PATIENT_DUE_ORDER_SCOPE} for a raw query over `orders o`, to be appended after the other
 * `AND` conditions (the booking of cleared dues locks its rows with raw SQL).
 * @param tenantId tenant scope of the invoice link lookup
 */
export function patientDueScopeSql(tenantId: string): Prisma.Sql {
  return Prisma.sql`AND o.referral_panel_id IS NULL AND NOT EXISTS (SELECT 1 FROM invoice_source_orders l JOIN invoices i ON i.id = l.invoice_id WHERE l.order_id = o.id AND l.tenant_id = ${tenantId} AND l.deleted_at IS NULL AND i.deleted_at IS NULL)`;
}

/** One payment-ledger row of an order, as far as the balance is concerned (Prisma Decimals or plain numbers). */
export interface LedgerRow {
  netAmount: unknown;
  paidAmount: unknown;
  refundAmount?: unknown;
  refundCharge?: unknown;
}

const n = (v: unknown): number => {
  if (v == null) return 0;
  const num = Number(v);
  return Number.isFinite(num) ? num : 0;
};

/**
 * What an order still owes, from its payment rows: `net - effective paid`, where effective paid is what was paid minus what was
 * refunded and any retained refund charge (floored at 0), never below 0 overall. This is the same effective-paid rule the order's
 * stored status uses, so an order whose payment was refunded owes that money again. Used by the dues total, the dues screen and
 * the booking of cleared dues.
 * @param rows the order's live payment rows
 */
export function ledgerDue(rows: LedgerRow[]): number {
  let net = 0;
  let paid = 0;
  let refunded = 0;
  let charge = 0;
  for (const r of rows) {
    net += n(r.netAmount);
    paid += n(r.paidAmount);
    refunded += n(r.refundAmount);
    charge += n(r.refundCharge);
  }
  const effectivePaid = Math.max(0, paid - refunded - charge);
  return Math.round(Math.max(0, net - effectivePaid) * 100) / 100;
}
