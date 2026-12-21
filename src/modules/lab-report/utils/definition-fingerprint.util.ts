import { createHash } from 'crypto';

/**
 * The parameter fields that decide what a saved result MEANS or how the server stores it (W8, stale technician screen).
 * Everything else (names, unit, method, sort order, notes, suggestions, default value, abnormal style, entry mode, rounding
 * type, allowable units) never changes a number the technician typed, so a change there must NOT invalidate an open screen.
 *
 *  - `id`: the set of live parameters (one retired, replaced or added since the screen loaded);
 *  - `parameterCode`: formulas are evaluated BY CODE (`recomputeCalculatedValues`);
 *  - `parameterType`, `calculationFormula`, `decimalPlaces`: decide whether and how a row is recomputed on save;
 *  - `resultType`: decides what a typed value means (a number on a row that became qualitative).
 */
export interface DefinitionFingerprintParam {
  id: string;
  parameterCode: string;
  parameterType: string;
  resultType: string;
  calculationFormula: string | null;
  decimalPlaces: number | null;
}

/**
 * A short, stable fingerprint of the definition fields above, for the live parameters of one report's test. The server hands
 * it out with the report detail and the screen sends it back with a save; a different value means the definition changed
 * while the screen was open. The input order does not matter (sorted by id); a blank or missing formula counts the same.
 *
 * @param params the live (not deleted) parameters of the report's test
 * @returns a 32-character hexadecimal string
 */
export function definitionFingerprint(
  params: readonly DefinitionFingerprintParam[],
): string {
  const canonical = [...params]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((p) => [
      p.id,
      p.parameterCode,
      p.parameterType,
      p.resultType,
      (p.calculationFormula ?? '').trim(),
      p.decimalPlaces ?? null,
    ]);
  return createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 32);
}
