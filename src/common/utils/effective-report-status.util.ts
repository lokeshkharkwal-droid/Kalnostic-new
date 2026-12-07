import { LabReportStatus, Prisma } from '@prisma/client';

/**
 * Working statuses a report can be in while a Provisional version is still live
 * (CR-04, decision B6-a): Edit Report sends a released Provisional report back to Saved,
 * and it is then submitted again (Validation Pending) before it is released again or
 * approved. Result Done is not listed: it counts as validated on its own.
 */
const WORKING_STATUSES_WITH_LIVE_VERSION: ReadonlySet<LabReportStatus> =
  new Set([LabReportStatus.SAVED, LabReportStatus.VALIDATION_PENDING]);

/**
 * The status an ORDER-LEVEL rule should see for a report (order cancel, return to sender,
 * test removal, order status): a report whose working copy is back in Saved or Validation
 * Pending, but which still has a live released Provisional version, counts as PROVISIONAL.
 * Without this the order would unlock (cancel, remove the test, fall back from Completed)
 * while a provisional paper is still out. Every other report keeps its own status.
 *
 * @param report the report's status and its `lastReleasedVersionId` pointer
 */
export function effectiveReportStatus(report: {
  status: LabReportStatus;
  lastReleasedVersionId?: string | null;
}): LabReportStatus {
  return report.lastReleasedVersionId &&
    WORKING_STATUSES_WITH_LIVE_VERSION.has(report.status)
    ? LabReportStatus.PROVISIONAL
    : report.status;
}

/**
 * Prisma filter for "the report counts as `status`" on ORDER-LEVEL lists (Order Console counts and its Report
 * Status filter), the exact mirror of {@link effectiveReportStatus}: a report whose working copy is back in
 * Saved or Validation Pending but still has a live released Provisional version is PROVISIONAL there, and
 * is no longer counted under Saved / Validation Pending.
 *
 * @param status the status being filtered on
 */
export function effectiveReportStatusWhere(
  status: LabReportStatus,
): Prisma.LabReportWhereInput {
  const working = [...WORKING_STATUSES_WITH_LIVE_VERSION];
  if (status === LabReportStatus.PROVISIONAL) {
    return {
      OR: [
        { status: LabReportStatus.PROVISIONAL },
        { status: { in: working }, lastReleasedVersionId: { not: null } },
      ],
    };
  }
  if (working.includes(status)) return { status, lastReleasedVersionId: null };
  return { status };
}
