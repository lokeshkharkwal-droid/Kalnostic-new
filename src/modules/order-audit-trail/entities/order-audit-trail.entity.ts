import { AuditAction, AuditModule } from '@prisma/client';

/**
 * Order Audit Trail types. An order's history is stored in the shared `audit_logs`
 * table (no separate audit system): one row per action, `resource_id` = the order
 * id, `metadata.trail = 'ORDER'` (kept forever by the retention purge) and the
 * structured old/new values in `metadata.changes`.
 */

/** What happened to the order, one per audit row. */
export type OrderAuditEvent =
  | 'ORDER_CREATED'
  | 'ORDER_UPDATED'
  | 'ORDER_CANCELLED'
  | 'ORDER_REFUNDED'
  | 'NOTE_ADDED'
  | 'PAYMENT_ADDED'
  | 'PAYMENT_EDITED'
  | 'PAYMENT_REVERTED'
  | 'PAYMENT_DELETED'
  | 'COLLECTION_RESCHEDULED'
  | 'PATIENT_UPDATED'
  | 'PRICES_SYNCED';

/** Part of the order a change belongs to (shown as the "Section" column). */
export type OrderAuditSection =
  | 'Referral Details'
  | 'Order Details'
  | 'Diagnostics'
  | 'OPD'
  | 'Radiology'
  | 'Billing'
  | 'Payment'
  | 'Notes'
  | 'Patient Details';

/** How the frontend formats a value. */
export type OrderAuditValueType =
  | 'text'
  | 'money'
  | 'date'
  | 'datetime'
  | 'boolean'
  | 'list';

/** ADDED = there was nothing before (a new test, a first value); REMOVED = nothing after. */
export type OrderAuditChangeKind = 'ADDED' | 'REMOVED' | 'CHANGED';

/** A stored, display-ready value (names are frozen at write time). */
export type OrderAuditValue = string | number | boolean | null;

/** One field-level change: the "Field / Previous Value / New Value" row. */
export interface OrderAuditChange {
  section: OrderAuditSection;
  /** Stable key of the field (`referredBy`, `item:<orderItemId>`, `item:<id>:price` …). */
  field: string;
  /** Human-readable field name, worded like the Create Order form. */
  label: string;
  type: OrderAuditValueType;
  change: OrderAuditChangeKind;
  oldValue: OrderAuditValue;
  newValue: OrderAuditValue;
}

/** `audit_logs.metadata` of an Order Audit Trail row. */
export interface OrderAuditMetadata {
  trail: 'ORDER';
  v: 1;
  orderId: string;
  orderCode: string;
  event: OrderAuditEvent;
  changes: OrderAuditChange[];
  /** Plain-text summaries read by the Operations › Audit detail dialog. */
  previousValue: string | null;
  newValue: string | null;
}

/** One entry of `GET /orders/:id/audit-trail`. */
export interface OrderAuditTrailEntry {
  id: string;
  event: OrderAuditEvent | null;
  module: AuditModule;
  action: AuditAction;
  description: string;
  createdAt: Date;
  actorPersonId: string;
  actorName: string | null;
  actorRoleLabel: string | null;
  changes: OrderAuditChange[];
}

/** Response of `GET /orders/:id/audit-trail`. */
export interface OrderAuditTrailResponse {
  order: { id: string; orderCode: string; patientName: string | null };
  entries: OrderAuditTrailEntry[];
}
