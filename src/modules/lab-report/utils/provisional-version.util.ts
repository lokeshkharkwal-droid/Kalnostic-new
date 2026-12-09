import {
  PROVISIONAL_BANNER_TEXT,
  PROVISIONAL_DISCLAIMER_TEXT,
  escapeHtml,
} from '../../pdf-report-template/services/pdf-document.util';
import { observedValueHtml } from './print-value.util';

/**
 * Provisional Report versions (CR-04). A released version is an immutable numbered copy of what
 * the report printed AT THE MOMENT it was released. These helpers are pure: they build that copy
 * from a print context, put it back on a print context, and produce the rows that mark a print as
 * provisional. Nothing here touches the database.
 */

/** The text printed for a parameter of a released test that has no result yet (decision B8 Q4). */
export const RESULT_AWAITED_TEXT = 'Result awaited';

/** Red used by every provisional mark (status row, box, banner). */
export const PROVISIONAL_RED = '#c00000';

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
 * The first rows of a provisional test's results (precedent: the "Result pending" row): the red
 * "PROVISIONAL, NOT FINAL" box with the status line, "Next update expected" when given, and the
 * Provisional Note. The box sits in the test's own block, so a mixed document (final and
 * provisional tests together) still shows which test is provisional.
 *
 * @param m the version being printed
 * @returns rows to put in front of the test's results
 */
export function provisionalMarkingRows(m: ProvisionalMarkInput): PrintRow[] {
  const empty = {
    observed2: '',
    unit: '',
    methodology: '',
    method_name: '',
    reference_display: '',
    group_name: '',
    result_note: '',
    overall_result: '',
  };
  const rows: PrintRow[] = [
    {
      ...empty,
      parameter_name: 'PROVISIONAL, NOT FINAL',
      observed1: `<span style="display:block;border:2px solid ${PROVISIONAL_RED};color:${PROVISIONAL_RED};font-weight:bold;padding:3px 6px;text-align:left">${escapeHtml(provisionalStatusLine(m))}</span>`,
    },
  ];
  const next = (m.nextUpdateText ?? '').trim();
  if (next) {
    rows.push({
      ...empty,
      parameter_name: 'Next update expected',
      observed1: observedValueHtml(next),
    });
  }
  rows.push({
    ...empty,
    parameter_name: 'Provisional note',
    observed1: observedValueHtml(m.note),
  });
  return rows;
}

/** Diagonal light-grey "PROVISIONAL" tile, one tile is about one page high, so it repeats once per page. */
const PROVISIONAL_WATERMARK_URI = `url('data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='560' height='700'><text x='280' y='210' text-anchor='middle' font-family='Helvetica,Arial,sans-serif' font-size='84' font-weight='bold' fill='#000000' fill-opacity='0.07' transform='rotate(-30 280 210)'>PROVISIONAL</text></svg>`,
)
  .replace(/'/g, '%27')
  .replace(/\(/g, '%28')
  .replace(/\)/g, '%29')}')`;

/**
 * Put the page-level provisional marking (doc §10) around ONE provisional test's block, for an
 * all-reports document that prints each test in its own block (the Latte all-reports template). The
 * banner is a table header and the disclaimer a table footer, so both repeat on every page the block
 * runs over; the watermark is a tiled background of the block. Tests that are not provisional are not
 * wrapped, so their pages stay clean even in the same document. Sizes are explicit because the wrapper
 * sits inside a cell whose font size a template may set to 0.
 *
 * Provisional members of the same panel that sit next to each other share one page block: the first
 * carries the banner, the last carries the disclaimer, and each keeps its own watermark, so the page
 * does not show a stack of banners and disclaimers (see `provisionalBlockMarking`).
 *
 * @param blockHtml the test's rendered block (its `body_html`)
 * @param marking which of the banner and the disclaimer this block carries (both by default)
 * @returns the block inside the marking, or the same HTML when it is empty
 */
export function wrapProvisionalBlock(
  blockHtml: string,
  marking: ProvisionalBlockMarking = { banner: true, disclaimer: true },
): string {
  if (!blockHtml.trim()) return blockHtml;
  const text = `padding:0;font-family:Helvetica,Arial,sans-serif;font-size:8pt;line-height:1.25`;
  const banner = marking.banner
    ? `<thead><tr><td style="${text}"><div style="border:2px solid ${PROVISIONAL_RED};color:${PROVISIONAL_RED};font-weight:bold;text-align:center;padding:3px 6px;margin:0 0 4px 0;font-size:9pt;line-height:1.25">${escapeHtml(PROVISIONAL_BANNER_TEXT)}</div></td></tr></thead>`
    : '';
  const disclaimer = marking.disclaimer
    ? `<tfoot><tr><td style="${text}"><div style="color:${PROVISIONAL_RED};font-size:8pt;text-align:center;margin-top:4px">${escapeHtml(PROVISIONAL_DISCLAIMER_TEXT)}</div></td></tr></tfoot>`
    : '';
  return (
    `<table style="width:100%;border-collapse:collapse;table-layout:fixed" cellpadding="0" cellspacing="0">` +
    banner +
    `<tbody><tr><td style="padding:0;background:${PROVISIONAL_WATERMARK_URI} repeat-y center top;-webkit-print-color-adjust:exact;print-color-adjust:exact">${blockHtml}</td></tr></tbody>` +
    disclaimer +
    `</table>`
  );
}

/** Which of the banner and the disclaimer one provisional test block carries. */
export interface ProvisionalBlockMarking {
  banner: boolean;
  disclaimer: boolean;
}

/**
 * Decide, for every report of an all-reports document, which marks its provisional block carries. A
 * template (the Latte all-reports one) keeps consecutive members of the same lab panel on one page, so
 * when provisional members follow each other inside one panel only the first gets the banner and only
 * the last gets the disclaimer. Reports the template will not print (no Reported On date) are skipped
 * when looking for neighbours, because the template does the same.
 *
 * @param items one entry per report, in print order; `panelKey` is '' for a test outside a panel
 * @returns one marking per report (the value of a report that is not provisional is not used)
 */
export function provisionalBlockMarking(
  items: ReadonlyArray<{
    printable: boolean;
    provisional: boolean;
    panelKey: string;
  }>,
): ProvisionalBlockMarking[] {
  const out: ProvisionalBlockMarking[] = items.map(() => ({
    banner: true,
    disclaimer: true,
  }));
  const printed = items
    .map((item, index) => ({ item, index }))
    .filter((p) => p.item.printable);
  const sameGroup = (
    a: (typeof items)[number] | undefined,
    b: (typeof items)[number] | undefined,
  ): boolean =>
    !!a &&
    !!b &&
    a.provisional &&
    b.provisional &&
    a.panelKey !== '' &&
    a.panelKey === b.panelKey;
  printed.forEach((cur, k) => {
    out[cur.index] = {
      banner: !sameGroup(printed[k - 1]?.item, cur.item),
      disclaimer: !sameGroup(cur.item, printed[k + 1]?.item),
    };
  });
  return out;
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
