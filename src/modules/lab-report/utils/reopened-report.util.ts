import { Prisma } from '@prisma/client';

/**
 * What a report loses when it is opened for correction again (Edit Report, Resubmit): it is no longer approved or published, so
 * the approval, publish and signatory details go and the turnaround clock runs again from its original start (D-08). The Audit
 * Trail is separate and is never touched.
 *
 * A NABL stopwatch keeps its start and the minutes counted; only its end is cleared so that the cron carries on. Any other
 * report's turnaround figures were a snapshot taken at Approve, so they are dropped and computed live again.
 *
 * @param report the report before it is reopened
 * @returns the columns to overwrite; nothing for a report that was never approved or published
 */
export function reopenedReportData(report: {
  approvedAt: Date | null;
  publishedAt: Date | null;
  isNablTat: boolean;
}): Prisma.LabReportUpdateInput {
  if (!report.approvedAt && !report.publishedAt) return {};
  return {
    approvedAt: null,
    approvedBy: null,
    publishedAt: null,
    publishedBy: null,
    signatoryAuthority1Id: null,
    signatoryAuthority1Type: null,
    signatoryAuthority2Id: null,
    signatoryAuthority2Type: null,
    signatoryAuthority3Id: null,
    signatoryAuthority3Type: null,
    tatEndAt: null,
    ...(report.isNablTat
      ? {}
      : {
          tatStartAt: null,
          tatNetMinutes: null,
          tatMaxMinutes: null,
          tatBand: null,
        }),
  };
}
