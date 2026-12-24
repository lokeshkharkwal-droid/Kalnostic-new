import { LabReportStatus } from '@prisma/client';
import { effectiveReportStatusWhere } from './effective-report-status.util';
import { deriveReportStatusCounts } from '../../modules/order/entities/order.entity';

const S = LabReportStatus;

describe('effectiveReportStatusWhere mirrors effectiveReportStatus (Order Console filter)', () => {
  it('PROVISIONAL also matches a report back in Saved / Validation Pending that still has a live copy', () => {
    expect(effectiveReportStatusWhere(S.PROVISIONAL)).toEqual({
      OR: [
        { status: S.PROVISIONAL },
        {
          status: { in: [S.SAVED, S.VALIDATION_PENDING] },
          lastReleasedVersionId: { not: null },
        },
      ],
    });
  });

  it.each([S.SAVED, S.VALIDATION_PENDING])(
    '%s no longer matches a report whose copy is still out',
    (status) => {
      expect(effectiveReportStatusWhere(status)).toEqual({
        status,
        lastReleasedVersionId: null,
      });
    },
  );

  it.each([
    S.PENDING,
    S.RESULT_DONE,
    S.APPROVED,
    S.PUBLISHED,
    S.ERROR_REPORTED,
    S.RESULT_REJECTED,
  ])('%s is a plain status match', (status) => {
    expect(effectiveReportStatusWhere(status)).toEqual({ status });
  });
});

describe('deriveReportStatusCounts with live provisional copies (Order Console Report Status column)', () => {
  it('counts a Saved report with a live copy as PROVISIONAL, a plain Saved one as SAVED', () => {
    const counts = deriveReportStatusCounts([
      {
        labReports: [
          { status: S.SAVED, lastReleasedVersionId: 'v1' },
          { status: S.SAVED, lastReleasedVersionId: null },
        ],
      },
      {
        labReports: [
          { status: S.PROVISIONAL, lastReleasedVersionId: 'v2' },
          { status: S.APPROVED },
        ],
      },
    ]);
    expect(counts.PROVISIONAL).toBe(2);
    expect(counts.SAVED).toBe(1);
    expect(counts.APPROVED).toBe(1);
  });
});
