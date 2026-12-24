import { LabReportStatus, Prisma } from '@prisma/client';
import { VALIDATED_REPORT_STATUSES } from '../../lab-report/utils/validated-report.util';

/**
 * Report statuses that stop an order from being cancelled: the result is validated
 * (Result Done, Provisional, Approved, Published) OR the report was Approved/Published
 * and then marked Error Reported. A report in Error Reported is a signed report, possibly
 * already with the patient, that was found wrong: the lab must Re-Run it (back to Pending)
 * before the order can be cancelled or refunded, the same way a test cannot be removed
 * from the order while it is Error Reported (decision 2026-12-07, Option A).
 * Everything earlier - Pending, Saved, Validation Pending - and Result Rejected still
 * allow a cancel. The check uses a report's CURRENT status, so one sent back to Saved for
 * correction stops blocking, EXCEPT a report that still has a live released Provisional
 * version (see {@link CANCEL_BLOCKING_REPORT_WHERE}).
 *
 * This list is deliberately its own list and NOT {@link VALIDATED_REPORT_STATUSES}: that
 * one also drives return-to-sender, Repeat and the sent-out gate, where an Error Reported
 * report must stay workable because Re-Run is the only way out of it.
 */
export const CANCEL_BLOCKING_REPORT_STATUSES: LabReportStatus[] = [
  ...VALIDATED_REPORT_STATUSES,
  LabReportStatus.ERROR_REPORTED,
];

/**
 * Prisma filter for a report that blocks an order cancel: a status in
 * {@link CANCEL_BLOCKING_REPORT_STATUSES} (Result Done, Provisional, Approved, Published,
 * Error Reported) OR a live released Provisional version still out while the working copy
 * is back in Saved (CR-04, decision B6-a). Reject and Re-Run clear the version, which
 * unblocks the cancel again.
 */
export const CANCEL_BLOCKING_REPORT_WHERE: Prisma.LabReportWhereInput = {
  OR: [
    { status: { in: CANCEL_BLOCKING_REPORT_STATUSES } },
    { lastReleasedVersionId: { not: null } },
  ],
};
