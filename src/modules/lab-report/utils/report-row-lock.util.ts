import { LabReportStatus, Prisma } from '@prisma/client';

/**
 * The shared way to lock report rows (W7). One place, one lock ORDER, so every flow that locks more than one thing agrees
 * and cannot deadlock with another:
 *   1. the order row(s) of the reports, `ORDER BY id`, `FOR NO KEY UPDATE` (the order Cancel locks the order row first too);
 *   2. then the report rows, `ORDER BY id`, `FOR UPDATE`.
 * A flow that locks a single report on its own (a technician Save / Submit) takes only step 2, for that one row. No cycle is
 * possible: order rows are always taken before report rows, and report rows always in id order.
 */

/**
 * Lock the orders of the given reports, then the reports themselves, in the fixed order above. Does nothing for an empty list.
 * A second transaction that asks for any of these rows waits until the caller's transaction ends.
 * @param tx the caller's transaction
 * @param tenantId the tenant the reports belong to
 * @param reportIds the report ids to lock
 */
export async function lockReportRows(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportIds: string[],
): Promise<void> {
  if (reportIds.length === 0) return;
  await tx.$queryRaw`SELECT o.id FROM orders o WHERE o.tenant_id = ${tenantId} AND o.id IN (SELECT oi.order_id FROM lab_reports lr JOIN order_items oi ON oi.id = lr.order_item_id WHERE lr.tenant_id = ${tenantId} AND lr.id IN (${Prisma.join(reportIds)})) ORDER BY o.id FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM lab_reports WHERE tenant_id = ${tenantId} AND id IN (${Prisma.join(reportIds)}) ORDER BY id FOR UPDATE`;
}

/** What a report looks like RIGHT NOW (after its row lock was granted), not what an earlier read of it showed. */
export interface FreshReportState {
  status: LabReportStatus;
  isLocked: boolean;
  /** When the report was validated; null = never (or reset by a return / re-run). Not cleared by Edit Report. */
  validatedAt: Date | null;
}

/**
 * Lock the given reports (see `lockReportRows`) and then read each one's CURRENT status, lock flag and validated time. The read comes after
 * the lock on purpose: if a Submit / Validate held the row, this call waited for it, so the state returned here is the state
 * AFTER that Submit / Validate, never the stale one the caller loaded earlier. A report that no longer exists (or was
 * soft-deleted) is absent from the map.
 * @param tx the caller's transaction
 * @param tenantId the tenant the reports belong to
 * @param reportIds the report ids to lock and read
 * @returns report id -> its fresh status and lock flag
 */
export async function lockAndReadReports(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportIds: string[],
): Promise<Map<string, FreshReportState>> {
  const fresh = new Map<string, FreshReportState>();
  if (reportIds.length === 0) return fresh;
  await lockReportRows(tx, tenantId, reportIds);
  const rows = await tx.labReport.findMany({
    where: { tenantId, id: { in: reportIds }, deletedAt: null },
    select: { id: true, status: true, isLocked: true, validatedAt: true },
  });
  for (const r of rows) {
    fresh.set(r.id, {
      status: r.status,
      isLocked: r.isLocked,
      validatedAt: r.validatedAt,
    });
  }
  return fresh;
}
