import { LabReportStatus } from '@prisma/client';

/**
 * The status wording staff see on the Reporting screen (the status chips). Typed as a full record, so adding
 * a status to the enum fails to compile until it has a label here. A released provisional copy is shown
 * as "Provisionally Approved" (CR-04 v4.0), exactly like the screen. The internal key stays `PROVISIONAL`.
 */
const REPORT_STATUS_LABELS: Record<LabReportStatus, string> = {
  [LabReportStatus.PENDING]: 'Pending',
  [LabReportStatus.PARTIAL_PENDING]: 'Partial Pending',
  [LabReportStatus.SAVED]: 'Saved',
  [LabReportStatus.VALIDATION_PENDING]: 'Validation Pending',
  [LabReportStatus.RESULT_DONE]: 'Result Done',
  [LabReportStatus.PROVISIONAL]: 'Provisionally Approved',
  [LabReportStatus.APPROVED]: 'Approved',
  [LabReportStatus.PUBLISHED]: 'Published',
  [LabReportStatus.ERROR_REPORTED]: 'Error Reported',
  [LabReportStatus.RESULT_REJECTED]: 'Result Rejected',
};

/**
 * The readable status of a report for print templates (the `{report_status_label}` tag; `{report_status}` keeps
 * the raw key so a template that compares it, for example to `APPROVED`, keeps working).
 *
 * @param status the report status
 * @returns the screen wording, for example "Validation Pending" or "Provisionally Approved"
 */
export function reportStatusLabel(status: LabReportStatus): string {
  return REPORT_STATUS_LABELS[status];
}
