import { adoptRenamedGroups } from './group-selection.util';
import { LabReportFreezeSource } from '@prisma/client';
import { LabReportContentSections } from '../entities/lab-report.entity';
import { parseResultPrintSnapshot } from './print-snapshot.util';

/**
 * W3: the test name and the five interpretation texts frozen when a report is validated (table
 * `lab_report_frozen_contents`, one row per report). Pure helpers only; the database work is in
 * `report-freeze.util.ts`.
 *
 * Meaning of the record, which every reader must keep:
 *  - a ROW means "frozen": a `null` column inside it is a text that was EMPTY at validation and stays empty,
 *    it is never replaced by today's master text;
 *  - NO row means "not frozen" (a report finished before W3, never back-filled): the master text applies and
 *    the detail says so (`contentFrozen: false`).
 */
export interface FrozenContentRecord {
  testName: string | null;
  usefulFor: string | null;
  interpretationOfResults: string | null;
  limitations: string | null;
  remarks: string | null;
  references: string | null;
  src: LabReportFreezeSource;
  frozenAt: Date;
}

/** The technician's own per-report texts (the five override columns of `lab_reports`). */
export interface ContentOverrides {
  usefulFor: string | null;
  interpretationOfResults: string | null;
  limitations: string | null;
  remarks: string | null;
  references: string | null;
}

/** The five texts as stored (override and master use the same column names). */
export type ContentTexts = ContentOverrides;

/**
 * The name a report prints for its test: the test's, else the panel's, else the free-text name of a direct
 * entry, else empty. The print and the freeze both call this one function, so the frozen name can never be
 * worked out differently from the live one.
 *
 * @param orderItem the report's order line with its test / panel relations loaded
 * @returns the printed test name
 */
export function printedTestNameOf(orderItem: {
  direct: string | null;
  branchLabTest?: { testName: string } | null;
  branchLabPanel?: { panelName: string } | null;
}): string {
  return (
    orderItem.branchLabTest?.testName ??
    orderItem.branchLabPanel?.panelName ??
    orderItem.direct ??
    ''
  );
}

/**
 * What a report shows for each text when it is NOT frozen, and what it freezes: the technician's own text
 * wins, else the master text, else nothing. (Same rule as `getContentSections`.)
 *
 * @param overrides the report's own texts
 * @param master the linked test's configured texts, or null when there is no linked test
 * @returns the five texts as the report shows them now
 */
export function resolveLiveContent(
  overrides: ContentOverrides,
  master: ContentTexts | null,
): ContentTexts {
  return {
    usefulFor: overrides.usefulFor ?? master?.usefulFor ?? null,
    interpretationOfResults:
      overrides.interpretationOfResults ??
      master?.interpretationOfResults ??
      null,
    limitations: overrides.limitations ?? master?.limitations ?? null,
    remarks: overrides.remarks ?? master?.remarks ?? null,
    references: overrides.references ?? master?.references ?? null,
  };
}

/**
 * What a FROZEN report shows for each text: the technician's own text if there is one (it is only editable
 * before Submit, so it cannot differ from what was frozen), else the frozen text, else nothing. Never the
 * master: an empty frozen text stays empty.
 *
 * @param overrides the report's own texts
 * @param frozen the frozen record
 * @returns the five texts in the screen's shape
 */
export function resolveFrozenSections(
  overrides: ContentOverrides,
  frozen: FrozenContentRecord,
): LabReportContentSections {
  return {
    usefulFor: overrides.usefulFor ?? frozen.usefulFor ?? null,
    interpretation:
      overrides.interpretationOfResults ??
      frozen.interpretationOfResults ??
      null,
    limitations: overrides.limitations ?? frozen.limitations ?? null,
    remarks: overrides.remarks ?? frozen.remarks ?? null,
    references: overrides.references ?? frozen.references ?? null,
  };
}

/** The parameter fields the finished-report screen takes from the frozen snapshot (the ones print reads). */
export interface OverlayableParam {
  id: string;
  parameterName: string;
  groupName: string | null;
  sortOrder: number;
  notes: string | null;
  createdAt: Date;
}

/**
 * Follow-up to W4: on a FINISHED report the screen's parameter rows show the parameter as it was when the report was
 * validated, exactly what the printout shows: name, group, order and the configured Note come from the reading's frozen
 * `printSnapshot`. A parameter renamed, regrouped, re-ordered or re-noted in Master Data afterwards no longer changes the
 * finished screen.
 *
 * Rules:
 *  - only a reading with a VALID snapshot overlays its parameter; no snapshot (an old report, never back-filled) or an
 *    unreadable one leaves the live parameter exactly as it is;
 *  - parameters without a reading are left as they are;
 *  - the caller passes the list only while the report is printable (an unfinished report is never overlaid);
 *  - `resultType`, the fingerprint inputs (formula, decimals, code) and everything else are NOT touched: the fingerprint
 *    stays the LIVE definition's (W8), and the grid section a row sits in keeps following the live type;
 *  - a single test is re-sorted into the frozen order (the print sorts by it); a panel report keeps the panel's member
 *    order, because its parameters come test by test and one global sort would interleave the members.
 *
 * @param params the report's parameter rows (live plus removed), in display order
 * @param values the report's readings (`resultParamId` + raw `printSnapshot` JSON)
 * @param opts `sortByFrozenOrder`: true for a single-test report
 * @returns new rows (the input is never mutated); the same array contents when nothing was overlaid
 */
export function overlayFrozenParams<P extends OverlayableParam>(
  params: P[],
  values: Array<{ resultParamId: string; printSnapshot: unknown }>,
  opts: { sortByFrozenOrder: boolean },
): P[] {
  const snapByParam = new Map<
    string,
    NonNullable<ReturnType<typeof parseResultPrintSnapshot>>
  >();
  for (const v of values) {
    if (snapByParam.has(v.resultParamId)) continue;
    const snap = parseResultPrintSnapshot(v.printSnapshot);
    if (snap) snapByParam.set(v.resultParamId, snap);
  }
  if (snapByParam.size === 0) return params;
  const adopted = adoptRenamedGroups(
    params.map((p) => ({
      paramId: p.id,
      frozen: snapByParam.get(p.id)?.group,
      live: p.groupName,
    })),
  );
  const out = params.map((p) => {
    const snap = snapByParam.get(p.id);
    if (!snap) {
      const released = adopted.get(p.id);
      return released?.certain ? { ...p, groupName: released.from } : p;
    }
    return {
      ...p,
      parameterName: snap.name,
      groupName: snap.group === '' ? null : snap.group,
      sortOrder: snap.order,
      notes: snap.note,
    };
  });
  if (!opts.sortByFrozenOrder) return out;
  return out.sort(
    (a, b) =>
      a.sortOrder - b.sortOrder ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
}
