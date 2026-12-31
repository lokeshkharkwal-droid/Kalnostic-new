import { LabReportStatus, Prisma } from '@prisma/client';
import { compareValues } from '../../accession/utils/in-house-sort.util';
import type { SortDirection } from '../../accession/utils/transfer-sort.util';

/** Columns the Reporting Worklist can be sorted by (`sortBy`). SR and Actions are not data and are not listed. */
export const WORKLIST_SORT_KEYS = [
  'orderCode',
  'orderDate',
  'barcode',
  'patientName',
  'branch',
  'department',
  'referralPanel',
  'referredBy',
  'testName',
  'sampleStatus',
  'reportStatus',
  'tat',
] as const;

export type WorklistSortKey = (typeof WORKLIST_SORT_KEYS)[number];

/** What one report shows in the sorted column: numbers by size, text alphabetically, null = nothing to show. */
export type WorklistSortValue = number | string | null;

/**
 * Report statuses in workflow order, the order of the screen's status tabs. The enum itself lists
 * PROVISIONAL last (it was added later), but the stage sits right after RESULT_DONE.
 */
const REPORT_STATUS_ORDER: readonly LabReportStatus[] = [
  LabReportStatus.PENDING,
  LabReportStatus.PARTIAL_PENDING,
  LabReportStatus.SAVED,
  LabReportStatus.VALIDATION_PENDING,
  LabReportStatus.RESULT_DONE,
  LabReportStatus.PROVISIONAL,
  LabReportStatus.APPROVED,
  LabReportStatus.PUBLISHED,
  LabReportStatus.ERROR_REPORTED,
  LabReportStatus.RESULT_REJECTED,
];

/** The workflow position of a report status. */
export function reportStatusRank(status: LabReportStatus): number {
  return REPORT_STATUS_ORDER.indexOf(status);
}

/**
 * Which of a row's linked samples the caller sees: the ones their own branch holds, or all of them
 * when it holds none. After an internal transfer a test has the sender's original and the receiver's
 * copy; the screen shows each branch its own sample, so the sort must read the same one.
 * @returns indexes into the row's sample arrays
 */
export function viewerSampleIndexes(
  sampleBranchIds: readonly (string | null)[],
  viewerBranchId: string | null | undefined,
): number[] {
  const all = sampleBranchIds.map((_, i) => i);
  if (!viewerBranchId) return all;
  const mine = all.filter((i) => sampleBranchIds[i] === viewerBranchId);
  return mine.length > 0 ? mine : all;
}

/** The value a row is ranked by: its smallest when ascending, its largest when descending; null when it has none. */
function leadingValue(
  values: readonly WorklistSortValue[],
  dir: SortDirection,
): number | string | null {
  const sign = dir === 'asc' ? 1 : -1;
  let lead: number | string | null = null;
  for (const v of values) {
    if (v === null || v === '') continue;
    if (lead === null || sign * compareValues(v, lead) < 0) lead = v;
  }
  return lead;
}

/**
 * Report ids in sorted order. Rows with nothing to show are always last, whichever way it is sorted;
 * equal rows keep the order they arrive in (the worklist's own newest-first order), so paging never
 * repeats or skips a report.
 * @param ids every matching report, in the default worklist order
 * @param valuesById what each report shows in the column (several when it has several samples)
 * @param dir sort direction
 */
export function rankReportIds(
  ids: readonly string[],
  valuesById: ReadonlyMap<string, readonly WorklistSortValue[]>,
  dir: SortDirection,
): string[] {
  const sign = dir === 'asc' ? 1 : -1;
  return ids
    .map((id) => ({ id, value: leadingValue(valuesById.get(id) ?? [], dir) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) {
        return Number(a.value === null) - Number(b.value === null);
      }
      return sign * compareValues(a.value, b.value);
    })
    .map((r) => r.id);
}

const PERSON_NAME = { firstName: true, middleName: true, lastName: true };

/** Only what the sortable columns need (the page's full rows are loaded later, for one page only). */
export const WORKLIST_SORT_SELECT = {
  id: true,
  status: true,
  branchId: true,
  departmentId: true,
  labTestId: true,
  memberBranchLabTestId: true,
  orderItemId: true,
  approvedAt: true,
  isNablTat: true,
  tatBand: true,
  tatNetMinutes: true,
  tatMaxMinutes: true,
  tatStartAt: true,
  performingEntry: {
    select: {
      departmentId: true,
      tatMaxValue: true,
      tatMaxUnit: true,
      scheduleDays: true,
    },
  },
  orderItem: {
    select: {
      id: true,
      direct: true,
      order: {
        select: {
          orderCode: true,
          orderDate: true,
          patient: { select: PERSON_NAME },
          referredByDoctor: { select: PERSON_NAME },
          referralPanel: { select: { name: true } },
        },
      },
      branchLabTest: {
        select: {
          id: true,
          testName: true,
          tatMaxValue: true,
          tatMaxUnit: true,
          scheduleDays: true,
        },
      },
      branchLabPanel: {
        select: {
          id: true,
          panelName: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
    },
  },
} satisfies Prisma.LabReportSelect;

export type WorklistSortRow = Prisma.LabReportGetPayload<{
  select: typeof WORKLIST_SORT_SELECT;
}>;
