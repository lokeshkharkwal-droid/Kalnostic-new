import { LabReportStatus, Prisma } from '@prisma/client';

/**
 * Report statuses whose result is validated: Result Done, Provisional, Approved and
 * Published. The one list behind every "once a result is done" rule - an order can no
 * longer be cancelled, and a transferred test can no longer be sent back for a repeat.
 * Everything earlier (Pending, Saved, Validation Pending, Error Reported, Result
 * Rejected) is still work in progress. Provisional counts as validated (CR-04, decision
 * B6): a provisional copy may already be printed and out.
 */
export const VALIDATED_REPORT_STATUSES: LabReportStatus[] = [
  LabReportStatus.RESULT_DONE,
  LabReportStatus.PROVISIONAL,
  LabReportStatus.APPROVED,
  LabReportStatus.PUBLISHED,
];

/** True when a report in `status` already has a validated result. */
export function isReportValidated(status: LabReportStatus): boolean {
  return VALIDATED_REPORT_STATUSES.includes(status);
}

/**
 * Prisma filter for "this report counts as validated": its status is one of
 * {@link VALIDATED_REPORT_STATUSES}, OR it still has a live released Provisional version
 * (`lastReleasedVersionId`), even though Edit Report sent the working copy back to Saved
 * (CR-04, decision B6-a). Use this wherever a query asked `status in VALIDATED...`.
 */
export const VALIDATED_REPORT_WHERE: Prisma.LabReportWhereInput = {
  OR: [
    { status: { in: VALIDATED_REPORT_STATUSES } },
    { lastReleasedVersionId: { not: null } },
  ],
};
