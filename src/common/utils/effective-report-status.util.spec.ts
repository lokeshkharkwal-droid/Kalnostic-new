import { LabReportStatus } from '@prisma/client';
import { effectiveReportStatus } from './effective-report-status.util';
import { deriveReportStatus } from './derive-report-status.util';

const S = LabReportStatus;

describe('effectiveReportStatus (CR-04, decision B6-a)', () => {
  it.each([S.SAVED, S.VALIDATION_PENDING])(
    '%s with a live released version counts as PROVISIONAL',
    (status) => {
      expect(
        effectiveReportStatus({ status, lastReleasedVersionId: 'v1' }),
      ).toBe(S.PROVISIONAL);
    },
  );

  it.each(Object.values(S))(
    '%s with no live version keeps its own status',
    (status) => {
      expect(
        effectiveReportStatus({ status, lastReleasedVersionId: null }),
      ).toBe(status);
      expect(effectiveReportStatus({ status })).toBe(status);
    },
  );

  it.each([S.PENDING, S.ERROR_REPORTED, S.RESULT_REJECTED, S.APPROVED])(
    '%s keeps its own status even if a stale pointer is present',
    (status) => {
      expect(
        effectiveReportStatus({ status, lastReleasedVersionId: 'v1' }),
      ).toBe(status);
    },
  );
});

describe('deriveReportStatus with Provisional reports', () => {
  const item = (
    status: LabReportStatus,
    lastReleasedVersionId: string | null = null,
  ) => ({
    branchLabPanel: null,
    labReports: [
      { status, memberBranchLabTestId: null, lastReleasedVersionId },
    ],
  });

  it('a Provisional test counts as done (Completed)', () => {
    expect(deriveReportStatus([item(S.PROVISIONAL)], new Map())).toBe(
      'COMPLETED',
    );
  });

  it('a test edited back to Saved with a live provisional copy does not drop the order back to Pending', () => {
    expect(deriveReportStatus([item(S.SAVED, 'v1')], new Map())).toBe(
      'COMPLETED',
    );
    expect(deriveReportStatus([item(S.SAVED)], new Map())).toBe('PENDING');
  });
});
