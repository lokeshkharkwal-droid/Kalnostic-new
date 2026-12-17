import {
  LabReportStatus,
  ResultFlagOption,
  ResultType,
  SampleStatus,
} from '@prisma/client';
import { normalizeUnit } from '../../../common/utils/unit-normalize.util';
import {
  computeTrendFlag,
  parseComparableNumber,
} from './reference-range.util';

/**
 * Pure rules of the Trend Report (the "Trend Report on Test Entry" feature). Everything the screen
 * must not decide for itself is decided here, once: which number is plotted, whether a result gets
 * a system Low/High flag, which range is the band, whether a point's range differs from the opened
 * order's, which date a report's column carries and in which order the columns go.
 *
 * No database and no request context: the service loads the rows and hands plain values in.
 * Every rule fails safe: when the data cannot prove a comparison, the answer is "none" plus a
 * reason, never a guess. There is no unit conversion anywhere (the system has none), so a
 * different unit means "not comparable".
 */

/** Only these report statuses count as history (and as "this order") in the Trend Report. */
export const TREND_HISTORY_STATUSES: readonly LabReportStatus[] = [
  LabReportStatus.APPROVED,
  LabReportStatus.PUBLISHED,
];

/**
 * Whether a report in `status` may count as HISTORY in the Trend Report (an earlier result of the
 * patient): Approved or Published only. A value that can still change never becomes history for
 * another report.
 *
 * @param status the report's status
 * @returns true for Approved and Published
 */
export function isTrendHistoryStatus(status: LabReportStatus): boolean {
  return TREND_HISTORY_STATUSES.includes(status);
}

/**
 * The statuses a report may have when the user OPENS its Trend Report: the history statuses plus Result
 * Done and Provisionally Approved (CR-04 v4.0, decision of 2026-12-16). The opened report is always shown
 * as the "This order" column; its history is still Approved and Published only.
 */
export const TREND_OPENABLE_STATUSES: readonly LabReportStatus[] = [
  LabReportStatus.RESULT_DONE,
  LabReportStatus.PROVISIONAL,
  ...TREND_HISTORY_STATUSES,
];

/**
 * Whether the Trend Report may be opened from a report in `status`.
 *
 * @param status the report's status
 * @returns true for Result Done, Provisionally Approved, Approved and Published
 */
export function isTrendOpenableStatus(status: LabReportStatus): boolean {
  return TREND_OPENABLE_STATUSES.includes(status);
}

/**
 * Sample statuses whose collection time must NOT set a report's column date: the sample was
 * cancelled, discarded or sent back for a repeat, so it did not produce the result.
 */
export const SAMPLES_NOT_USED_FOR_RESULT: readonly SampleStatus[] = [
  SampleStatus.CANCELLED,
  SampleStatus.DISCARDED,
  SampleStatus.REPEAT,
];

/** The comparison sign of a signed reading, with `≤` and `≥` normalised to `<=` and `>=`. */
export type SignedOperator = '<' | '>' | '<=' | '>=';

/** How one reading (`observed1`) is understood for the Trend Report. */
export type ParsedTrendValue =
  | { kind: 'EMPTY' }
  | { kind: 'NUMBER'; value: number }
  | { kind: 'SIGNED'; operator: SignedOperator; value: number }
  | { kind: 'OTHER' };

// Longest operators first so `<=` is not read as `<` followed by `=5`.
const SIGNED_READING = /^(<=|>=|<|>|≤|≥)\s*(\S+)$/;

/**
 * Read a reading as the Trend Report sees it: blank, a plain number, a signed value such as
 * `<0.5` or `>1000`, or anything else (text such as `Hemolysed`, `Negative`, `1,200`, `1e3`).
 * A plain number uses the one shared comparable-number rule (`parseComparableNumber`), so the
 * trend, the printed report and the entry grid agree on what a number is. A signed value is an
 * operator followed by such a number; the operators are `<`, `>`, `<=`, `>=`, `≤` and `≥`.
 *
 * @param text the reading as typed or received
 * @returns the kind of reading and its number when it has one
 */
export function parseTrendValue(
  text: string | null | undefined,
): ParsedTrendValue {
  const trimmed = (text ?? '').trim();
  if (trimmed === '') return { kind: 'EMPTY' };

  const plain = parseComparableNumber(trimmed);
  if (plain !== null) return { kind: 'NUMBER', value: plain };

  const match = SIGNED_READING.exec(trimmed);
  if (match) {
    const value = parseComparableNumber(match[2]);
    if (value !== null) {
      const raw = match[1];
      const operator: SignedOperator =
        raw === '≤' ? '<=' : raw === '≥' ? '>=' : (raw as SignedOperator);
      return { kind: 'SIGNED', operator, value };
    }
  }
  return { kind: 'OTHER' };
}

/** A saved reference range reduced to what the trend needs: numeric limits and the range's own unit. */
export interface TrendRange {
  lower: number | null;
  upper: number | null;
  /** The range's own unit as stored; null or blank = the range states no unit. */
  unit: string | null;
}

/**
 * Turn a stored range row (limits may be Prisma decimals) into a {@link TrendRange}, or `null`
 * when there is no row or no usable numeric limit at all. A limit that is not a finite number is
 * treated as missing, never guessed. A range whose lower limit is above its upper limit is
 * contradictory (Master Data and the database refuse it, so it can only be legacy or hand-made
 * data): it is not trusted, so there is no flag and no band from it.
 *
 * @param row the range row (or `undefined` when the id is missing or unreadable)
 * @returns the reduced range, or null when it has no numeric limit
 */
export function toTrendRange(
  row:
    | {
        lowerLimit: unknown;
        upperLimit: unknown;
        unit?: string | null;
      }
    | null
    | undefined,
): TrendRange | null {
  if (!row) return null;
  const lower = limitToNumber(row.lowerLimit);
  const upper = limitToNumber(row.upperLimit);
  if (lower === null && upper === null) return null;
  if (lower !== null && upper !== null && lower > upper) return null;
  return { lower, upper, unit: row.unit ?? null };
}

/** A range whose lower limit is above its upper limit: never trusted (no flag, no band). */
function isContradictoryRange(range: TrendRange): boolean {
  return (
    range.lower !== null && range.upper !== null && range.lower > range.upper
  );
}

function limitToNumber(limit: unknown): number | null {
  let n: number;
  if (typeof limit === 'number') n = limit;
  else if (typeof limit === 'string')
    n = limit.trim() === '' ? NaN : Number(limit);
  else if (
    typeof limit === 'object' &&
    limit !== null &&
    'toNumber' in limit &&
    typeof limit.toNumber === 'function'
  ) {
    // Prisma Decimal
    n = (limit as { toNumber: () => number }).toNumber();
  } else return null;
  return Number.isFinite(n) ? n : null;
}

/**
 * The unit a range is judged in: its own unit when it states one, otherwise the unit of the
 * result it was saved with ("a range with no unit uses the result's unit").
 *
 * @param range the range
 * @param valueUnit the unit of the result the range was saved with
 * @returns the unit in comparison form; "" when neither states one
 */
export function effectiveRangeUnit(
  range: TrendRange,
  valueUnit: string | null | undefined,
): string {
  return normalizeUnit(range.unit) || normalizeUnit(valueUnit);
}

/** Why a point has no system Low/High flag. */
export type FlagNote =
  | 'NO_RANGE'
  | 'UNIT_MISMATCH'
  | 'NOT_A_NUMBER'
  | 'SIGNED_VALUE'
  | 'TEXT_TYPE';

/** Why a point is not drawn on the chart. */
export type PlotNote = 'TEXT_TYPE' | 'NOT_NUMERIC' | 'DIFFERENT_UNIT';

export type TrendFlagKind = 'LOW' | 'HIGH' | 'NORMAL';

/** What the Trend Report shows for one result of one parameter in one report. */
export interface TrendPointDecision {
  /** The system flag against this result's own saved range, or null (see `flagNote`). */
  flag: TrendFlagKind | null;
  flagNote: FlagNote | null;
  /** The technician's non-default choice, shown as a small tag. Never changes `flag`. */
  manual: 'HIGHLIGHT' | 'NOT_HIGHLIGHT' | null;
  /** The number to draw (a signed value is drawn at its bound), or null (see `plotNote`). */
  plot: { value: number; bound: SignedOperator | null } | null;
  plotNote: PlotNote | null;
}

/** The inputs of {@link decideTrendPoint}. */
export interface TrendPointInput {
  /** The parameter's result type (one value for the whole series). */
  resultType: ResultType | null;
  observed1: string | null;
  /** The unit saved with this result. */
  unit: string | null;
  flagOption: ResultFlagOption;
  /** The range saved with this result (`referenceRangeId`), or null when none or unreadable. */
  range: TrendRange | null;
  /** The unit of the opened report's result: every plotted point must be in this unit. */
  referenceUnit: string | null;
}

/**
 * Decide, for one saved result, what the Trend Report shows. All rules in one place:
 *
 *  - Only a QUANTITATIVE parameter is charted or flagged. Qualitative and semi-quantitative
 *    results stay in the table only (note `TEXT_TYPE`). A calculated parameter is quantitative too.
 *  - A plain number is flagged Low / High / Normal against ITS OWN saved range (`computeTrendFlag`),
 *    only when the range exists and its unit matches the result's unit (a range with no unit uses
 *    the result's unit). No conversion: a different unit gives no flag (`UNIT_MISMATCH`).
 *  - A signed value (`<0.5`, `>1000`) is never flagged (`SIGNED_VALUE`) but is charted at its bound.
 *  - Text inside a quantitative parameter is neither flagged nor charted.
 *  - A point is charted only when its unit equals the opened report's unit (`DIFFERENT_UNIT`),
 *    so values of different units are never drawn on one axis.
 *  - The technician's Highlight / Not Highlight is reported as a tag and never changes the flag.
 *  - A blank reading yields nothing: no flag, no plot, no note.
 *
 * @param input the saved result and its context
 * @returns the flag, the manual tag and the plot decision, each with its reason when absent
 */
export function decideTrendPoint(input: TrendPointInput): TrendPointDecision {
  const manual =
    input.flagOption === ResultFlagOption.HIGHLIGHT
      ? 'HIGHLIGHT'
      : input.flagOption === ResultFlagOption.NOT_HIGHLIGHT
        ? 'NOT_HIGHLIGHT'
        : null;
  const parsed = parseTrendValue(input.observed1);

  if (parsed.kind === 'EMPTY') {
    return { flag: null, flagNote: null, manual, plot: null, plotNote: null };
  }
  if (input.resultType !== ResultType.QUANTITATIVE) {
    return {
      flag: null,
      flagNote: 'TEXT_TYPE',
      manual,
      plot: null,
      plotNote: 'TEXT_TYPE',
    };
  }
  if (parsed.kind === 'OTHER') {
    return {
      flag: null,
      flagNote: 'NOT_A_NUMBER',
      manual,
      plot: null,
      plotNote: 'NOT_NUMERIC',
    };
  }

  const sameUnitAsOpened =
    normalizeUnit(input.unit) === normalizeUnit(input.referenceUnit);
  const plot = sameUnitAsOpened
    ? {
        value: parsed.value,
        bound: parsed.kind === 'SIGNED' ? parsed.operator : null,
      }
    : null;
  const plotNote: PlotNote | null = sameUnitAsOpened ? null : 'DIFFERENT_UNIT';

  if (parsed.kind === 'SIGNED') {
    return { flag: null, flagNote: 'SIGNED_VALUE', manual, plot, plotNote };
  }

  const { flag, flagNote } = systemFlag(
    input.observed1,
    input.unit,
    input.range,
  );
  return { flag, flagNote, manual, plot, plotNote };
}

function systemFlag(
  observed1: string | null,
  valueUnit: string | null,
  range: TrendRange | null,
): { flag: TrendFlagKind | null; flagNote: FlagNote | null } {
  if (!range || isContradictoryRange(range)) {
    return { flag: null, flagNote: 'NO_RANGE' };
  }
  if (normalizeUnit(valueUnit) !== effectiveRangeUnit(range, valueUnit)) {
    return { flag: null, flagNote: 'UNIT_MISMATCH' };
  }
  const flag = computeTrendFlag(observed1, {
    lowerLimit: range.lower,
    upperLimit: range.upper,
  });
  if (flag === null) return { flag: null, flagNote: 'NO_RANGE' };
  return {
    flag: flag === 'Low' ? 'LOW' : flag === 'High' ? 'HIGH' : 'NORMAL',
    flagNote: null,
  };
}

/**
 * Whether a point's saved range differs from the opened report's saved range: the limits or the
 * unit it is judged in. Ranges are compared by their numbers and unit, never by range id (ids are
 * recreated when Master Data is propagated, so equal ranges can carry different ids). Analyzer,
 * method, gender and age band are not compared: they matter only through the limits.
 * `false` when either range is missing: nothing can be said, and "—" is shown for the flag.
 *
 * @param point the point's saved range and the unit of its result
 * @param thisOrder the opened report's saved range and the unit of its result
 * @returns true when both ranges exist and differ
 */
export function rangeDiffersFromThisOrder(
  point: { range: TrendRange | null; unit: string | null },
  thisOrder: { range: TrendRange | null; unit: string | null },
): boolean {
  if (!point.range || !thisOrder.range) return false;
  return (
    point.range.lower !== thisOrder.range.lower ||
    point.range.upper !== thisOrder.range.upper ||
    effectiveRangeUnit(point.range, point.unit) !==
      effectiveRangeUnit(thisOrder.range, thisOrder.unit)
  );
}

/** The reference band drawn behind a parameter's chart. */
export interface TrendBand {
  lower: number | null;
  upper: number | null;
  /** The unit to print with the band (as stored, trimmed); null when none is known. */
  unit: string | null;
}

/** The band decision for one parameter. */
export interface TrendBandResult {
  band: TrendBand | null;
  note: 'NO_RANGE' | 'UNIT_MISMATCH' | null;
}

/**
 * The band of one parameter: the opened report's own saved range, drawn only when that range's
 * unit matches the unit of the opened result (and so of every plotted point). A missing range or a
 * unit mismatch gives no band and the reason. The band never follows the current Master Data
 * range: it is what was saved with this order, so band and flag always agree.
 *
 * @param thisOrder the opened report's saved range and the unit of its result
 * @returns the band, or null with the reason
 */
export function buildTrendBand(thisOrder: {
  range: TrendRange | null;
  unit: string | null;
}): TrendBandResult {
  if (!thisOrder.range || isContradictoryRange(thisOrder.range)) {
    return { band: null, note: 'NO_RANGE' };
  }
  if (
    normalizeUnit(thisOrder.unit) !==
    effectiveRangeUnit(thisOrder.range, thisOrder.unit)
  ) {
    return { band: null, note: 'UNIT_MISMATCH' };
  }
  const printed = (thisOrder.range.unit ?? thisOrder.unit ?? '').trim();
  return {
    band: {
      lower: thisOrder.range.lower,
      upper: thisOrder.range.upper,
      unit: printed === '' ? null : printed,
    },
    note: null,
  };
}

/** Where a report's column date came from. */
export type ColumnDateSource = 'COLLECTED' | 'ORDER_DATE';

/**
 * The date of a report's column: the earliest sample collection time of its samples, otherwise the
 * order date. (Same measuring day rule the age check uses.) The caller shows it in the business
 * time zone; this only picks the instant.
 *
 * @param sampleCollectedAts the collection times of the report's samples (nulls allowed)
 * @param orderDate the order's date
 * @returns the chosen instant and its source
 */
export function pickColumnDate(
  sampleCollectedAts: ReadonlyArray<Date | null | undefined>,
  orderDate: Date,
): { date: Date; source: ColumnDateSource } {
  let earliest: Date | null = null;
  for (const d of sampleCollectedAts) {
    if (!d || Number.isNaN(d.getTime())) continue;
    if (earliest === null || d.getTime() < earliest.getTime()) earliest = d;
  }
  return earliest
    ? { date: earliest, source: 'COLLECTED' }
    : { date: orderDate, source: 'ORDER_DATE' };
}

/** What the column order looks at. */
export interface TrendColumnKey {
  id: string;
  date: Date;
  approvedAt: Date | null;
}

/**
 * The column order, as a comparator for `Array.prototype.sort`: strict date order, newest first.
 * Reports with the same date: the later approval first (a report never approved sorts last), then
 * the report id, so the order is always the same.
 *
 * @param a one column
 * @param b another column
 * @returns negative when `a` goes first
 */
export function compareTrendColumns(
  a: TrendColumnKey,
  b: TrendColumnKey,
): number {
  const byDate = b.date.getTime() - a.date.getTime();
  if (byDate !== 0) return byDate;
  const aApproved = a.approvedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const bApproved = b.approvedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  if (aApproved !== bApproved) return aApproved < bApproved ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
