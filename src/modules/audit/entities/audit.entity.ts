import { AuditLog } from '@prisma/client';

/** Domain/response shape for an audit log (the Prisma model is the source of truth). */
export type AuditEntity = AuditLog;

/**
 * `metadata.trail` value that marks an audit row as part of an order's Audit Trail
 * (`resourceId` = the order id). Such rows are kept forever: the daily retention
 * purge skips them (decided 2026-12-17), so an order's full history stays readable.
 */
export const ORDER_AUDIT_TRAIL = 'ORDER';
