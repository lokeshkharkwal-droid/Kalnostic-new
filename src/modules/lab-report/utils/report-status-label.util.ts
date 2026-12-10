import { LabReportStatus } from '@prisma/client';

/**
 * The status wording staff see on the Reporting screen (the status chips). Typed as a full record, so adding
 * a status to the enum fails to compile until it has a label here. A released provisional copy is shown
 * as "Provisional Result Done", exactly like the screen.
 */
const REPORT_STATUS_LABELS: Record<LabReportStatus, string> = {
  [LabReportStatus.PENDING]: 'Pending',
  [LabReportStatus.PARTIAL_PENDING]: 'Partial Pending',
  [LabReportStatus.SAVED]: 'Saved',
  [LabReportStatus.VALIDATION_PENDING]: 'Validation Pending',
  [LabReportStatus.RESULT_DONE]: 'Result Done',
  [LabReportStatus.PROVISIONAL]: 'Provisional Result Done',
  [LabReportStatus.APPROVED]: 'Approved',
  [LabReportStatus.PUBLISHED]: 'Published',
  [LabReportStatus.ERROR_REPORTED]: 'Error Reported',
  [LabReportStatus.RESULT_REJECTED]: 'Result Rejected',
};

/**
 * The readable status of a report for print templates (the `{report_status}` tag).
 *
 * @param status the report status
 * @returns the screen wording, for example "Validation Pending" or "Provisional Result Done"
 */
export function reportStatusLabel(status: LabReportStatus): string {
  return REPORT_STATUS_LABELS[status];
}
