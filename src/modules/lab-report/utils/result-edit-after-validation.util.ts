import { Prisma, ResultValueSource } from '@prisma/client';

/**
 * The Audit Trail line for a result changed on a report that was ALREADY validated (it was reopened with Edit
 * Report and saved again). Validating used to be the last time anyone could say what the report showed: a typed
 * value changed after validation was simply overwritten, so "the report said 9.0" could no longer be proven. Each
 * changed parameter now leaves one entry in the report's history (`lab_report_history.notes`, no new table or
 * column): who (the entry's actor), when (the entry's time), the value before and the value after.
 *
 * An analyzer value the technician overwrote already has its own entry (`describeAnalyzerOverwrite`); those
 * parameters are skipped here so nothing is written twice.
 */

/** The history action of these entries. */
export const RESULT_EDITED_AFTER_VALIDATION_ACTION =
  'RESULT_EDITED_AFTER_VALIDATION';

/** The reading fields that decide what a report SAYS: the value, its unit, the range text and the method. */
export const AUDITED_READING_SELECT = {
  resultParamId: true,
  observed1: true,
  observed2: true,
  unit: true,
  methodology: true,
  referenceDisplay: true,
  source: true,
} satisfies Prisma.LabReportResultValueSelect;

export interface AuditedReading {
  resultParamId: string;
  observed1: string | null;
  observed2: string | null;
  unit: string | null;
  methodology: string | null;
  referenceDisplay: string | null;
  source: ResultValueSource;
}

const text = (s: string | null | undefined): string => (s ?? '').trim();

/** `9.0 g/dL`, `9.0 / 9.2 g/dL`, `(empty)`: the value as the Audit Trail writes it. */
function show(r: Pick<AuditedReading, 'observed1' | 'observed2' | 'unit'>) {
  return [
    text(r.observed1) || '(empty)',
    text(r.observed2) ? `/ ${text(r.observed2)}` : '',
    text(r.unit),
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * The reading fields that decide how a result PRINTS (its look is frozen in `print_snapshot` at Validate): the value, the
 * technician's Default / Highlight / Not Highlight choice and the range it is judged against. Used by "Update Results" to
 * find the readings whose frozen look no longer fits.
 */
export const PRINT_READING_SELECT = {
  id: true,
  resultParamId: true,
  observed1: true,
  observed2: true,
  unit: true,
  flagOption: true,
  highlightLogic: true,
  referenceRangeId: true,
} satisfies Prisma.LabReportResultValueSelect;

export interface PrintReading {
  id: string;
  resultParamId: string;
  observed1: string | null;
  observed2: string | null;
  unit: string | null;
  flagOption: string;
  highlightLogic: string | null;
  referenceRangeId: string | null;
}

/**
 * The readings whose frozen print look must be re-worked after a correction: a reading whose value, unit, print choice
 * or range changed, and a reading that did not exist before. A reading left alone keeps the look it was frozen with, so a
 * correction never silently restyles a result nobody touched.
 *
 * @param before the report's live readings before the correction
 * @param after the report's live readings after the correction (calculated values already re-derived)
 * @returns the ids of the `after` readings that need a new snapshot
 */
export function readingsNeedingNewSnapshot(
  before: readonly PrintReading[],
  after: readonly PrintReading[],
): string[] {
  const beforeById = new Map(before.map((r) => [r.resultParamId, r]));
  const ids: string[] = [];
  for (const now of after) {
    const was = beforeById.get(now.resultParamId);
    const changed =
      !was ||
      was.id !== now.id ||
      text(was.observed1) !== text(now.observed1) ||
      text(was.observed2) !== text(now.observed2) ||
      text(was.unit) !== text(now.unit) ||
      was.flagOption !== now.flagOption ||
      (was.highlightLogic ?? '') !== (now.highlightLogic ?? '') ||
      text(was.referenceRangeId) !== text(now.referenceRangeId);
    if (changed) ids.push(now.id);
  }
  return ids;
}

/** `Default`, `Highlight (BOLD_RED)`, `Not Highlight`: a print choice as the Audit Trail writes it. */
function showPrintChoice(
  r: Pick<PrintReading, 'flagOption' | 'highlightLogic'>,
) {
  if (r.flagOption === 'HIGHLIGHT') {
    return r.highlightLogic ? `Highlight (${r.highlightLogic})` : 'Highlight';
  }
  return r.flagOption === 'NOT_HIGHLIGHT' ? 'Not Highlight' : 'Default';
}

/**
 * The Audit Trail lines for a changed Default / Highlight / Not Highlight choice of a correction (one per parameter).
 * The value itself is covered by {@link collectEditsAfterValidation}.
 *
 * @param before the live readings before the correction
 * @param after the live readings after the correction
 * @param nameOf the parameter's printed name
 * @param versionNo the version being corrected
 */
export function collectPrintChoiceChanges(
  before: readonly PrintReading[],
  after: readonly PrintReading[],
  nameOf: (resultParamId: string) => string,
  versionNo: number,
): string[] {
  const beforeById = new Map(before.map((r) => [r.resultParamId, r]));
  const lines: string[] = [];
  for (const now of after) {
    const was = beforeById.get(now.resultParamId);
    if (!was) continue;
    if (
      was.flagOption === now.flagOption &&
      (was.highlightLogic ?? '') === (now.highlightLogic ?? '')
    ) {
      continue;
    }
    lines.push(
      `Print choice corrected on v${versionNo} (Update Results) — ${nameOf(now.resultParamId)}: ${showPrintChoice(was)} → ${showPrintChoice(now)}`,
    );
  }
  return lines;
}

/**
 * The Audit Trail line for a parameter Note or Overall Result changed by a correction. The old and the new text are
 * both written (shortened to 200 characters each), so the history can say what the report said before.
 *
 * @param kind which text changed
 * @param name the parameter's printed name
 * @param versionNo the version being corrected
 * @param oldText the text before (null/empty = none)
 * @param newText the text after (empty = cleared)
 */
export function describeTextCorrection(
  kind: 'Note' | 'Overall Result',
  name: string,
  versionNo: number,
  oldText: string | null | undefined,
  newText: string,
): string {
  const short = (t: string) => {
    const plain = t
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) return '(none)';
    return plain.length > 200 ? `${plain.slice(0, 200)}…` : plain;
  };
  return `${kind} corrected on v${versionNo} (Update Results) — ${name}: ${short(oldText ?? '')} → ${short(newText)}`;
}

/** One parameter whose reading changed (or got its first value) between two snapshots of a report's readings. */
export interface ReadingChange {
  resultParamId: string;
  /** `changed`: it had a reading and it differs; `added`: it had none and now has a value. */
  kind: 'changed' | 'added';
  before: AuditedReading | null;
  after: AuditedReading;
  valueChanged: boolean;
  referenceChanged: boolean;
  methodChanged: boolean;
}

/**
 * Which parameters changed between two snapshots of a report's readings: the value, unit, reference text or method of a reading
 * that existed, or the first value of one that did not. Nothing for a parameter left alone (spaces around a value and null vs
 * empty are not changes), and nothing for an empty row that was merely created.
 *
 * @param before the report's live readings before the write
 * @param after the report's live readings after the write (calculated parameters already re-derived)
 * @param skipParamIds parameters that already have their own entry (written there, never twice)
 * @returns the changes, in the order of `after`
 */
export function diffReadings(
  before: readonly AuditedReading[],
  after: readonly AuditedReading[],
  skipParamIds: ReadonlySet<string> = new Set(),
): ReadingChange[] {
  const beforeById = new Map(before.map((r) => [r.resultParamId, r]));
  const changes: ReadingChange[] = [];
  for (const now of after) {
    if (skipParamIds.has(now.resultParamId)) continue;
    const was = beforeById.get(now.resultParamId);
    if (!was) {
      if (!text(now.observed1) && !text(now.observed2)) continue;
      changes.push({
        resultParamId: now.resultParamId,
        kind: 'added',
        before: null,
        after: now,
        valueChanged: true,
        referenceChanged: false,
        methodChanged: false,
      });
      continue;
    }
    const valueChanged =
      text(was.observed1) !== text(now.observed1) ||
      text(was.observed2) !== text(now.observed2) ||
      text(was.unit) !== text(now.unit);
    const referenceChanged =
      text(was.referenceDisplay) !== text(now.referenceDisplay);
    const methodChanged = text(was.methodology) !== text(now.methodology);
    if (!valueChanged && !referenceChanged && !methodChanged) continue;
    changes.push({
      resultParamId: now.resultParamId,
      kind: 'changed',
      before: was,
      after: now,
      valueChanged,
      referenceChanged,
      methodChanged,
    });
  }
  return changes;
}

/** The two opening phrases of an audit line: a value that changed, and a value that was entered for the first time. */
export interface EditWording {
  edited: string;
  added: string;
}

/** The wording of an edit on a report that was validated before (the default). */
export const AFTER_VALIDATION_WORDING: EditWording = {
  edited: 'Result edited after validation',
  added: 'Result added after validation',
};

/** The history action of a correction made with "Update Results" on a Provisionally Approved report (CR-04 v4.0). */
export const PROVISIONAL_VERSION_UPDATED_ACTION = 'PROVISIONAL_VERSION_UPDATED';

/**
 * The wording of a correction to the CURRENT provisional version, which names the version so the history says which
 * released copy was corrected (there is no new version, so the number is the only way to tell).
 *
 * @param versionNo the version being corrected (1, 2, ...)
 */
export function provisionalCorrectionWording(versionNo: number): EditWording {
  return {
    edited: `Result corrected on v${versionNo} (Update Results)`,
    added: `Result added on v${versionNo} (Update Results)`,
  };
}

/**
 * Compare a report's readings before and after a technician's Save and write one Audit Trail line per parameter whose value,
 * unit, range text or method changed, or that got its first value. Nothing for a parameter left alone, and nothing for an empty
 * row that was merely created.
 *
 * @param before the report's live readings before the Save
 * @param after the report's live readings after the Save (calculated parameters already re-derived)
 * @param nameOf the parameter's printed name
 * @param skipParamIds parameters that already have their own entry (an analyzer value the technician overwrote)
 * @returns the lines to write, in the order of `after`
 */
export function collectEditsAfterValidation(
  before: readonly AuditedReading[],
  after: readonly AuditedReading[],
  nameOf: (resultParamId: string) => string,
  skipParamIds: ReadonlySet<string> = new Set(),
  wording: EditWording = AFTER_VALIDATION_WORDING,
): string[] {
  return diffReadings(before, after, skipParamIds).map((c) => {
    const name = nameOf(c.resultParamId);
    if (c.kind === 'added' || !c.before) {
      return `${wording.added} — ${name}: ${show(c.after)}`;
    }
    const was = c.before;
    const now = c.after;
    const parts = [
      c.valueChanged ? `${show(was)} → ${show(now)}` : `${show(was)} kept`,
    ];
    if (c.referenceChanged) {
      parts.push(
        `reference ${text(was.referenceDisplay) || '(none)'} → ${text(now.referenceDisplay) || '(none)'}`,
      );
    }
    if (c.methodChanged) {
      parts.push(
        `method ${text(was.methodology) || '(none)'} → ${text(now.methodology) || '(none)'}`,
      );
    }
    const recalculated =
      c.valueChanged && now.source === ResultValueSource.CALCULATED
        ? ' (recalculated)'
        : '';
    return `${wording.edited} — ${name}: ${parts.join('; ')}${recalculated}`;
  });
}

/** The history action of an analyzer-written change to a report that had been validated (never a technician edit). */
export const ANALYZER_RESULT_CHANGED_AFTER_VALIDATION_ACTION =
  'ANALYZER_RESULT_CHANGED_AFTER_VALIDATION';

/**
 * The Audit Trail line for one result an ANALYZER changed on a report that was already validated (reopened with Edit Report).
 * Always says it is the analyzer's doing, names the analyzer and when it sent the value, and separates the two kinds:
 *  - a value the analyzer sent itself ("Result changed by analyzer ...");
 *  - a CALCULATED value that moved because an analyzer input changed ("Calculated result changed ...").
 *
 * @param change the changed parameter (from {@link diffReadings})
 * @param parameterName the parameter's printed name
 * @param analyzer the analyzer's name and the moment it sent the value, already written for people
 * @returns the line for `lab_report_history.notes`
 */
export function describeAnalyzerChangeAfterValidation(
  change: ReadingChange,
  parameterName: string,
  analyzer: { name: string; sentAt: string },
): string {
  const calculated = change.after.source === ResultValueSource.CALCULATED;
  const by = calculated
    ? `(recalculated after analyzer input: ${analyzer.name}, sent ${analyzer.sentAt})`
    : `(analyzer: ${analyzer.name}, sent ${analyzer.sentAt})`;
  // "Result changed by analyzer after validation" / "Calculated result changed after validation"
  const subject = calculated ? 'Calculated result' : 'Result';
  const who = calculated ? '' : ' by analyzer';
  if (change.kind === 'added' || !change.before) {
    return `${subject} added${who} after validation — ${parameterName}: ${show(change.after)} ${by}`;
  }
  return `${subject} changed${who} after validation — ${parameterName}: ${show(change.before)} → ${show(change.after)} ${by}`;
}

/** How a note names the reset that cleared the results (the heading of the note). */
export const RESULTS_CLEARED_BY_RERUN = 'Results cleared by Re-run';
export const RESULTS_CLEARED_FOR_REPEAT = 'Results cleared for the repeat';

/**
 * The Audit Trail note for the results a reset clears. A Re-run, a Repeat, a sample returned to its origin branch and a
 * "Re-run with a fresh sample" all reset the report to Pending and soft-deleted every reading; without this note the history
 * said only that it happened, and what the report had said before could no longer be shown. One note lists every reading that
 * had a value: its printed name and the value as it was. (The soft-deleted rows stay in the database; this makes the old
 * values readable in the Audit Trail.)
 *
 * @param readings the report's live readings just before the reset clears them
 * @param nameOf the parameter's printed name
 * @param heading how the note starts (which reset it was)
 * @returns the note, or undefined when no reading had a value (nothing to keep)
 */
export function describeResultsClearedByRerun(
  readings: readonly AuditedReading[],
  nameOf: (resultParamId: string) => string,
  heading: string = RESULTS_CLEARED_BY_RERUN,
): string | undefined {
  const parts = readings
    .filter((r) => text(r.observed1) || text(r.observed2))
    .map((r) => `${nameOf(r.resultParamId)}: ${show(r)}`);
  if (parts.length === 0) return undefined;
  return `${heading} — ${parts.join('; ')}`;
}
