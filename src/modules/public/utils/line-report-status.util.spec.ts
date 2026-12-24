import { LabReportStatus } from '@prisma/client';
import {
  leastAdvancedStatus,
  lineReportStatus,
  orphanMemberTestIds,
  ReportStatusLine,
} from './line-report-status.util';

const S = LabReportStatus;

/** A test line (no panel) with the given reports. */
function testLine(
  statuses: LabReportStatus[] = [],
  isBillOnlyTest = false,
): ReportStatusLine {
  return {
    direct: null,
    selectedMemberBranchLabTestIds: [],
    branchLabTest: { isBillOnlyTest },
    branchLabPanel: null,
    labReports: statuses.map((status) => ({
      status,
      memberBranchLabTestId: null,
    })),
  };
}

/** A panel line with per-member reports (`[memberId, status]`). */
function panelLine(
  reports: Array<[string | null, LabReportStatus]>,
  opts: { selected?: string[]; isBillOnlyTest?: boolean } = {},
): ReportStatusLine {
  return {
    direct: null,
    selectedMemberBranchLabTestIds: opts.selected ?? [],
    branchLabTest: null,
    branchLabPanel: {
      id: 'panel-1',
      isBillOnlyTest: opts.isBillOnlyTest ?? false,
    },
    labReports: reports.map(([memberBranchLabTestId, status]) => ({
      status,
      memberBranchLabTestId,
    })),
  };
}

const MEMBERS = new Map([
  [
    'panel-1',
    [
      { id: 'chol', name: 'Cholesterol' },
      { id: 'hdl', name: 'HDL Cholesterol' },
      { id: 'tg', name: 'Triglycerides' },
    ],
  ],
]);
const NO_NAMES = new Map<string, string>();

describe('lineReportStatus', () => {
  it('returns null for a direct (free-text) line', () => {
    const line: ReportStatusLine = {
      direct: 'Home Visit Charge',
      selectedMemberBranchLabTestIds: [],
      branchLabTest: null,
      branchLabPanel: null,
      labReports: [],
    };
    expect(lineReportStatus(line, MEMBERS, NO_NAMES)).toEqual({
      reportStatus: null,
      memberTests: [],
    });
  });

  it('returns null for a bill-only test and a bill-only panel', () => {
    expect(lineReportStatus(testLine([], true), MEMBERS, NO_NAMES)).toEqual({
      reportStatus: null,
      memberTests: [],
    });
    expect(
      lineReportStatus(
        panelLine([], { isBillOnlyTest: true }),
        MEMBERS,
        NO_NAMES,
      ),
    ).toEqual({ reportStatus: null, memberTests: [] });
  });

  it('reads PENDING for a lab test that has no report yet', () => {
    expect(lineReportStatus(testLine(), MEMBERS, NO_NAMES)).toEqual({
      reportStatus: S.PENDING,
      memberTests: [],
    });
  });

  it.each(
    Object.values(LabReportStatus).filter(
      (s) => s !== LabReportStatus.PROVISIONAL,
    ),
  )("passes a test line's own %s report status through", (status) => {
    expect(lineReportStatus(testLine([status]), MEMBERS, NO_NAMES)).toEqual({
      reportStatus: status,
      memberTests: [],
    });
  });

  it('shows a PROVISIONAL report as RESULT_DONE: the public page never says Provisional (CR-04)', () => {
    expect(
      lineReportStatus(testLine([S.PROVISIONAL]), MEMBERS, NO_NAMES),
    ).toEqual({ reportStatus: S.RESULT_DONE, memberTests: [] });
  });

  it('lists each panel member with its own status, PENDING for one with no report, and reads the least-advanced on the panel row', () => {
    const line = panelLine([
      ['chol', S.PUBLISHED],
      ['hdl', S.APPROVED],
    ]);
    expect(lineReportStatus(line, MEMBERS, NO_NAMES)).toEqual({
      reportStatus: S.PENDING,
      memberTests: [
        { name: 'Cholesterol', reportStatus: S.PUBLISHED },
        { name: 'HDL Cholesterol', reportStatus: S.APPROVED },
        { name: 'Triglycerides', reportStatus: S.PENDING },
      ],
    });
  });

  it('reads the shared status when every panel member is at the same stage', () => {
    const line = panelLine([
      ['chol', S.PUBLISHED],
      ['hdl', S.PUBLISHED],
      ['tg', S.PUBLISHED],
    ]);
    expect(lineReportStatus(line, MEMBERS, NO_NAMES).reportStatus).toBe(
      S.PUBLISHED,
    );
  });

  it('only lists the members ordered when the panel was ordered as a subset', () => {
    const line = panelLine(
      [
        ['chol', S.PUBLISHED],
        ['tg', S.PUBLISHED],
      ],
      { selected: ['chol', 'tg'] },
    );
    expect(lineReportStatus(line, MEMBERS, NO_NAMES)).toEqual({
      reportStatus: S.PUBLISHED,
      memberTests: [
        { name: 'Cholesterol', reportStatus: S.PUBLISHED },
        { name: 'Triglycerides', reportStatus: S.PUBLISHED },
      ],
    });
  });

  it('shows an old combined panel report as the line status with no member list', () => {
    const line = panelLine([[null, S.RESULT_DONE]]);
    expect(lineReportStatus(line, MEMBERS, NO_NAMES)).toEqual({
      reportStatus: S.RESULT_DONE,
      memberTests: [],
    });
  });

  it('keeps a report whose test has left the panel, named from the extra lookup', () => {
    const line = panelLine([
      ['chol', S.PUBLISHED],
      ['hdl', S.PUBLISHED],
      ['tg', S.PUBLISHED],
      ['ldl', S.SAVED],
    ]);
    const names = new Map([['ldl', 'LDL Cholesterol']]);
    const result = lineReportStatus(line, MEMBERS, names);
    expect(result.memberTests).toHaveLength(4);
    expect(result.memberTests[3]).toEqual({
      name: 'LDL Cholesterol',
      reportStatus: S.SAVED,
    });
    expect(result.reportStatus).toBe(S.SAVED);
  });

  it('keeps a report of a panel member that was not in the ordered subset, using its panel name', () => {
    const line = panelLine(
      [
        ['chol', S.APPROVED],
        ['hdl', S.PUBLISHED],
      ],
      { selected: ['chol'] },
    );
    expect(lineReportStatus(line, MEMBERS, NO_NAMES).memberTests).toEqual([
      { name: 'Cholesterol', reportStatus: S.APPROVED },
      { name: 'HDL Cholesterol', reportStatus: S.PUBLISHED },
    ]);
  });

  it('reads PENDING for a panel whose catalogue has no members and no reports yet', () => {
    expect(lineReportStatus(panelLine([]), new Map(), NO_NAMES)).toEqual({
      reportStatus: S.PENDING,
      memberTests: [],
    });
  });
});

describe('leastAdvancedStatus', () => {
  it('ranks the side-branches behind Saved and ahead of Partial Pending', () => {
    expect(leastAdvancedStatus([S.SAVED, S.RESULT_REJECTED])).toBe(
      S.RESULT_REJECTED,
    );
    expect(leastAdvancedStatus([S.PUBLISHED, S.ERROR_REPORTED])).toBe(
      S.ERROR_REPORTED,
    );
    expect(leastAdvancedStatus([S.ERROR_REPORTED, S.PARTIAL_PENDING])).toBe(
      S.PARTIAL_PENDING,
    );
    expect(leastAdvancedStatus([S.APPROVED, S.VALIDATION_PENDING])).toBe(
      S.VALIDATION_PENDING,
    );
  });

  it('reads PENDING when there is nothing to rank', () => {
    expect(leastAdvancedStatus([])).toBe(S.PENDING);
  });
});

describe('orphanMemberTestIds', () => {
  it('returns only report member ids missing from their panel', () => {
    const lines = [
      panelLine([
        ['chol', S.PUBLISHED],
        ['ldl', S.SAVED],
        [null, S.PENDING],
      ]),
      testLine([S.PUBLISHED]),
    ];
    expect(orphanMemberTestIds(lines, MEMBERS)).toEqual(['ldl']);
  });
});
