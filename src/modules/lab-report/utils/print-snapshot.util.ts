import {
  AbnormalFlag,
  LabReportFreezeSource,
  ParameterType,
  ResultFlagOption,
  ResultType,
} from '@prisma/client';
import { PrintStyleDecision, resolvePrintStyle } from './reference-range.util';

/**
 * The frozen print decision of one reading ("old reports must not change", manager decision 2026-11-22).
 *
 * Written by the shared freeze (`report-freeze.util.ts`) into `LabReportResultValue.printSnapshot` at the
 * two moments a report becomes printable: `validate()`, and a Provisional release from Validation Pending
 * (which validates the report on the way). A Provisional release from Result Done keeps what is there.
 * Read by the print only while the report is printable.
 * It holds what Master Data could otherwise change under a finished report:
 *  - how Observed 1 and Observed 2 print (style, High/Low word, system-flagged-abnormal tag), and
 *  - the parameter's name, group, order, result type and configured note.
 * It stores the style NAME, never CSS, so a later palette change still applies (an old manual
 * highlight reprints in today's colours). Unit, method, reference text, the observed text and the
 * reference-range row are already saved with the reading itself and need no copy.
 *
 * The JSON is versioned so the shape can grow; a reader refuses what it does not recognise and the
 * print then falls back to the live rules (with a log line) instead of printing garbage.
 *
 * W2: version 1 grew four OPTIONAL fields (`src`, `at`, `code`, `ptype`). The version number did NOT change,
 * on purpose: the reader below rebuilds the snapshot from the fields it knows, so an older application
 * version keeps reading new snapshots (it ignores the extras), and new code reads old snapshots (the extras
 * are simply absent). A snapshot without `src` means "origin unknown", never "genuine". The new fields are
 * not back-filled into reports validated earlier.
 */
export const PRINT_SNAPSHOT_VERSION = 1;

/** How one observed value prints. Same shape as the decision `resolvePrintStyle` returns. */
export type PrintMark = PrintStyleDecision;

export interface ResultPrintSnapshot {
  v: typeof PRINT_SNAPSHOT_VERSION;
  /** Observed 1 and Observed 2 are decided separately (a number and a text can differ). */
  o1: PrintMark;
  o2: PrintMark;
  /** Parameter fields frozen with the decision. */
  name: string;
  group: string;
  order: number;
  type: ResultType | null;
  /** The configured (catalogue) Note at validate time, raw text; the technician's own note still wins live. */
  note: string | null;
  /** W2, optional: what froze it (a Validate, or a Provisional release from Validation Pending). */
  src?: LabReportFreezeSource;
  /** W2, optional: when it was frozen (ISO 8601, UTC). */
  at?: string;
  /** W2, optional: the parameter's code at validate time (identity for history, not for display). */
  code?: string;
  /** W2, optional: the parameter's type (Measured, Calculated, ...) at validate time. */
  ptype?: ParameterType;
}

/** The parameter fields the snapshot reads. */
export interface SnapshotParam {
  parameterName: string;
  groupName: string | null;
  sortOrder: number;
  resultType: ResultType | null;
  abnormalFlagLogic: AbnormalFlag | null;
  notes: string | null;
  /** Optional: written into the snapshot as `code` when present. */
  parameterCode?: string | null;
  /** Optional: written into the snapshot as `ptype` when present. */
  parameterType?: ParameterType | null;
}

/** Where and when a snapshot was taken (W2). */
export interface SnapshotProvenance {
  src: LabReportFreezeSource;
  at: Date;
}

/** The reading fields the snapshot reads. */
export interface SnapshotValue {
  observed1: string | null;
  observed2: string | null;
  flagOption: ResultFlagOption;
  highlightLogic: AbnormalFlag | null;
}

/**
 * Freeze one reading, using the SAME decision function the print uses, so a snapshot taken now
 * prints exactly what a live print would right now.
 *
 * @param param the parameter as it is at validate time
 * @param value the saved reading
 * @param range the reference range pinned on the reading (limits only), if any
 * @param provenance what froze it and when (W2); omitted by old callers, the snapshot then carries no `src` / `at`
 * @returns the snapshot to store
 */
export function buildResultPrintSnapshot(
  param: SnapshotParam,
  value: SnapshotValue,
  range: { lowerLimit: unknown; upperLimit: unknown } | undefined,
  provenance?: SnapshotProvenance,
): ResultPrintSnapshot {
  const decide = (observed: string | null): PrintMark =>
    resolvePrintStyle({
      resultType: param.resultType,
      paramStyle: param.abnormalFlagLogic,
      flagOption: value.flagOption,
      selectedStyle: value.highlightLogic,
      observed,
      range,
    });
  return {
    v: PRINT_SNAPSHOT_VERSION,
    o1: decide(value.observed1),
    o2: decide(value.observed2),
    name: param.parameterName,
    group: param.groupName ?? '',
    order: param.sortOrder,
    type: param.resultType,
    note: param.notes,
    ...(provenance
      ? { src: provenance.src, at: provenance.at.toISOString() }
      : {}),
    ...(param.parameterCode != null ? { code: param.parameterCode } : {}),
    ...(param.parameterType != null ? { ptype: param.parameterType } : {}),
  };
}

const STYLES = new Set<string>(Object.values(AbnormalFlag));
const TYPES = new Set<string>(Object.values(ResultType));
const SOURCES = new Set<string>(Object.values(LabReportFreezeSource));
const PARAMETER_TYPES = new Set<string>(Object.values(ParameterType));

function parseMark(raw: unknown): PrintMark | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const style = m.style;
  if (style !== null && !(typeof style === 'string' && STYLES.has(style)))
    return null;
  const label = m.label;
  if (label !== null && label !== 'Low' && label !== 'High') return null;
  if (typeof m.abnormal !== 'boolean') return null;
  return {
    style: style as AbnormalFlag | null,
    label,
    abnormal: m.abnormal,
  };
}

/**
 * Read a stored snapshot back, strictly. Anything that is not exactly a version-1 snapshot is
 * rejected (null), never half-trusted.
 *
 * @param json the raw `printSnapshot` column value
 * @returns the snapshot, or null when there is none or it is not a valid one
 */
export function parseResultPrintSnapshot(
  json: unknown,
): ResultPrintSnapshot | null {
  if (typeof json !== 'object' || json === null || Array.isArray(json))
    return null;
  const s = json as Record<string, unknown>;
  if (s.v !== PRINT_SNAPSHOT_VERSION) return null;
  const o1 = parseMark(s.o1);
  const o2 = parseMark(s.o2);
  if (!o1 || !o2) return null;
  if (typeof s.name !== 'string' || typeof s.group !== 'string') return null;
  if (typeof s.order !== 'number' || !Number.isFinite(s.order)) return null;
  const type = s.type;
  if (type !== null && !(typeof type === 'string' && TYPES.has(type)))
    return null;
  if (s.note !== null && typeof s.note !== 'string') return null;
  const base: ResultPrintSnapshot = {
    v: PRINT_SNAPSHOT_VERSION,
    o1,
    o2,
    name: s.name,
    group: s.group,
    order: s.order,
    type: type as ResultType | null,
    note: s.note,
  };
  // W2 fields are OPTIONAL and read leniently: a missing or unrecognised value is dropped (the snapshot stays valid),
  // so an old snapshot, or one with a field a future version adds, still prints.
  if (typeof s.src === 'string' && SOURCES.has(s.src))
    base.src = s.src as LabReportFreezeSource;
  if (typeof s.at === 'string' && !Number.isNaN(Date.parse(s.at)))
    base.at = s.at;
  if (typeof s.code === 'string') base.code = s.code;
  if (typeof s.ptype === 'string' && PARAMETER_TYPES.has(s.ptype))
    base.ptype = s.ptype as ParameterType;
  return base;
}
