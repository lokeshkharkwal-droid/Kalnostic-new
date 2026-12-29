/** A row of a branch pricing list that belongs to a variant group (same source, same list). */
export interface VariantRow {
  id: string;
  listId: string | null;
  sourceId: string | null;
  isDefault: boolean;
}

const groupKey = (row: VariantRow): string => `${row.listId}|${row.sourceId}`;

/**
 * Which rows become their variant group's default after `deleted` rows are gone.
 * A group is one source test/panel WITHIN ONE LIST: that is how the
 * `..._default_per_source_unique` index defines it, so a copy in another list never
 * takes over. A group that lost its default gets its first remaining row; one that
 * still has a default, or has no rows left, is unchanged.
 * @param deleted the rows just deleted
 * @param remaining live rows of the affected groups, oldest first
 * @returns ids to mark as default
 */
export function pickNewDefaults(
  deleted: VariantRow[],
  remaining: VariantRow[],
): string[] {
  const lostDefault = new Set(
    deleted
      .filter((r) => r.isDefault && r.listId && r.sourceId)
      .map((r) => groupKey(r)),
  );
  const picked = new Map<string, string>();
  for (const row of remaining) {
    const key = groupKey(row);
    if (!lostDefault.has(key)) continue;
    if (row.isDefault) {
      picked.delete(key);
      lostDefault.delete(key);
    } else if (!picked.has(key)) {
      picked.set(key, row.id);
    }
  }
  return [...picked.values()];
}
