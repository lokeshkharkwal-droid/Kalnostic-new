import { LabReportStatus } from '@prisma/client';
import { reportStatusLabel } from './report-status-label.util';

describe('reportStatusLabel', () => {
  it('uses the wording of the Reporting screen', () => {
    expect(reportStatusLabel(LabReportStatus.PENDING)).toBe('Pending');
    expect(reportStatusLabel(LabReportStatus.PARTIAL_PENDING)).toBe(
      'Partial Pending',
    );
    expect(reportStatusLabel(LabReportStatus.VALIDATION_PENDING)).toBe(
      'Validation Pending',
    );
    expect(reportStatusLabel(LabReportStatus.RESULT_DONE)).toBe('Result Done');
    expect(reportStatusLabel(LabReportStatus.APPROVED)).toBe('Approved');
    expect(reportStatusLabel(LabReportStatus.ERROR_REPORTED)).toBe(
      'Error Reported',
    );
    expect(reportStatusLabel(LabReportStatus.RESULT_REJECTED)).toBe(
      'Result Rejected',
    );
  });

  it('a provisional copy reads "Provisional Result Done", like the screen chip', () => {
    expect(reportStatusLabel(LabReportStatus.PROVISIONAL)).toBe(
      'Provisional Result Done',
    );
  });

  it('every status has a non-empty label', () => {
    for (const s of Object.values(LabReportStatus)) {
      expect(reportStatusLabel(s)).toMatch(/\S/);
    }
  });
});
