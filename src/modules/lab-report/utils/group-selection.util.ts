/**
 * The group tick box (CR-04 v4.0): which result groups print.
 *
 * A group is the free-text `groupName` of a parameter. The technician can untick a group on a report: it keeps its values but is
 * left off every printed copy, provisional and final. A ticked group that holds no value prints nothing either. A parameter
 * without a group is not affected. A parameter's Note and Overall Result are fields of its printed row, so they follow its group.
 *
 * These are pure functions over the printed rows (`group_name`, `observed1_raw`, `observed2_raw`), so the same rule applies on
 * every print path.
 */

/** The most groups and the longest group name one report can carry; far above any real test. */
export const MAX_UNPRINTED_GROUPS = 200;
/** Same as the longest group name Master Data accepts (`LabTestResultParamDto.groupName`), so any real group can be unticked. */
export const MAX_GROUP_NAME_LENGTH = 255;

/**
 * The unticked groups that match none of the group names the report prints under: the group was renamed or removed in Master Data
 * after it was unticked (the choice is stored as the group's text). Such a tick hides nothing, so the group it was meant for would
 * print again without anyone noticing.
 *
 * @param unprintedGroups the groups the technician unticked
 * @param printedNames the group name each parameter of the report prints under (the frozen name once validated, otherwise the live one)
 * @returns the unmatched names, trimmed and without repeats, in the order stored
 */
export function staleGroupSelections(
  unprintedGroups: readonly string[] | null | undefined,
  printedNames: Iterable<unknown>,
): string[] {
  const known = new Set<string>();
  for (const n of printedNames) {
    const k = groupKey(n);
    if (k !== '') known.add(k);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const g of unprintedGroups ?? []) {
    const k = groupKey(g);
    if (k === '' || seen.has(k) || known.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

/** A parameter whose group name changed since its print look was frozen. */
export interface GroupRename {
  paramId: string;
  from: string;
  to: string;
}

/**
 * The parameters whose group name is not the one their print look was frozen with. A correction re-freezes a changed reading under
 * the live name, so on such a parameter it would print under a second name next to the readings left alone.
 *
 * @param rows each parameter with the group name frozen on its reading (null or missing = not frozen) and its live group name
 * @returns one entry per renamed parameter
 */
export function groupRenamesSinceFrozen(
  rows: ReadonlyArray<{ paramId: string; frozen: unknown; live: unknown }>,
): GroupRename[] {
  const out: GroupRename[] = [];
  for (const r of rows) {
    if (typeof r.frozen !== 'string') continue;
    const from = groupKey(r.frozen);
    const to = groupKey(r.live);
    if (from !== to) out.push({ paramId: r.paramId, from, to });
  }
  return out;
}

/** The released group a parameter without a frozen name belongs to, after a rename. */
export interface AdoptedGroup {
  from: string;
  /** False when the live group also holds readings released under that very name (two groups were merged). */
  certain: boolean;
}

/**
 * A parameter with no saved result has no frozen group name. When the saved results now under its live group were released under
 * another name, the group was renamed, and the parameter still belongs to the released group: otherwise it would show up in a
 * new, ticked group and a value typed there would print although the released group was unticked (D-06).
 *
 * @param rows each parameter with the group name frozen on its reading (null or missing = not frozen) and its live group name
 * @returns by parameter id, the released group of each unfrozen parameter whose live group was renamed
 */
export function adoptRenamedGroups(
  rows: ReadonlyArray<{ paramId: string; frozen: unknown; live: unknown }>,
): Map<string, AdoptedGroup> {
  const liveNames = new Set(rows.map((r) => groupKey(r.live)));
  const releasedByLive = new Map<string, Set<string>>();
  for (const r of rows) {
    if (typeof r.frozen !== 'string') continue;
    const live = groupKey(r.live);
    const set = releasedByLive.get(live) ?? new Set<string>();
    set.add(groupKey(r.frozen));
    releasedByLive.set(live, set);
  }
  const out = new Map<string, AdoptedGroup>();
  for (const r of rows) {
    if (typeof r.frozen === 'string') continue;
    const live = groupKey(r.live);
    const released = releasedByLive.get(live);
    if (!released) continue;
    // A name given to results that had no group cannot have been unticked, so it is not adopted.
    const others = [...released].filter((g) => g !== live && g !== '');
    const [from] = others;
    if (from === undefined) continue;
    // This group has released results of its own and the other one still exists: a result was moved, nothing was renamed.
    if (released.has(live) && liveNames.has(from)) continue;
    out.set(r.paramId, {
      from,
      certain: others.length === 1 && !released.has(live),
    });
  }
  return out;
}

/** The part of a printed row the rule reads. */
export interface GroupedRow {
  group_name?: unknown;
  observed1_raw?: unknown;
  observed2_raw?: unknown;
}

/** A group name as compared: trimmed text; empty means "no group". */
export function groupKey(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Whether a save body carries a group tick change: the whole list (`unprintedGroups`, even an empty one, which ticks every
 * group) or a delta (`untickGroups` / `tickGroups`). Used to tell a tick-only save from an empty request.
 *
 * @param body the save body
 */
export function carriesGroupTicks(body: {
  unprintedGroups?: unknown;
  untickGroups?: unknown;
  tickGroups?: unknown;
}): boolean {
  return (
    body.unprintedGroups !== undefined ||
    (Array.isArray(body.untickGroups) && body.untickGroups.length > 0) ||
    (Array.isArray(body.tickGroups) && body.tickGroups.length > 0)
  );
}

/**
 * Clean a list of group names from a request: text only, trimmed, no blanks, no repeats, bounded.
 *
 * @param names the names as sent
 * @returns the cleaned names, in first-seen order
 */
export function normaliseGroupNames(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  const seen = new Set<string>();
  for (const n of names) {
    const k = groupKey(n).slice(0, MAX_GROUP_NAME_LENGTH);
    if (k !== '') seen.add(k);
    if (seen.size >= MAX_UNPRINTED_GROUPS) break;
  }
  return [...seen];
}

/** A reading with something typed in either value field (spaces alone are not a value). */
export function rowHasValue(row: GroupedRow): boolean {
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return (
    text(row.observed1_raw).trim() !== '' ||
    text(row.observed2_raw).trim() !== ''
  );
}

/**
 * The rows that print: the rows of an unticked group go, and so does a ticked group in which no row holds a value. A row without a
 * group always stays.
 *
 * @param rows the printed result rows
 * @param unprintedGroups the groups the technician unticked (none when missing)
 * @returns the rows to print, in their order; the input is not changed
 */
export function selectPrintedGroups<T extends GroupedRow>(
  rows: T[],
  unprintedGroups: readonly string[] | null | undefined,
): T[] {
  const off = new Set((unprintedGroups ?? []).map(groupKey));
  const withValue = new Set<string>();
  for (const r of rows) {
    const g = groupKey(r.group_name);
    if (g !== '' && rowHasValue(r)) withValue.add(g);
  }
  return rows.filter((r) => {
    const g = groupKey(r.group_name);
    return g === '' || (!off.has(g) && withValue.has(g));
  });
}

/**
 * Of the parameters that have no row yet, the ones that may still print "Result awaited": those without a group, and those in a
 * group that is printing (it has a row among the printed rows). A group with no value, or an unticked one, prints nothing.
 *
 * @param missing the parameters of the test with no result row, with their group
 * @param printedRows the rows that print (after {@link selectPrintedGroups})
 * @returns the parameters to mark as awaited
 */
export function missingInPrintedGroups<T extends { group: string }>(
  missing: T[],
  printedRows: GroupedRow[],
): T[] {
  const printed = new Set(printedRows.map((r) => groupKey(r.group_name)));
  return missing.filter((m) => {
    const g = groupKey(m.group);
    return g === '' || printed.has(g);
  });
}

/**
 * Whether a report has at least one real value in a group that prints. This is the rule for Submit and for Update Results: a
 * report whose only values sit in unticked groups would print an empty paper.
 *
 * @param values the stored readings, each with its parameter's group
 * @param unprintedGroups the groups the technician unticked
 * @returns true when some value is in a ticked group, or in no group
 */
export function hasValueInPrintedGroup(
  values: Array<{
    group: string | null | undefined;
    observed1?: string | null;
    observed2?: string | null;
  }>,
  unprintedGroups: readonly string[],
): boolean {
  const off = new Set(unprintedGroups.map(groupKey));
  return values.some((v) => {
    // Same test as the print (`rowHasValue`): a value in either field counts.
    if ((v.observed1 ?? '').trim() === '' && (v.observed2 ?? '').trim() === '')
      return false;
    const g = groupKey(v.group);
    return g === '' || !off.has(g);
  });
}

/** What the lock needs of one value of a save. */
export interface GroupLockValue {
  resultParamId: string;
  observed1?: string | null;
  observed2?: string | null;
  /** A calculated value the technician typed over (it then counts as typed, not computed). */
  isManualOverride?: boolean;
}

/**
 * The groups whose results a save would change while the group is not checked (the "Check" box, CR-04 v4.0, change of 2026-12-21).
 * An unchecked group is locked: its values are kept and not printed, and nobody edits them until it is checked again. A value
 * counts as a change only when it differs from what is stored, so a screen that sends a row unchanged is not refused, and a value a
 * calculated parameter takes from the others is not a typed change (a calculated value is the system's own, unless typed over).
 * The caller passes the groups that were unchecked before the save and stay unchecked after it, so checking a group and editing it
 * in one Save works, and so does typing in a group and unchecking it in the same Save.
 *
 * @param values the values of the save
 * @param stored what is stored now for those parameters (observed values), by parameter id; a missing entry means nothing stored
 * @param params each parameter's group name and whether it is a calculated parameter, by parameter id
 * @param unprintedGroups the unchecked groups
 * @returns the unchecked groups a value would change, trimmed, without repeats, in the order met
 */
export function valueChangesInUncheckedGroups(
  values: readonly GroupLockValue[],
  stored: ReadonlyMap<
    string,
    { observed1?: string | null; observed2?: string | null }
  >,
  params: ReadonlyMap<
    string,
    { groupName?: string | null; calculated: boolean }
  >,
  unprintedGroups: readonly string[],
): string[] {
  const off = new Set(unprintedGroups.map(groupKey));
  off.delete('');
  if (off.size === 0) return [];
  const text = (v: string | null | undefined): string => (v ?? '').trim();
  const hit: string[] = [];
  for (const v of values) {
    const p = params.get(v.resultParamId);
    const g = groupKey(p?.groupName);
    if (!p || g === '' || !off.has(g) || hit.includes(g)) continue;
    if (p.calculated && v.isManualOverride !== true) continue;
    const was = stored.get(v.resultParamId);
    const changed =
      (v.observed1 !== undefined &&
        text(v.observed1) !== text(was?.observed1)) ||
      (v.observed2 !== undefined && text(v.observed2) !== text(was?.observed2));
    if (changed) hit.push(g);
  }
  return hit;
}
