import type { ImportXlsxSampleNameNotice } from '../entities/lab-test.entity';

/**
 * A Sample Name in the Excel sheet that is on the tenant's list under another spelling (capitals, spaces or punctuation) and is
 * saved with the list's spelling.
 */
export interface SampleNameNote {
  /** The name as typed in the sheet. */
  typed: string;
  /** The list's spelling it was saved under. */
  mappedTo: string;
}

/**
 * Collapse the per-test notes into the import result's list: one entry per distinct (typed name, list spelling), counting each
 * test once however many of its samples used the name. A skipped test is left out, because nothing it contained was saved.
 * Most-used first, then alphabetical.
 *
 * @param notesByTest notes keyed by the test's row label (e.g. "Rows 3-8")
 * @param skippedRowLabels row labels of the tests that were skipped
 */
export function summariseSampleNameNotes(
  notesByTest: ReadonlyMap<string, readonly SampleNameNote[]>,
  skippedRowLabels: ReadonlySet<string>,
): ImportXlsxSampleNameNotice[] {
  const bySpelling = new Map<string, ImportXlsxSampleNameNotice>();
  for (const [rowLabel, notes] of notesByTest) {
    if (skippedRowLabels.has(rowLabel)) continue;
    const seenInThisTest = new Set<string>();
    for (const { typed, mappedTo } of notes) {
      const key = `${typed}\u0000${mappedTo}`;
      if (seenInThisTest.has(key)) continue;
      seenInThisTest.add(key);
      const existing = bySpelling.get(key);
      if (existing) existing.tests += 1;
      else bySpelling.set(key, { name: typed, mappedTo, tests: 1 });
    }
  }
  return [...bySpelling.values()].sort(
    (a, b) => b.tests - a.tests || a.name.localeCompare(b.name),
  );
}
