import { LabReportStatus } from '@prisma/client';

/** One member test of a panel line, with that test's own report status. */
export interface PublicMemberTestStatus {
  name: string;
  reportStatus: LabReportStatus;
}

/** The report status of one public order line, plus its panel members' own statuses. */
export interface PublicLineReportStatus {
  /**
   * The line's report status, or null when the line never gets a report (a
   * direct free-text line, or a bill-only test/panel). A lab test with no
   * `LabReport` yet (its sample is not accepted at Accession) reads `PENDING`.
   */
  reportStatus: LabReportStatus | null;
  /** A panel line's member tests, each with its own status; empty otherwise. */
  memberTests: PublicMemberTestStatus[];
}

/** The order-line fields this rule reads (a subset of the order include's item). */
export interface ReportStatusLine {
  direct: string | null;
  selectedMemberBranchLabTestIds: string[];
  branchLabTest: { isBillOnlyTest: boolean } | null;
  branchLabPanel: { id: string; isBillOnlyTest: boolean } | null;
  labReports: {
    status: LabReportStatus;
    memberBranchLabTestId: string | null;
  }[];
}

/**
 * Report statuses from least to most advanced, used to pick a panel's (or a
 * duplicated line's) least-advanced report. The main flow runs Pending → …
 * → Published. The two side-branches (Error Reported, Result Rejected) send a
 * report back to editing — Error Reported flags an already approved/printable
 * report as wrong — so they rank before Saved.
 */
const PROGRESS_ORDER: readonly LabReportStatus[] = [
  LabReportStatus.PENDING,
  LabReportStatus.PARTIAL_PENDING,
  LabReportStatus.ERROR_REPORTED,
  LabReportStatus.RESULT_REJECTED,
  LabReportStatus.SAVED,
  LabReportStatus.VALIDATION_PENDING,
  LabReportStatus.RESULT_DONE,
  LabReportStatus.PROVISIONAL,
  LabReportStatus.APPROVED,
  LabReportStatus.PUBLISHED,
];

/**
 * What the PUBLIC order page may show for a report status: a Provisional test shows the status it
 * had before (Result Done), never the word "Provisional", so a patient is not told about an early
 * release (CR-04, decision B9 side item 1). Every other status shows as it is.
 */
function publicStatus(status: LabReportStatus): LabReportStatus {
  return status === LabReportStatus.PROVISIONAL
    ? LabReportStatus.RESULT_DONE
    : status;
}

/** The least-advanced of `statuses` (PENDING when there are none). */
export function leastAdvancedStatus(
  statuses: readonly LabReportStatus[],
): LabReportStatus {
  let least: LabReportStatus | null = null;
  for (const s of statuses) {
    if (
      least === null ||
      PROGRESS_ORDER.indexOf(s) < PROGRESS_ORDER.indexOf(least)
    ) {
      least = s;
    }
  }
  return least ?? LabReportStatus.PENDING;
}

/**
 * The report status the public order page shows for one order line, read from
 * the line's own `LabReport`s (never the order's overall status):
 * - direct line / bill-only test or panel → null (no report ever exists);
 * - test line → its report's status, `PENDING` while no report exists yet;
 * - panel line → one entry per member test it runs (the panel's members in
 *   panel order, narrowed to `selectedMemberBranchLabTestIds` when only some
 *   were ordered), each with its own report's status or `PENDING`; a report
 *   whose member has since left the panel is still listed. The line itself
 *   reads its least-advanced member's status;
 * - a panel line with an old combined report (`memberBranchLabTestId` null,
 *   from before per-member reports) → that report's status, no members.
 * @param line the order line with its reports and catalogue refs
 * @param panelMembers each panel's member tests (`branchLabPanelId` → id + name, panel order)
 * @param testNames names of member tests that are no longer in their panel (`BranchLabTest.id` → name)
 */
export function lineReportStatus(
  line: ReportStatusLine,
  panelMembers: ReadonlyMap<string, readonly { id: string; name: string }[]>,
  testNames: ReadonlyMap<string, string>,
): PublicLineReportStatus {
  const reports = line.labReports;
  const panel = line.branchLabPanel;

  if (!line.branchLabTest && !panel) {
    return { reportStatus: null, memberTests: [] };
  }
  if (line.branchLabTest?.isBillOnlyTest || panel?.isBillOnlyTest) {
    return { reportStatus: null, memberTests: [] };
  }

  const hasCombinedReport = reports.some(
    (r) => r.memberBranchLabTestId === null,
  );
  if (!panel || hasCombinedReport) {
    return {
      reportStatus: leastAdvancedStatus(
        reports.map((r) => publicStatus(r.status)),
      ),
      memberTests: [],
    };
  }

  const allMembers = panelMembers.get(panel.id) ?? [];
  const chosen = line.selectedMemberBranchLabTestIds;
  const expected =
    chosen.length > 0
      ? allMembers.filter((m) => chosen.includes(m.id))
      : allMembers;
  const expectedIds = new Set(expected.map((m) => m.id));

  const memberTests: PublicMemberTestStatus[] = expected.map((m) => ({
    name: m.name,
    reportStatus: publicStatus(
      reports.find((r) => r.memberBranchLabTestId === m.id)?.status ??
        LabReportStatus.PENDING,
    ),
  }));
  for (const r of reports) {
    const id = r.memberBranchLabTestId;
    if (id === null || expectedIds.has(id)) continue;
    memberTests.push({
      name:
        testNames.get(id) ??
        allMembers.find((m) => m.id === id)?.name ??
        'Test',
      reportStatus: publicStatus(r.status),
    });
  }

  return {
    reportStatus: leastAdvancedStatus(memberTests.map((m) => m.reportStatus)),
    memberTests,
  };
}

/**
 * The member-test ids that `lineReportStatus` needs a name for but cannot find
 * in `panelMembers` — reports of tests that have since left their panel. The
 * caller resolves these with one extra lookup (usually none are needed).
 */
export function orphanMemberTestIds(
  lines: readonly ReportStatusLine[],
  panelMembers: ReadonlyMap<string, readonly { id: string; name: string }[]>,
): string[] {
  const ids = new Set<string>();
  for (const line of lines) {
    if (!line.branchLabPanel) continue;
    const known = new Set(
      (panelMembers.get(line.branchLabPanel.id) ?? []).map((m) => m.id),
    );
    for (const r of line.labReports) {
      const id = r.memberBranchLabTestId;
      if (id !== null && !known.has(id)) ids.add(id);
    }
  }
  return [...ids];
}
