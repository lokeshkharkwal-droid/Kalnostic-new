import { Prisma } from '@prisma/client';
import type { ListAssignmentChange } from '../referral-list/entities/referral-list.entity';

/**
 * One user-facing field of a referral form, compared across one or more stored
 * columns. `key` is the stable identifier written to `referral_edit_logs`; the
 * frontend maps it to the form label. A multi-column field (e.g. the attachment's
 * `fileName` + `fileUrl`) counts as ONE edited field when any column changes.
 */
export interface TrackedField {
  key: string;
  columns: readonly string[];
}

/** Edited-field key for the referral's Lab Test List (per-branch assignment). */
export const LAB_TEST_LIST_FIELD = 'labTestList';
/** Edited-field key for the referral's Lab Panel List (per-branch assignment). */
export const LAB_PANEL_LIST_FIELD = 'labPanelList';

/**
 * Normalise a stored value so semantically-equal values compare equal:
 * `undefined` / `null` / blank string → `null`, Prisma `Decimal` → number,
 * `Date` → ISO string, arrays / objects → recursively normalised (object keys
 * sorted so JSON column key order never matters).
 * @param value a raw column value (scalar, Decimal, Date, JSON)
 * @returns a JSON-safe, order-stable equivalent
 */
export function normalizeForDiff(value: unknown): unknown {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return value.trim() === '' ? null : value;
  }
  if (Prisma.Decimal.isDecimal(value)) {
    return value.toNumber();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((v) => normalizeForDiff(v));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = normalizeForDiff(obj[k]);
        return acc;
      }, {});
  }
  return value;
}

/**
 * True when two stored values differ after {@link normalizeForDiff}.
 * @param a value before the save
 * @param b value after the save
 */
export function valuesDiffer(a: unknown, b: unknown): boolean {
  return (
    JSON.stringify(normalizeForDiff(a)) !== JSON.stringify(normalizeForDiff(b))
  );
}

/**
 * The keys of the tracked fields whose stored value changed between the row as it
 * was before the save and as it is after it (in `fields` order).
 * @param before the row read inside the update transaction before the write
 * @param after the row returned by the write
 * @param fields the entity's tracked (user-editable) fields
 */
export function diffTrackedFields(
  before: object,
  after: object,
  fields: readonly TrackedField[],
): string[] {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  return fields
    .filter((f) => f.columns.some((c) => valuesDiffer(b[c], a[c])))
    .map((f) => f.key);
}

/**
 * Project child rows (e.g. a doctor's qualifications) to just their user-editable
 * props and sort them, so a replace-on-update that recreates identical rows (new
 * ids/timestamps) compares equal to the old set.
 * @param rows the active child rows
 * @param props the editable props to keep
 * @returns a sorted list of order-stable JSON strings
 */
export function projectChildRows(
  rows: readonly object[],
  props: readonly string[],
): string[] {
  return rows
    .map((row) => {
      const r = row as Record<string, unknown>;
      return JSON.stringify(
        normalizeForDiff(Object.fromEntries(props.map((p) => [p, r[p]]))),
      );
    })
    .sort();
}

/**
 * Edited-field keys for a re-applied Lab Test / Lab Panel List assignment.
 * @param change the assignment upsert outcome (or null when it wasn't applied)
 */
export function listAssignmentChangedFields(
  change: ListAssignmentChange | null,
): string[] {
  if (!change) {
    return [];
  }
  return [
    ...(change.testListChanged ? [LAB_TEST_LIST_FIELD] : []),
    ...(change.panelListChanged ? [LAB_PANEL_LIST_FIELD] : []),
  ];
}
