import { escapeHtml } from '../../pdf-report-template/services/pdf-document.util';

/**
 * Provisional Report versions (CR-04). A released version is an immutable numbered copy of what
 * the report printed AT THE MOMENT it was released. These helpers are pure: they build that copy
 * from a print context and put it back on a print context. Nothing here touches the database.
 * They add no "provisional" look to the print: the template shows that from the provisional tags
 * (`{is_provisional}`, `{provisional_released_at}`, ...), see `LabReportService.applyProvisionalToContext`.
 */

/** The text printed for a parameter of a released test that has no result yet (decision B8 Q4). */
export const RESULT_AWAITED_TEXT = 'Result awaited';

/** One printed results row, in the shape `buildPrintContext` produces. */
export type PrintRow = Record<string, unknown>;

/**
 * The header and content values a version keeps as released (resolved TEXT, never ids or
 * pointers into master data, so a later rename or edit cannot change a printed copy).
 */
export const VERSION_FROZEN_VARIABLES = [
  'test_name',
  'patient_name',
  'patient_salutation',
  'patient_age',
  'patient_gender',
  'referred_by',
  'referral_panel',
  'useful_for',
  'interpretation',
  'limitations',
  'remarks',
  'references',
  // Added after the first test round: these were still read live, so a reprint of an old update
  // could show a mobile number or a sample note changed after release.
  'patient_um_id',
  'patient_mobile',
  'patient_address1',
  'order_date',
  'order_date_time',
  'order_external_id',
  'external_order_id',
  'last_report_prepared_on',
  'sample_collected_date',
  'sample_received_date',
  'sample_name',
  'sample_type',
  'sample_source_label',
  'sample_note',
] as const;

/** The variables that carry the approving doctor's identity (never printed on a provisional paper). */
const SIGNATURE_VARIABLES = [
  'report_approved_by_name',
  'report_approved_by_designation',
  'report_approved_by_certifications',
  'report_approved_by_qualification',
  'report_approved_by_registration_no',
  'report_approved_by_signature',
] as const;

/**
 * A print context without any signatory: the signature block, the approver's name and signature
 * tags and the approver image. A provisional paper must never look signed, even when the report
 * still holds an earlier approval.
 *
 * @param ctx a print context
 * @returns a copy without signatories; the input is not changed
 */
export function withoutSignatures<
  T extends {
    variables?: Record<string, unknown>;
    images?: Record<string, string>;
    signatories?: unknown[];
  },
>(ctx: T): T {
  const variables: Record<string, unknown> = { ...ctx.variables };
  for (const k of SIGNATURE_VARIABLES) variables[k] = '';
  return {
    ...ctx,
    variables,
    images: { ...ctx.images, report_approved_by_signature: '' },
    signatories: [],
  };
}

/** What a version row stores in its `snapshot` JSON column. */
export interface ProvisionalVersionSnapshot {
  /** Shape version of this JSON, so a later release can still read old rows. */
  schema: 1;
  /** Resolved header and content text, by print variable name. */
  variables: Record<string, string>;
  /** Result rows exactly as they printed (marks, colours, units, ranges, notes, Overall Result). */
  results: PrintRow[];
}

/** A blank reading (nothing typed in either value field). */
function isBlankRow(row: PrintRow): boolean {
  const raw1 = typeof row.observed1_raw === 'string' ? row.observed1_raw : '';
  const raw2 = typeof row.observed2_raw === 'string' ? row.observed2_raw : '';
  return raw1.trim() === '' && raw2.trim() === '';
}

/** A row that says "Result awaited" in place of a reading. */
function awaitedRow(base: PrintRow): PrintRow {
  return {
    ...base,
    observed1: RESULT_AWAITED_TEXT,
    observed2: '',
    // The raw reading is what Latte templates test to decide whether a row has a result (`$row->value`):
    // left blank, a template that hides empty rows would hide every "Result awaited" row too.
    observed1_raw: RESULT_AWAITED_TEXT,
    observed2_raw: '',
    is_observed_1_abnormal: false,
    is_observed_2_abnormal: false,
  };
}

/**
 * Put "Result awaited" where a parameter of the released test has no reading: a row whose value
 * fields are blank, and a parameter that has no row at all (`missingParameters`, given in order
 * with their group). A whole test that is not ready never gets here: it keeps "Result pending".
 *
 * @param rows the printed result rows
 * @param missingParameters parameters of the test that have no result row yet
 * @returns new rows; the input is not changed
 */
export function markAwaitedResults(
  rows: PrintRow[],
  missingParameters: Array<{ name: string; group: string }> = [],
): PrintRow[] {
  const marked = rows.map((r) => (isBlankRow(r) ? awaitedRow(r) : r));
  for (const p of missingParameters) {
    marked.push(
      awaitedRow({
        parameter_name: p.name,
        unit: '',
        methodology: '',
        method_name: '',
        reference_display: '',
        group_name: p.group,
        result_note: '',
        overall_result: '',
      }),
    );
  }
  return marked;
}

/**
 * Copy what a print context shows into a version snapshot. Layout and signatures are not kept:
 * the template is chosen again at print time and the signatory only exists on the final report.
 *
 * @param variables the print context variables
 * @param results the printed result rows, already marked with "Result awaited" where needed
 */
export function buildVersionSnapshot(
  variables: Record<string, unknown> | undefined,
  results: PrintRow[],
): ProvisionalVersionSnapshot {
  const frozen: Record<string, string> = {};
  for (const key of VERSION_FROZEN_VARIABLES) {
    const v = variables?.[key];
    frozen[key] =
      typeof v === 'string'
        ? v
        : typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : '';
  }
  return {
    schema: 1,
    variables: frozen,
    // a deep copy, so nothing that still holds the live rows can change the stored copy
    results: JSON.parse(JSON.stringify(results)) as PrintRow[],
  };
}

/** Read a stored snapshot back; null when the JSON is not a snapshot this code understands. */
export function parseVersionSnapshot(
  json: unknown,
): ProvisionalVersionSnapshot | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as Partial<ProvisionalVersionSnapshot>;
  if (o.schema !== 1 || !o.variables || !Array.isArray(o.results)) return null;
  return o as ProvisionalVersionSnapshot;
}

/** The facts the printed marking needs about one released version. */
export interface ProvisionalMarkInput {
  versionNo: number;
  /** Release date and time, already formatted for the branch (tenant date and time format). */
  releasedAtText: string;
  releasedByName: string;
  note: string;
  nextUpdateText?: string | null;
}

/** "PROVISIONAL — Update #2 · Released 05 Dec 2026 10:30 by Dr A" */
export function provisionalStatusLine(m: ProvisionalMarkInput): string {
  return `PROVISIONAL — Update #${m.versionNo} · Released ${m.releasedAtText} by ${m.releasedByName}`;
}

/**
 * The sentence printed on a final report that replaces provisional ones:
 * "This final report supersedes provisional report(s) issued on 05 Dec 2026 10:30, 06 Dec 2026 09:00."
 *
 * @param issuedAtTexts release date-times of the superseded versions, oldest first
 * @returns the sentence, or '' when there is nothing superseded
 */
export function supersedesText(issuedAtTexts: string[]): string {
  if (issuedAtTexts.length === 0) return '';
  return `This final report supersedes provisional report(s) issued on ${issuedAtTexts.join(', ')}.`;
}

/** The "supersedes" sentence as a results row (first row of the final test's results). */
export function supersedesRow(text: string): PrintRow {
  return {
    parameter_name: '',
    observed1: `<i>${escapeHtml(text)}</i>`,
    observed2: '',
    unit: '',
    methodology: '',
    method_name: '',
    reference_display: '',
    group_name: '',
    result_note: '',
    overall_result: '',
  };
}

/** A lab test entry's "Allow Provisional Report" switch. */
type ProvisionalSwitch = { allowProvisionalReport: boolean } | null | undefined;

/** A price-list entry (branch copy of a test) with the link to the Master Data test it was copied from. */
export type ProvisionalEntrySource =
  | {
      sourceLabTestId?: string | null;
      allowProvisionalReport: boolean;
    }
  | null
  | undefined;

/**
 * The switch to use for one price-list entry: the one on the Master Data test it was copied from, so the
 * answer does not depend on which price list the order used or on whether the branch synced yet. The
 * entry's own copy is only the fallback when the Master Data test cannot be found (deleted, or no link).
 *
 * @param entry the entry the report works with
 * @param masterFlags Master Data switch by Master Data test id (only tests that were found)
 */
export function resolveEntrySwitch(
  entry: ProvisionalEntrySource,
  masterFlags: ReadonlyMap<string, boolean>,
): ProvisionalSwitch {
  if (!entry) return null;
  const master = entry.sourceLabTestId
    ? masterFlags.get(entry.sourceLabTestId)
    : undefined;
  return {
    allowProvisionalReport: master ?? entry.allowProvisionalReport,
  };
}

/**
 * The "Reported On" time of one test in the all-reports document. A test that has a live Provisional copy is
 * dated by that copy's release (the paper being printed is that version, and an older approval stamp can
 * survive Edit Report or Re-Run); otherwise the approval time, then the publish time. Templates that print a
 * test only when it has a Reported On date (the Latte all-reports template does) would otherwise drop every
 * provisional test from the document.
 *
 * @param p the report's stamps and, when it has a live released version, that version's release time
 * @returns the time to print, or null when the test is not finished and has no live provisional copy
 */
export function reportPreparedAt(p: {
  approvedAt?: Date | null;
  publishedAt?: Date | null;
  liveVersionReleasedAt?: Date | null;
}): Date | null {
  return p.liveVersionReleasedAt ?? p.approvedAt ?? p.publishedAt ?? null;
}

/**
 * Whether a report's test allows a Provisional Report: the switch of the entry the holding branch works
 * the test with (the performing entry once the report moved to another branch), else the panel member's
 * own test, else the order line's test. A panel report that has no member test never qualifies.
 *
 * @param p the entries the switch can come from, resolved by the caller
 */
export function provisionalAllowedFor(p: {
  performingEntry?: ProvisionalSwitch;
  /** The panel member's own test (when the report has a member test). */
  memberEntry?: ProvisionalSwitch;
  hasMemberTest: boolean;
  /** The order line is a panel. */
  isPanelLine: boolean;
  /** The order line's own test (a non-panel line). */
  lineEntry?: ProvisionalSwitch;
}): boolean {
  let entry: ProvisionalSwitch = p.performingEntry;
  if (!entry) {
    if (p.hasMemberTest) entry = p.memberEntry;
    else if (!p.isPanelLine) entry = p.lineEntry;
  }
  return entry?.allowProvisionalReport === true;
}
