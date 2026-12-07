/**
 * Order Envelope Print (`order_envelope_print`) — the per-test rows an envelope
 * can list, and the tags derived from the rows the user selected.
 *
 * Pure functions (no DB): `OrderService` loads the order's items, the panels'
 * member tests and each test's name / display name / AKA, then hands them here.
 * The same rows feed both the Envelope Print popup (`GET /orders/:id/envelope-tests`)
 * and the print itself, so what the user ticks is exactly what prints.
 */

/** One selectable/printable test of an order. */
export interface EnvelopeTestRow {
  /**
   * Stable selection key: the order item id for a test/direct line (or a panel
   * with no member tests), `<orderItemId>:<branchLabTestId>` for a panel member.
   */
  key: string;
  /** The order item this test belongs to. */
  orderItemId: string;
  /** The `BranchLabTest` id; null for a direct (free-text) line or a member-less panel. */
  branchLabTestId: string | null;
  /** Lab test name (`BranchLabTest.testName`, or the direct line's text). */
  testName: string;
  /** Lab test display name; '' when not set (no fallback, by user decision). */
  displayName: string;
  /** Lab test AKA name; '' when not set. */
  akaName: string;
  /** Name of the panel this test was ordered through; '' for a standalone test. */
  panelName: string;
}

/** Name / display name / AKA of a `BranchLabTest`. */
export interface EnvelopeTestInfo {
  testName: string;
  testDisplayName: string | null;
  aka: string | null;
}

/** The order item fields the envelope rows are built from. */
export interface EnvelopeOrderItem {
  id: string;
  direct: string | null;
  selectedMemberBranchLabTestIds?: string[];
  branchLabTest: { id: string; isBillOnlyTest?: boolean } | null;
  branchLabPanel: {
    id: string;
    panelName: string;
    isBillOnlyTest?: boolean;
  } | null;
}

/** Trimmed text, or '' for null/undefined/blank. */
function clean(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/**
 * Build the envelope rows of an order, in item order (a panel's members in the
 * panel's own order).
 *  - Bill-only tests/panels are skipped: they never enter the lab workflow (the
 *    same rule as the Order Console's item column, `orderItemNames`).
 *  - A test line is one row; a direct line is one row carrying only its name.
 *  - A panel line is one row per member test that was actually ordered
 *    (`selectedMemberBranchLabTestIds`, empty = all members), each tagged with the
 *    panel's name. A panel whose members can't be resolved is one row named after
 *    the panel, so it can still be selected and printed.
 * @param items the order's active items
 * @param membersByPanel each panel's member `BranchLabTest` ids in sort order
 * @param testInfoById name / display name / AKA by `BranchLabTest` id
 */
export function buildEnvelopeTestRows(
  items: EnvelopeOrderItem[],
  membersByPanel: Map<string, string[]>,
  testInfoById: Map<string, EnvelopeTestInfo>,
): EnvelopeTestRow[] {
  const rows: EnvelopeTestRow[] = [];
  for (const item of items) {
    const test = item.branchLabTest;
    const panel = item.branchLabPanel;
    if (test?.isBillOnlyTest || panel?.isBillOnlyTest) continue;

    if (panel) {
      const panelName = clean(panel.panelName);
      const selected = item.selectedMemberBranchLabTestIds ?? [];
      const memberIds = (membersByPanel.get(panel.id) ?? []).filter(
        (id) =>
          testInfoById.has(id) &&
          (selected.length === 0 || selected.includes(id)),
      );
      if (memberIds.length === 0) {
        rows.push({
          key: item.id,
          orderItemId: item.id,
          branchLabTestId: null,
          testName: panelName,
          displayName: '',
          akaName: '',
          panelName,
        });
        continue;
      }
      for (const memberId of memberIds) {
        const info = testInfoById.get(memberId)!;
        rows.push({
          key: `${item.id}:${memberId}`,
          orderItemId: item.id,
          branchLabTestId: memberId,
          testName: clean(info.testName),
          displayName: clean(info.testDisplayName),
          akaName: clean(info.aka),
          panelName,
        });
      }
      continue;
    }

    if (test) {
      const info = testInfoById.get(test.id);
      rows.push({
        key: item.id,
        orderItemId: item.id,
        branchLabTestId: test.id,
        testName: clean(info?.testName),
        displayName: clean(info?.testDisplayName),
        akaName: clean(info?.aka),
        panelName: '',
      });
      continue;
    }

    const direct = clean(item.direct);
    if (direct) {
      rows.push({
        key: item.id,
        orderItemId: item.id,
        branchLabTestId: null,
        testName: direct,
        displayName: '',
        akaName: '',
        panelName: '',
      });
    }
  }
  return rows;
}

/**
 * The rows to print: those whose `key` is in `keys`, in row order. With no
 * `keys` (the caller didn't narrow the selection) every row is printed.
 */
export function selectEnvelopeRows(
  rows: EnvelopeTestRow[],
  keys?: string[],
): EnvelopeTestRow[] {
  if (!keys) return rows;
  const wanted = new Set(keys);
  return rows.filter((r) => wanted.has(r.key));
}

/** Distinct non-empty values in first-seen order, joined with ", ". */
function joinDistinct(values: string[]): string {
  return [...new Set(values.filter((v) => v !== ''))].join(', ');
}

/**
 * Order-level test tags — what `{lab_test_name}` & co. print OUTSIDE the body's
 * `{{#each tests}}` loop: the selected tests' values comma-joined, without
 * repeats or blanks (e.g. `{lab_panel_name}` → "Panel Test1, Panel Test2").
 * Inside the loop each row's own value wins (row fields resolve first).
 */
export function envelopeTestVariables(
  rows: EnvelopeTestRow[],
): Record<string, string> {
  const panels = envelopePanelGroups(rows);
  return {
    lab_test_name: joinDistinct(rows.map((r) => r.testName)),
    lab_test_display_name: joinDistinct(rows.map((r) => r.displayName)),
    lab_test_aka_name: joinDistinct(rows.map((r) => r.akaName)),
    lab_panel_name: joinDistinct(rows.map((r) => r.panelName)),
    lab_panel_tests: panels.map(panelLine).join('; '),
    lab_panel_test_names: joinDistinct(panels.flatMap((p) => p.testNames)),
  };
}

/** One selected panel with the names of its selected member tests. */
interface EnvelopePanelGroup {
  panelName: string;
  testNames: string[];
}

/**
 * The selected rows grouped by the panel they were ordered through (one group
 * per panel order item, in row order), each with its selected member tests'
 * names without repeats. Standalone tests and direct lines belong to no panel
 * and are left out. A panel whose members are unknown has no test names.
 */
function envelopePanelGroups(rows: EnvelopeTestRow[]): EnvelopePanelGroup[] {
  const groups = new Map<string, EnvelopePanelGroup>();
  for (const r of rows) {
    if (!r.panelName) continue;
    let group = groups.get(r.orderItemId);
    if (!group) {
      group = { panelName: r.panelName, testNames: [] };
      groups.set(r.orderItemId, group);
    }
    // A member-less panel's single row carries the panel's own name, not a test.
    if (
      r.branchLabTestId &&
      r.testName &&
      !group.testNames.includes(r.testName)
    ) {
      group.testNames.push(r.testName);
    }
  }
  return [...groups.values()];
}

/** "Panel Name : Test1, Test2" — just the panel name when it has no member tests. */
function panelLine(group: EnvelopePanelGroup): string {
  return group.testNames.length > 0
    ? `${group.panelName} : ${group.testNames.join(', ')}`
    : group.panelName;
}

/**
 * One `sections.panels` row per selected panel, for `{{#each panels}}`:
 * `sr_no`, `lab_panel_name`, `lab_panel_test_names` ("Test1, Test2") and
 * `lab_panel_tests` ("Panel Name : Test1, Test2").
 */
export function envelopePanelSectionRows(
  rows: EnvelopeTestRow[],
): Array<Record<string, unknown>> {
  return envelopePanelGroups(rows).map((group, i) => ({
    sr_no: i + 1,
    lab_panel_name: group.panelName,
    lab_panel_test_names: group.testNames.join(', '),
    lab_panel_tests: panelLine(group),
  }));
}

/** One `sections.tests` row per selected test, for `{{#each tests}}`. */
export function envelopeTestSectionRows(
  rows: EnvelopeTestRow[],
): Array<Record<string, unknown>> {
  return rows.map((r, i) => ({
    sr_no: i + 1,
    lab_test_name: r.testName,
    lab_test_display_name: r.displayName,
    lab_test_aka_name: r.akaName,
    lab_panel_name: r.panelName,
  }));
}

/**
 * The patient's full postal address — address line 1, line 2, area, city,
 * state and pincode, blanks skipped, joined with ", ". '' when none is set.
 */
export function formatPatientAddress(p: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  area?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
}): string {
  return [p.addressLine1, p.addressLine2, p.area, p.city, p.state, p.pincode]
    .map(clean)
    .filter((v) => v !== '')
    .join(', ');
}
