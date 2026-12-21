import type { OrderAuditChange } from '../../order-audit-trail/entities/order-audit-trail.entity';
import {
  fieldChange,
  humanizeEnum,
} from '../../order-audit-trail/utils/order-audit-diff';

/**
 * Order Audit Trail entries for values that are not order columns (so the order
 * snapshot diff can't see them): the refund's mode / reference / charge, and the
 * text of an added note.
 */

/** Refund details sent with a cancellation or a refund. */
export interface RefundAuditInput {
  amount?: number | null;
  refundCharge?: number | null;
  paymentMode?: string | null;
  reference?: string | null;
}

/** "Payment" section rows for a refund (nothing when there is no refund). */
export function refundAuditChanges(
  refund: RefundAuditInput | null | undefined,
): OrderAuditChange[] {
  if (!refund) return [];
  return [
    fieldChange(
      'Payment',
      'refund.amount',
      'Refund Amount',
      'money',
      0,
      refund.amount ?? 0,
    ),
    fieldChange(
      'Payment',
      'refund.refundCharge',
      'Refund Charge',
      'money',
      0,
      refund.refundCharge ?? 0,
    ),
    fieldChange(
      'Payment',
      'refund.mode',
      'Refund Mode',
      'text',
      null,
      humanizeEnum(refund.paymentMode),
    ),
    fieldChange(
      'Payment',
      'refund.reference',
      'Refund Reference',
      'text',
      null,
      refund.reference ?? null,
    ),
  ].filter((c): c is OrderAuditChange => c !== null);
}

const NOTE_LABEL: Record<string, string> = {
  ORDER: 'Order Note',
  SAMPLE: 'Sample Note',
  TECH: 'Tech Note',
};

/** Longest note text kept on the trail row. */
const NOTE_TEXT_LIMIT = 500;

/** A note's body as plain text (tags dropped, whitespace collapsed, capped). */
export function noteText(body: string): string {
  const text = body
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > NOTE_TEXT_LIMIT
    ? `${text.slice(0, NOTE_TEXT_LIMIT)}…`
    : text;
}

/** The "Notes" row of an added note. */
export function noteAuditChange(
  category: string,
  body: string,
): OrderAuditChange {
  return {
    section: 'Notes',
    field: `note.${category}`,
    label: NOTE_LABEL[category] ?? 'Note',
    type: 'text',
    change: 'ADDED',
    oldValue: null,
    newValue: noteText(body) || null,
  };
}
