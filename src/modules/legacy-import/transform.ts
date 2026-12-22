/**
 * Pure transform: one legacy `lab_test` row (+ its decoded `sample_meta`) → a
 * {@link CreateLabTestDto} ready for `LabTestService.create`, plus a list of
 * field-level {@link FieldNote}s describing every value that was generated,
 * inferred, approximated or dropped. No DB access — fully unit-testable, and the
 * engine behind the dry-run fidelity report.
 *
 * Mapping summary (see the difficulty analysis handed to the client):
 *  - Easy fields copy straight across.
 *  - TAT "Weeks" → Days, prices → minor units (×100), tags → array.
 *  - `parameterCode` is generated and `resultType` inferred (legacy stores
 *    neither); both are noted.
 *  - Operator-qualified reference ranges (`>`, `<`, `%`, `+-`) can't be a numeric
 *    band, so the computable side is kept and the rest preserved as display text.
 *  - Critical (panic) references map onto each normal range's criticalMin /
 *    criticalMax (set per-side only when the DB ordering invariant holds).
 *  - Rich-text / template / analyzer / graph extras with no target are dropped
 *    (noted), never silently.
 */
import { ContainerType } from '@prisma/client';
import {
  AbnormalFlag,
  AgeUnit,
  DayOfWeek,
  ParameterType,
  ReferenceGender,
  ResultType,
  TatUnit,
} from '@prisma/client';

import type { CreateLabTestDto } from '../lab-test/dto/create-lab-test.dto';
import type { LabTestSampleDto } from '../lab-test/dto/lab-test-sample.dto';
import type { LabTestResultParamDto } from '../lab-test/dto/lab-test-result-param.dto';
import type { LabTestReferenceRangeDto } from '../lab-test/dto/lab-test-reference-range.dto';
import type { LabTestReferenceValueDto } from '../lab-test/dto/lab-test-reference-value.dto';
import {
  ageRangeKey,
  classifyAgeOverlap,
  isAgeRangeValid,
  type AgeBound,
} from '../../common/utils/age-bounds.util';
import { normalizeUnit } from '../../common/utils/unit-normalize.util';

import { str } from './legacy-db';
import type {
  FieldNote,
  LegacyLabTestRow,
  LegacyReference,
  LegacyResult,
  LegacySample,
} from './sample-meta.types';

export interface TransformResult {
  dto: CreateLabTestDto;
  notes: FieldNote[];
  itemType: string;
}

// ── coercion helpers ─────────────────────────────────────────────────────────
const s = str;

function num(v: unknown): number | null {
  const t = str(v);
  if (t === null) return null;
  const n = Number(t.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}
function intOf(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function toStringArray(v: unknown): string[] {
  return asArray(v)
    .map((x) => str(x))
    .filter((x): x is string => x !== null);
}
function boolFrom(v: unknown): boolean | null {
  const raw = str(v);
  if (raw === null) return null;
  const t = raw.toLowerCase();
  if (t === '') return null;
  if (['1', 'true', 'yes', 'on', 'checked'].includes(t)) return true;
  if (['0', 'false', 'no', 'off'].includes(t)) return false;
  return null;
}
function hasHtml(v: unknown): boolean {
  const t = str(v);
  return t !== null && /<[^>]+>/.test(t);
}
function stripHtml(v: unknown): string | null {
  const t = str(v);
  if (t === null) return null;
  const text = t
    .replace(/<br\s*\/?>(?=.)/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text === '' ? null : text;
}
function slug(v: string): string {
  const out = v
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return out || 'PARAM';
}

// ── enum maps ────────────────────────────────────────────────────────────────
/** Map a legacy TAT unit to a TatUnit + a value multiplier (Weeks→Days ×7). */
function mapTatUnit(type: unknown): { unit: TatUnit; factor: number } | null {
  switch ((str(type) ?? '').toLowerCase()) {
    case 'minutes':
    case 'minute':
    case 'min':
      return { unit: TatUnit.MINUTES, factor: 1 };
    case 'hours':
    case 'hour':
    case 'hr':
      return { unit: TatUnit.HOURS, factor: 1 };
    case 'days':
    case 'day':
      return { unit: TatUnit.DAYS, factor: 1 };
    case 'weeks':
    case 'week':
      return { unit: TatUnit.DAYS, factor: 7 };
    default:
      return null;
  }
}
function mapRefGender(v: unknown): ReferenceGender {
  const g = (str(v) ?? '').toLowerCase();
  if (g.startsWith('m')) return ReferenceGender.MALE;
  if (g.startsWith('f')) return ReferenceGender.FEMALE;
  return ReferenceGender.ALL;
}
/** Convert a legacy age value+type to a target value+AgeUnit (Weeks→Days ×7).
 *  Returns null for "All"/blank so the caller falls back to its default bound. */
function convertAge(
  valRaw: unknown,
  typeRaw: unknown,
): { value: number; unit: AgeUnit; weeksConverted: boolean } | null {
  const v = intOf(valRaw);
  if (v === null) return null;
  switch ((str(typeRaw) ?? '').toLowerCase()) {
    case 'years':
    case 'year':
    case 'yr':
      return { value: v, unit: AgeUnit.YEARS, weeksConverted: false };
    case 'months':
    case 'month':
      return { value: v, unit: AgeUnit.MONTHS, weeksConverted: false };
    case 'days':
    case 'day':
      return { value: v, unit: AgeUnit.DAYS, weeksConverted: false };
    case 'weeks':
    case 'week':
      return { value: v * 7, unit: AgeUnit.DAYS, weeksConverted: true };
    case 'all':
    case '':
      return null;
    default:
      return { value: v, unit: AgeUnit.YEARS, weeksConverted: false };
  }
}
/** Fuzzy-map a legacy free-text `vial_type` to a ContainerType enum value. */
function mapContainer(v: unknown): {
  container: ContainerType | undefined;
  mappedToOther: boolean;
} {
  const t = (str(v) ?? '').toLowerCase();
  if (t === '') return { container: undefined, mappedToOther: false };
  const table: Array<[RegExp, ContainerType]> = [
    [/edta|lavender|purple/, ContainerType.EDTA_TUBE_PURPLE_TOP],
    [/sst|gel|gold/, ContainerType.SST_TUBE_YELLOW_TOP],
    [/citrate|blue/, ContainerType.CITRATE_TUBE_BLUE_TOP],
    [/fluoride|grey|gray/, ContainerType.FLUORIDE_TUBE_GREY_TOP],
    [/heparin|green/, ContainerType.HEPARIN_TUBE_GREEN_TOP],
    [/plain|clot|^red| red/, ContainerType.PLAIN_TUBE_RED_TOP],
    [/urine/, ContainerType.URINE_CONTAINER],
    [/stool|faeces|feces/, ContainerType.STOOL_CONTAINER],
    [/swab/, ContainerType.SWAB],
    [/sterile/, ContainerType.STERILE_CONTAINER],
  ];
  for (const [re, c] of table)
    if (re.test(t)) return { container: c, mappedToOther: false };
  return { container: ContainerType.OTHER, mappedToOther: true };
}
/** Map a legacy reference style to an AbnormalFlag (HIGH_LOW styles downgraded
 *  so the QUANTITATIVE-only CHECK constraint can never be tripped). */
function mapStyle(v: unknown): AbnormalFlag | undefined {
  // Strip every non-letter (incl. underscores) so "red_bold" → "redbold" matches.
  const t = (str(v) ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (t === '' || t === 'none') return undefined;
  if (t.includes('redbold') || t.includes('boldred'))
    return AbnormalFlag.BOLD_AND_RED;
  if (t.includes('redhighlow') || t.includes('redhigh'))
    return AbnormalFlag.BOLD_AND_RED;
  if (t.includes('bold')) return AbnormalFlag.BOLD_ONLY;
  if (t.includes('italic')) return AbnormalFlag.ITALIC;
  if (t.includes('red')) return AbnormalFlag.RED_ONLY;
  return undefined;
}

// ── reference range / value builders ─────────────────────────────────────────
/** Open-ended upper VALUE bound sentinel (Decimal(10,4) max → "no real upper
 *  limit"); the human text is carried in displayOfReferenceRange. */
const OPEN_UPPER_VALUE = 999999.9999;
/** Open-ended upper AGE bound (years), consistent with age "all" → 0..120. */
const AGE_OPEN_UPPER = 120;

/**
 * Convert a value + operator to [lower, upper] using STANDARD math (client
 * decision 2026-12-21): `<`/`<=` → below (0..X); `>`/`>=` → above (X..sentinel);
 * `=` → exact (X..X). When BOTH min and max are numeric it's a plain range and
 * the operators are ignored (client rule 1).
 */
function resolveValueLimits(
  minVal: number | null,
  minOp: string,
  maxVal: number | null,
  maxOp: string,
): { lower?: number; upper?: number } {
  if (minVal !== null && maxVal !== null) {
    return minVal <= maxVal
      ? { lower: minVal, upper: maxVal }
      : { lower: maxVal, upper: minVal };
  }
  const val = minVal !== null ? minVal : maxVal;
  if (val === null) return {}; // text-only reference — no numeric bounds
  const op = (minVal !== null ? minOp : maxOp).toLowerCase();
  if (op === '<' || op === '<=') return { lower: 0, upper: val };
  if (op === '>' || op === '>=') return { lower: val, upper: OPEN_UPPER_VALUE };
  if (op === '=') return { lower: val, upper: val };
  return { lower: val, upper: OPEN_UPPER_VALUE }; // lone value, no operator → open above
}

/** A resolved age band. `null` on a bound means "no age restriction" (all ages),
 *  stored as NULL in Kalnostics — distinct from an omitted field (DB default). */
interface ResolvedAge {
  ageFrom?: number | null;
  ageFromUnit?: AgeUnit | null;
  ageTo?: number | null;
  ageToUnit?: AgeUnit | null;
}

/** "No age range" — every bound an explicit NULL so the DTO stores NULL rather
 *  than falling back to the column default (0 Years .. 999 Years). */
const NO_AGE: ResolvedAge = {
  ageFrom: null,
  ageFromUnit: null,
  ageTo: null,
  ageToUnit: null,
};

/**
 * Whether the legacy "Age Range" checkbox (`age_range_required`) is CHECKED.
 * In `sampleUpdate(V3).php` this checkbox is the sole control that enables the
 * numeric age inputs (`age_range_min/max/type/option`); unchecked disables them.
 * Absent/blank → the legacy default (`default_reference.age_range_required =
 * "true"` → checked); an explicit false/0/no/off → unchecked.
 */
function ageRangeChecked(v: unknown): boolean {
  // `str` coerces string/number/boolean (and only those) → a non-empty string,
  // else null. Absent/blank/unrecognised → the legacy default (checked = "true").
  const t = (str(v) ?? '').toLowerCase();
  if (t === '') return true;
  return !(t === 'false' || t === '0' || t === 'no' || t === 'off');
}

/**
 * Convert a reference's age fields to a {@link ResolvedAge}, respecting the
 * legacy "Age Range" checkbox (client 2026-12-22):
 *  - Checkbox UNCHECKED → the numeric age range is NOT migrated (→ NULL age),
 *    even if stale numeric values are present. The gender_option age CATEGORY is
 *    a separate control the checkbox doesn't govern, so it is still migrated.
 *  - Checkbox CHECKED → migrate the numeric range (numeric wins over the
 *    category when both present, #2); "all" or nothing resolvable → NULL; a
 *    one-sided `<`/`>` operator → an open (NULL) bound on the unbounded side.
 * Weeks → days (×7).
 */
function resolveAge(
  ref: LegacyReference,
  notes: FieldNote[],
  path: string,
): ResolvedAge {
  // gender_option carries the age CATEGORY (Newborn/Infant/Child/Adult). It is a
  // separate control from the Age Range checkbox, so it migrates either way.
  const cat = ageCategoryBand(str(ref.gender_option) ?? '');
  const hasNumericAge =
    num(ref.age_range_min) !== null || num(ref.age_range_max) !== null;

  // ── Age Range checkbox UNCHECKED: ignore the numeric age entirely. ──────────
  if (!ageRangeChecked(ref.age_range_required)) {
    if (cat) {
      notes.push({
        level: 'inferred',
        path: `${path}.gender_option`,
        detail: `age category "${str(ref.gender_option)}" → ${cat.from}${cat.fromUnit}..${cat.to}${cat.toUnit} (numeric age range unchecked)`,
      });
      return {
        ageFrom: cat.from,
        ageFromUnit: cat.fromUnit,
        ageTo: cat.to,
        ageToUnit: cat.toUnit,
      };
    }
    if (hasNumericAge) {
      notes.push({
        level: 'dropped',
        path: `${path}.age_range_required`,
        detail:
          'Age Range checkbox unchecked — numeric age not migrated (age left blank)',
      });
    }
    return NO_AGE;
  }

  // ── Age Range checkbox CHECKED. #2: the numeric range wins over the category. ─
  if (cat && !hasNumericAge) {
    notes.push({
      level: 'inferred',
      path: `${path}.gender_option`,
      detail: `age category "${str(ref.gender_option)}" → ${cat.from}${cat.fromUnit}..${cat.to}${cat.toUnit}`,
    });
    return {
      ageFrom: cat.from,
      ageFromUnit: cat.fromUnit,
      ageTo: cat.to,
      ageToUnit: cat.toUnit,
    };
  }
  if (cat && hasNumericAge) {
    notes.push({
      level: 'inferred',
      path: `${path}.gender_option`,
      detail: `age category "${str(ref.gender_option)}" ignored — the numeric age range takes priority (#2)`,
    });
  }
  const minType = (str(ref.age_range_min_type) ?? '').toLowerCase();
  const maxType = (str(ref.age_range_max_type) ?? '').toLowerCase();
  if (minType === 'all' || maxType === 'all') {
    return NO_AGE; // explicit "all ages" → NULL
  }
  const minC = convertAge(ref.age_range_min, ref.age_range_min_type);
  const maxC = convertAge(ref.age_range_max, ref.age_range_max_type);
  if (minC?.weeksConverted || maxC?.weeksConverted) {
    notes.push({
      level: 'approximated',
      path: `${path}.age_range_type`,
      detail: 'age unit "Weeks" converted to Days (×7)',
    });
  }
  if (minC && maxC) {
    return {
      ageFrom: minC.value,
      ageFromUnit: minC.unit,
      ageTo: maxC.value,
      ageToUnit: maxC.unit,
    };
  }
  const c = minC ?? maxC;
  if (!c) return NO_AGE; // nothing resolvable → NULL
  const op = (str(ref.age_range_option) ?? '').toLowerCase();
  if (op === '<' || op === '<=') {
    // "below value" → no lower bound (NULL), upper = value.
    return {
      ageFrom: null,
      ageFromUnit: null,
      ageTo: c.value,
      ageToUnit: c.unit,
    };
  }
  if (op === '>' || op === '>=') {
    // "above value" → lower = value, no upper bound (NULL).
    return {
      ageFrom: c.value,
      ageFromUnit: c.unit,
      ageTo: null,
      ageToUnit: null,
    };
  }
  return {
    ageFrom: c.value,
    ageFromUnit: c.unit,
    ageTo: c.value,
    ageToUnit: c.unit,
  };
}

/** A human range string from resolved limits, when the source has no display text. */
function computeDisplay(lower?: number, upper?: number): string | null {
  if (lower !== undefined && upper !== undefined) {
    if (upper >= OPEN_UPPER_VALUE) return `> ${lower}`;
    if (lower === 0) return `< ${upper}`;
    return `${lower} - ${upper}`;
  }
  if (lower !== undefined) return `> ${lower}`;
  if (upper !== undefined) return `< ${upper}`;
  return null;
}

/** Age-category band (client 2026-12-21): Newborn 0–28d, Infant 1–12mo,
 *  Child 1–17y, Adult 18y–end-of-life (120y). The legacy `gender_option` field
 *  carries the category. Returns null when it isn't a category. */
function ageCategoryBand(genderOpt: string): {
  from: number;
  fromUnit: AgeUnit;
  to: number;
  toUnit: AgeUnit;
} | null {
  switch (genderOpt.toLowerCase()) {
    case 'newborn':
      return { from: 0, fromUnit: AgeUnit.DAYS, to: 28, toUnit: AgeUnit.DAYS };
    case 'infant':
      return {
        from: 1,
        fromUnit: AgeUnit.MONTHS,
        to: 12,
        toUnit: AgeUnit.MONTHS,
      };
    case 'child':
      return {
        from: 1,
        fromUnit: AgeUnit.YEARS,
        to: 17,
        toUnit: AgeUnit.YEARS,
      };
    case 'adult':
      return {
        from: 18,
        fromUnit: AgeUnit.YEARS,
        to: AGE_OPEN_UPPER,
        toUnit: AgeUnit.YEARS,
      };
    default:
      return null;
  }
}

// ── reference-range validation / de-overlap (mirrors LabTestService, client #7) ─
function boundFrom(r: LabTestReferenceRangeDto): AgeBound {
  return { value: r.ageFrom ?? 0, unit: r.ageFromUnit ?? AgeUnit.YEARS };
}
function boundTo(r: LabTestReferenceRangeDto): AgeBound {
  return { value: r.ageTo ?? 999, unit: r.ageToUnit ?? AgeUnit.YEARS };
}
function gendersOverlap(a?: ReferenceGender, b?: ReferenceGender): boolean {
  const A = a ?? ReferenceGender.ALL;
  const B = b ?? ReferenceGender.ALL;
  return A === ReferenceGender.ALL || B === ReferenceGender.ALL || A === B;
}
function sameGroupKey(r: LabTestReferenceRangeDto): string {
  return `${r.labAdapterId ?? ''} ${(r.method ?? '').trim()} ${normalizeUnit(r.unit)}`;
}
function sameLimits(
  a: LabTestReferenceRangeDto,
  b: LabTestReferenceRangeDto,
): boolean {
  const n = (v?: number): string => (v === undefined ? '' : v.toFixed(4));
  return (
    n(a.lowerLimit) === n(b.lowerLimit) && n(a.upperLimit) === n(b.upperLimit)
  );
}

/**
 * Validate each reference range individually and skip ONLY the offending ones
 * (client decision 7 — Option B), mirroring LabTestService's assertRange /
 * assertAgeBounds / assertNoRangeOverlap so the surviving set always passes
 * create(). Keeps the first of any genuine overlap; a same-band copy with
 * different limits is allowed (a Default group).
 */
function sanitizeRanges(
  ranges: LabTestReferenceRangeDto[],
  notes: FieldNote[],
  path: string,
): LabTestReferenceRangeDto[] {
  const kept: LabTestReferenceRangeDto[] = [];
  for (const r of ranges) {
    if (
      r.lowerLimit !== undefined &&
      r.upperLimit !== undefined &&
      r.lowerLimit > r.upperLimit
    ) {
      notes.push({
        level: 'dropped',
        path,
        detail: `reference range skipped (lower ${r.lowerLimit} > upper ${r.upperLimit})`,
      });
      continue;
    }
    const from = boundFrom(r);
    const to = boundTo(r);
    if (!isAgeRangeValid(from, to)) {
      notes.push({
        level: 'dropped',
        path,
        detail: `reference range skipped (invalid age band ${from.value}${from.unit}..${to.value}${to.unit})`,
      });
      continue;
    }
    const overlaps = kept.some((k) => {
      if (sameGroupKey(k) !== sameGroupKey(r)) return false;
      if (!gendersOverlap(k.gender, r.gender)) return false;
      if (classifyAgeOverlap(boundFrom(k), boundTo(k), from, to) !== 'definite')
        return false;
      const exactDup =
        (k.gender ?? ReferenceGender.ALL) ===
          (r.gender ?? ReferenceGender.ALL) &&
        ageRangeKey(boundFrom(k), boundTo(k)) === ageRangeKey(from, to);
      if (exactDup && !sameLimits(k, r)) return false; // allowed: Default group with different limits
      return true;
    });
    if (overlaps) {
      notes.push({
        level: 'dropped',
        path,
        detail:
          'reference range skipped (overlaps an earlier range on gender/age)',
      });
      continue;
    }
    kept.push(r);
  }
  return kept;
}

function buildRange(
  ref: LegacyReference,
  idx: number,
  defaultUnit: string | null,
  notes: FieldNote[],
  path: string,
): LabTestReferenceRangeDto {
  const minOp = (str(ref.range_value_min_option) ?? '').trim();
  const maxOp = (str(ref.range_value_max_option) ?? '').trim();
  const minVal = num(ref.range_value_min);
  const maxVal = num(ref.range_value_max);

  const { lower, upper } = resolveValueLimits(minVal, minOp, maxVal, maxOp);
  // resolveAge handles the gender_option age category (client #1/#2) and notes it.
  const age = resolveAge(ref, notes, path);

  // Display precedence — client #5: display_range wins over display_reference_range;
  // then (for `text`-operator refs) the raw text value; then a computed range.
  const isText =
    minOp.toLowerCase() === 'text' || maxOp.toLowerCase() === 'text';
  const display =
    str(ref.display_range) ??
    str(ref.display_reference_range) ??
    (isText ? str(ref.range_value_min) : null) ??
    computeDisplay(lower, upper);
  if (isText) {
    notes.push({
      level: 'approximated',
      path: `${path}.range_value_option`,
      detail:
        'text-operator reference: text kept in displayOfReferenceRange, no numeric bound',
    });
  }

  return {
    gender: mapRefGender(ref.gender),
    unit:
      str(ref.unit)?.slice(0, 255) ?? defaultUnit?.slice(0, 255) ?? undefined,
    ageFrom: age.ageFrom,
    ageFromUnit: age.ageFromUnit,
    ageTo: age.ageTo,
    ageToUnit: age.ageToUnit,
    lowerLimit: lower,
    upperLimit: upper,
    displayOfReferenceRange: display?.slice(0, 255) ?? undefined,
    // Client #6: preserve the legacy per-reference note.
    notes: str(ref.notes)?.slice(0, 1000) ?? undefined,
    sortOrder: idx,
  };
}
function buildValue(
  ref: LegacyReference,
  idx: number,
  resultOptions: string[],
  notes: FieldNote[],
  path: string,
): LabTestReferenceValueDto {
  const ageVal = resolveAge(ref, notes, path);
  // Client #5: display_range takes priority over display_reference_range.
  const explicit = str(ref.display_range) ?? str(ref.display_reference_range);
  let normalValueText = explicit ?? resultOptions[0] ?? null;
  if (!normalValueText) {
    normalValueText = 'Normal';
    notes.push({
      level: 'generated',
      path,
      detail:
        'qualitative reference had no normal-value text; defaulted to "Normal"',
    });
  }
  return {
    gender: mapRefGender(ref.gender),
    ageFrom: ageVal.ageFrom,
    ageFromUnit: ageVal.ageFromUnit,
    ageTo: ageVal.ageTo,
    ageToUnit: ageVal.ageToUnit,
    normalValueText: normalValueText.slice(0, 255),
    displayOfReferenceRange: explicit?.slice(0, 255) ?? undefined,
    // Client #6: preserve the legacy per-reference note.
    notes: str(ref.notes)?.slice(0, 1000) ?? undefined,
    sortOrder: idx,
  };
}
function firstStyle(refs: LegacyReference[]): unknown {
  for (const r of refs) {
    if (str(r.reference_style_option)) return r.reference_style_option;
  }
  return null;
}

/** Raw HTML preserved verbatim (trimmed only) for the TinyEditor rich-text fields
 *  (§1/§3). The target columns are `text` and the service call bypasses the HTTP
 *  sanitiser, so the original markup is kept exactly. */
function rawHtml(v: unknown): string | undefined {
  return str(v) ?? undefined;
}

/** §8: a single unstratified reference range carrying ONLY the parameter-level
 *  lower/upper limit (EZHT `result.lower_limit` / `upper_limit`). The age/gender
 *  stratified ranges are deferred to the separate reference-range exercise (§2). */
function buildBasicRange(
  result: LegacyResult,
): LabTestReferenceRangeDto | null {
  const lower = num(result.lower_limit);
  const upper = num(result.upper_limit);
  if (lower === null && upper === null) return null;
  return {
    gender: ReferenceGender.ALL,
    unit: str(result.unit)?.slice(0, 255) ?? undefined,
    // Unstratified param-level range → no age restriction (all ages) → NULL.
    ageFrom: null,
    ageFromUnit: null,
    ageTo: null,
    ageToUnit: null,
    lowerLimit: lower ?? undefined,
    upperLimit: upper ?? undefined,
    isDefault: true,
    sortOrder: 0,
  };
}

/** §9: every distinct unit applicable to a result — its own `unit` plus every
 *  unit used on its (critical) reference rows — joined for `allowableUnits`. */
function collectAllowableUnits(result: LegacyResult): string | undefined {
  const refs = [
    ...asArray(result.references),
    ...asArray(result.critical_references),
  ] as LegacyReference[];
  const units: string[] = [];
  const seen = new Set<string>();
  const add = (u: string | null): void => {
    if (u && !seen.has(u.toLowerCase())) {
      seen.add(u.toLowerCase());
      units.push(u);
    }
  };
  add(str(result.unit));
  for (const r of refs) add(str(r.unit));
  const joined = units.join(', ');
  return joined ? joined.slice(0, 255) : undefined;
}

/** Whether a legacy reference resolves to a NUMERIC bound (→ a reference range)
 *  vs. a text-only reference (→ a qualitative reference value). Client #8. */
function refHasNumericBound(ref: LegacyReference): boolean {
  const { lower, upper } = resolveValueLimits(
    num(ref.range_value_min),
    (str(ref.range_value_min_option) ?? '').trim(),
    num(ref.range_value_max),
    (str(ref.range_value_max_option) ?? '').trim(),
  );
  return lower !== undefined || upper !== undefined;
}

// ── critical (panic) ranges ──────────────────────────────────────────────────
/**
 * Resolve a legacy CRITICAL reference's value fields to panic thresholds
 * `{ criticalMin, criticalMax }`. EZHT stores a critical band as
 * `[range_value_min, range_value_max]` = `[critical-low, critical-high]`
 * (confirmed from business data: Glucose `[40, 400]`, Creatinine `[0, 5]`).
 * Operators are honoured for the rare single-sided critical.
 */
function resolveCriticalLimits(ref: LegacyReference): {
  criticalMin?: number;
  criticalMax?: number;
} {
  const minVal = num(ref.range_value_min);
  const maxVal = num(ref.range_value_max);
  const minOp = (str(ref.range_value_min_option) ?? '').trim().toLowerCase();
  const maxOp = (str(ref.range_value_max_option) ?? '').trim().toLowerCase();
  if (minVal !== null && maxVal !== null) {
    return minVal <= maxVal
      ? { criticalMin: minVal, criticalMax: maxVal }
      : { criticalMin: maxVal, criticalMax: minVal };
  }
  if (minVal !== null) {
    // Lone lower value (or `<`/`=`) → critical-low; `>`/`>=` → critical-high.
    if (minOp === '>' || minOp === '>=') return { criticalMax: minVal };
    return { criticalMin: minVal };
  }
  if (maxVal !== null) {
    if (maxOp === '<' || maxOp === '<=') return { criticalMin: maxVal };
    return { criticalMax: maxVal };
  }
  return {};
}

interface CriticalBand {
  gender: ReferenceGender;
  from: AgeBound;
  to: AgeBound;
  criticalMin?: number;
  criticalMax?: number;
}

/**
 * Apply EZHT `critical_references` onto the already-built numeric reference
 * ranges (client 2026-12-22): each critical band's `[min, max]` becomes
 * `criticalMin` / `criticalMax` on every normal range it covers — matched by
 * gender + overlapping age band (an unstratified critical covers all ranges).
 * A side is written ONLY when it satisfies the DB invariant
 * `criticalMin ≤ lowerLimit` / `criticalMax ≥ upperLimit` (mirrors
 * `LabTestService.assertRange`); otherwise that side is skipped and noted.
 * @returns the number of ranges that received at least one critical bound.
 */
function applyCriticalRanges(
  ranges: LabTestReferenceRangeDto[],
  criticalRefs: LegacyReference[],
  notes: FieldNote[],
  path: string,
): number {
  const bands: CriticalBand[] = criticalRefs
    .map((ref, i): CriticalBand | null => {
      const lim = resolveCriticalLimits(ref);
      if (lim.criticalMin === undefined && lim.criticalMax === undefined) {
        return null;
      }
      const age = resolveAge(ref, notes, `${path}.critical[${i}]`);
      // NULL (no age restriction) → the all-ages band 0..999 for overlap matching,
      // so an unstratified critical still covers every normal range.
      return {
        gender: mapRefGender(ref.gender),
        from: {
          value: age.ageFrom ?? 0,
          unit: age.ageFromUnit ?? AgeUnit.YEARS,
        },
        to: { value: age.ageTo ?? 999, unit: age.ageToUnit ?? AgeUnit.YEARS },
        ...lim,
      };
    })
    .filter((b): b is CriticalBand => b !== null);
  if (!bands.length) return 0;

  let applied = 0;
  for (const r of ranges) {
    const rFrom = boundFrom(r);
    const rTo = boundTo(r);
    const band = bands.find(
      (b) =>
        gendersOverlap(b.gender, r.gender) &&
        classifyAgeOverlap(rFrom, rTo, b.from, b.to) !== 'none',
    );
    if (!band) continue;
    let touched = false;
    if (band.criticalMin !== undefined) {
      if (r.lowerLimit === undefined || band.criticalMin <= r.lowerLimit) {
        r.criticalMin = band.criticalMin;
        touched = true;
      } else {
        notes.push({
          level: 'dropped',
          path,
          detail: `critical-low ${band.criticalMin} not applied (above lower limit ${r.lowerLimit})`,
        });
      }
    }
    if (band.criticalMax !== undefined) {
      if (r.upperLimit === undefined || band.criticalMax >= r.upperLimit) {
        r.criticalMax = band.criticalMax;
        touched = true;
      } else {
        notes.push({
          level: 'dropped',
          path,
          detail: `critical-high ${band.criticalMax} not applied (below upper limit ${r.upperLimit})`,
        });
      }
    }
    if (touched) applied += 1;
  }
  return applied;
}

// ── parameter builder ────────────────────────────────────────────────────────
function buildParam(
  result: LegacyResult,
  sampleMethod: unknown,
  groupName: string | undefined,
  usedCodes: Set<string>,
  sortOrder: number,
  notes: FieldNote[],
  path: string,
): LabTestResultParamDto | null {
  const name = str(result.name);
  if (!name) {
    notes.push({
      level: 'dropped',
      path,
      detail: 'result had no name; parameter skipped',
    });
    return null;
  }
  const options = toStringArray(result.result_options);
  const formula = str(result.formula);
  const refs = asArray(result.references) as LegacyReference[];

  // Client #8: a parameter may carry BOTH numeric ranges and qualitative values.
  // Route each reference by whether it resolves to a numeric bound.
  const numericRefs = refs.filter(refHasNumericBound);
  const textRefs = refs.filter((r) => !refHasNumericBound(r));
  const hasBasic = buildBasicRange(result) !== null;
  const resultType =
    numericRefs.length > 0 || hasBasic
      ? ResultType.QUANTITATIVE
      : textRefs.length > 0 || options.length > 0
        ? ResultType.QUALITATIVE
        : ResultType.QUANTITATIVE;
  notes.push({
    level: 'inferred',
    path: `${path}.resultType`,
    detail: `result type ${resultType} (${numericRefs.length} numeric range(s), ${textRefs.length} text value(s), ${options.length} option(s))`,
  });

  let code = slug(name);
  let n = 2;
  while (usedCodes.has(code)) {
    code = `${slug(name).slice(0, 46)}_${n}`;
    n += 1;
  }
  usedCodes.add(code);
  notes.push({
    level: 'generated',
    path: `${path}.parameterCode`,
    detail: `parameter code "${code}" generated (legacy stores no code)`,
  });

  const method = str(sampleMethod);
  if (method) {
    notes.push({
      level: 'approximated',
      path: `${path}.method`,
      detail:
        'sample-level method copied onto the parameter (legacy has no per-parameter method)',
    });
  }
  if (hasHtml(result.notes)) {
    notes.push({
      level: 'approximated',
      path: `${path}.notes`,
      detail: 'HTML notes flattened to plain text',
    });
  }

  // §4: the formula is NOT migrated anywhere (left empty, parameter stays
  // MEASURED) — recorded in the report only.
  if (formula) {
    notes.push({
      level: 'dropped',
      path: `${path}.formula`,
      detail: `formula "${formula}" not migrated (§4: left empty; parameter kept MEASURED)`,
    });
  }

  const param: LabTestResultParamDto = {
    parameterName: name.slice(0, 255),
    parameterCode: code.slice(0, 50),
    reportingUnit: str(result.unit)?.slice(0, 100) ?? undefined,
    // §9: every unit applicable to this result (own unit + reference units).
    allowableUnits: collectAllowableUnits(result),
    resultType,
    parameterType: ParameterType.MEASURED,
    method: method?.slice(0, 255) ?? undefined,
    groupName: (str(result.group_name) ?? groupName)?.slice(0, 255),
    resultSuggestions: options.length ? options : undefined,
    defaultValue: str(result.value) ?? undefined,
    notes: stripHtml(result.notes) ?? undefined,
    abnormalFlagLogic: mapStyle(firstStyle(refs)),
    sortOrder,
  };

  // Client #8: a parameter can carry numeric reference RANGES and qualitative
  // reference VALUES at the same time — migrate both.
  const ranges = numericRefs.map((r, i) =>
    buildRange(r, i, str(result.unit), notes, `${path}.references[${i}]`),
  );
  if (!ranges.length) {
    const basic = buildBasicRange(result);
    if (basic) ranges.push(basic);
  }
  // Client #7 (Option B): skip only the offending ranges; keep the rest.
  const validRanges = sanitizeRanges(ranges, notes, path);
  markRangeDefaults(validRanges);

  // Client 2026-12-22: migrate critical (panic) ranges onto the numeric ranges
  // as criticalMin/criticalMax (EZHT stores them as a separate list).
  const criticalRefs = asArray(result.critical_references) as LegacyReference[];
  if (criticalRefs.length) {
    if (validRanges.length) {
      const n = applyCriticalRanges(validRanges, criticalRefs, notes, path);
      if (n > 0) {
        notes.push({
          level: 'approximated',
          path: `${path}.critical_references`,
          detail: `critical range migrated onto ${n} reference range(s)`,
        });
      }
    } else {
      notes.push({
        level: 'dropped',
        path: `${path}.critical_references`,
        detail:
          'critical range present but parameter has no numeric reference range to attach it to',
      });
    }
  }

  if (validRanges.length) param.referenceRanges = validRanges;

  const values = textRefs.map((r, i) =>
    buildValue(r, i, options, notes, `${path}.values[${i}]`),
  );
  if (values.length) param.referenceValues = values;

  return param;
}

// ── sample builder ───────────────────────────────────────────────────────────
function buildSample(
  sample: LegacySample,
  isDefault: boolean,
  isFasting: boolean,
  notes: FieldNote[],
  path: string,
): LabTestSampleDto {
  const container = mapContainer(sample.vial_type);
  if (container.mappedToOther) {
    notes.push({
      level: 'approximated',
      path: `${path}.vial_type`,
      detail: `vial type "${str(sample.vial_type)}" not recognised; set to OTHER`,
    });
  }
  // §3: Notes (sample_note) → Sample Handling Instructions, with the collection
  // instruction / special handling / rejection criteria appended after it.
  const handling =
    [
      stripHtml(sample.sample_note),
      str(sample.instruction),
      str(sample.special_handling),
      str(sample.rejection_criteria)
        ? `Rejection: ${str(sample.rejection_criteria)}`
        : null,
    ]
      .filter((x): x is string => !!x)
      .join('\n') || undefined;

  const lp = boolFrom(sample.light_protection);
  return {
    sampleName: str(sample.name)?.slice(0, 100) ?? undefined,
    sampleType: str(sample.sample_type)?.slice(0, 100) ?? undefined,
    sampleSize:
      (
        str(sample.sample_size) ??
        str(sample.specimen_size) ??
        str(sample.min_sample_size)
      )?.slice(0, 100) ?? undefined,
    transportTemperature:
      str(sample.transport_temperature)?.slice(0, 100) ?? undefined,
    stability: str(sample.stability)?.slice(0, 255) ?? undefined,
    sampleHandlingInstructions: handling,
    containerType: container.container,
    isLightProtection: lp === true ? true : undefined,
    // §7: Yes when the test name contains "fasting" (case-insensitive).
    isFastingRequired: isFasting ? true : undefined,
    isDefault,
  };
}

// ── price mapping (rupees → integer minor units) ─────────────────────────────
function mapPrices(
  row: LegacyLabTestRow,
  notes: FieldNote[],
): Partial<CreateLabTestDto> {
  const scale = (v: string | null): number | null => {
    const n = num(v);
    return n === null || n < 0 ? null : Math.round(n * 100);
  };
  const minRaw = scale(row.price_min);
  const maxRaw = scale(row.price_max);
  const msrpRaw = scale(row.price_msrp);
  const originalRaw = scale(row.price_original);
  const franchise = scale(row.franchise_price);

  const out: Partial<CreateLabTestDto> = {};
  // The target enforces priceMinimum ≤ priceMaximum ≤ priceMsrp (MSRP is the
  // ceiling); legacy has no such rule. If we set ANY of the three we must set all
  // three consistently (an unset one defaults to 0 in the DB and would trip the
  // check), so normalize the whole band whenever a band value is present.
  if (minRaw !== null || maxRaw !== null || msrpRaw !== null) {
    let minimum = minRaw ?? 0;
    let maximum = maxRaw ?? Math.max(minimum, msrpRaw ?? 0);
    if (minimum > maximum) [minimum, maximum] = [maximum, minimum];
    const msrp = Math.max(msrpRaw ?? 0, maximum); // MSRP must be the ceiling
    out.priceMinimum = minimum;
    out.priceMaximum = maximum;
    out.priceMsrp = msrp;

    const wasOrdered =
      minRaw !== null &&
      maxRaw !== null &&
      msrpRaw !== null &&
      minRaw <= maxRaw &&
      maxRaw <= msrpRaw;
    notes.push({
      level: 'approximated',
      path: 'price',
      detail: wasOrdered
        ? 'prices scaled ×100 to minor units'
        : 'prices scaled ×100 and normalized to satisfy min ≤ max ≤ MSRP (legacy ordering differs)',
    });
  }
  if (originalRaw !== null) out.priceOriginal = originalRaw;
  if (franchise !== null) out.franchisePrice = franchise;
  return out;
}

/** The service requires exactly one Default range per (method, unit, gender,
 *  age-band) group when a group has more than one range. Mark the first of each
 *  group as the Default so a migrated test always validates. */
function markRangeDefaults(ranges: LabTestReferenceRangeDto[]): void {
  const seen = new Set<string>();
  for (const r of ranges) {
    // Same grouping as LabTestService.assertAdapterDefaultsPresent (normalizeUnit
    // + ageRangeKey) so exactly one Default lands per group.
    const key = [
      r.labAdapterId ?? '',
      (r.method ?? '').trim(),
      normalizeUnit(r.unit),
      r.gender ?? ReferenceGender.ALL,
      ageRangeKey(boundFrom(r), boundTo(r)),
    ].join('|');
    r.isDefault = !seen.has(key);
    seen.add(key);
  }
}

// ── top-level transform ──────────────────────────────────────────────────────
/**
 * Transform one legacy lab test into a {@link CreateLabTestDto} + field notes.
 * @param row the coerced `lab_test` row.
 * @param decoded the parsed `sample_meta` array (empty array if it was blank).
 * @returns the create DTO, the field-level notes, and the legacy `item_type`.
 */
export function transformLabTest(
  row: LegacyLabTestRow,
  decoded: LegacySample[],
  deptMap?: Map<number, string>,
): TransformResult {
  const notes: FieldNote[] = [];

  const rawName = s(row.name);
  let testName = (rawName ?? `Test ${row.id}`).slice(0, 255);
  if (!rawName) {
    notes.push({
      level: 'generated',
      path: 'name',
      detail: `test had no name; defaulted to "${testName}"`,
    });
  }
  if (testName.length < 2) testName = testName.padEnd(2, '.');

  const baseCode =
    (s(row.code) ?? slug(rawName ?? `EZT ${row.id}`)).slice(0, 50) ||
    `EZT_${row.id}`;
  if (!s(row.code)) {
    notes.push({
      level: 'generated',
      path: 'code',
      detail: `test code "${baseCode}" generated`,
    });
  }

  const dto: CreateLabTestDto = {
    testName,
    testCode: baseCode,
    samples: [],
  };

  dto.aka = s(row.aka)?.slice(0, 255) ?? undefined;
  const loinc = s(row.lonic_code);
  if (loinc) {
    dto.loincCode = loinc.slice(0, 50);
    if (loinc.length > 50) {
      notes.push({
        level: 'approximated',
        path: 'lonic_code',
        detail: 'LOINC code truncated to 50 chars',
      });
    }
  }
  const tags = (s(row.tags) ?? '')
    .split(/[,;|]/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tags.length) dto.clinicalTags = tags;

  // TAT (Weeks → Days)
  const tatMin = intOf(row.completion_time_min);
  const tatMinU = mapTatUnit(row.completion_time_min_type);
  if (tatMin !== null && tatMinU) {
    dto.tatMinValue = tatMin * tatMinU.factor;
    dto.tatMinUnit = tatMinU.unit;
    if (tatMinU.factor !== 1) {
      notes.push({
        level: 'approximated',
        path: 'completion_time_min_type',
        detail: 'TAT unit "Weeks" converted to Days',
      });
    }
  }
  const tatMax = intOf(row.completion_time_max);
  const tatMaxU = mapTatUnit(row.completion_time_max_type);
  if (tatMax !== null && tatMaxU) {
    dto.tatMaxValue = tatMax * tatMaxU.factor;
    dto.tatMaxUnit = tatMaxU.unit;
    if (tatMaxU.factor !== 1) {
      notes.push({
        level: 'approximated',
        path: 'completion_time_max_type',
        detail: 'TAT unit "Weeks" converted to Days',
      });
    }
  }

  Object.assign(dto, mapPrices(row, notes));

  const pub = boolFrom(row.is_public);
  if (pub !== null) dto.isEnableCms = pub;
  const billOnly = boolFrom(row.is_bill_only);
  if (billOnly !== null) dto.isBillOnlyTest = billOnly;
  const disableDiscount = boolFrom(row.disable_discount);
  if (disableDiscount !== null) dto.isAllowDiscounts = !disableDiscount;
  const dummy = boolFrom(row.is_dummy);
  if (dummy) {
    dto.isSampleFlow = false;
    notes.push({
      level: 'approximated',
      path: 'is_dummy',
      detail: 'legacy "no sample required" → isSampleFlow=false',
    });
  }
  const active = boolFrom(row.status);
  if (active !== null) dto.isActive = active;

  // §7: fixed defaults for every migrated test.
  dto.scheduleDays = [
    DayOfWeek.MONDAY,
    DayOfWeek.TUESDAY,
    DayOfWeek.WEDNESDAY,
    DayOfWeek.THURSDAY,
    DayOfWeek.FRIDAY,
    DayOfWeek.SATURDAY,
    DayOfWeek.SUNDAY,
  ];
  // §7: Emergency Price = Price Max (after price normalization).
  if (dto.priceMaximum !== undefined) dto.emergencyPrice = dto.priceMaximum;

  // §1 + §3: rich-text notes (raw HTML preserved). EZHT has one sample per test,
  // so the first sample's interpretation / comment / reference map to the test.
  const first = decoded[0];
  const interpretation = first
    ? rawHtml(first.result_interpretation)
    : undefined;
  if (interpretation) dto.interpretationOfResults = interpretation;
  // Remarks = sample Comment + the test's technical_info (appended, §3 answer).
  const remarks = [
    first ? rawHtml(first.sample_comment) : undefined,
    rawHtml(row.technical_info),
  ]
    .filter((x): x is string => !!x)
    .join('\n');
  if (remarks) dto.remarks = remarks;
  // References = sample Reference (§3).
  const references = first ? rawHtml(first.sample_reference) : undefined;
  if (references) dto.references = references;
  // Useful For = patient_info (§3 answer).
  const usefulFor = rawHtml(row.patient_info);
  if (usefulFor) dto.usefulFor = usefulFor;

  // Department (client 2026-12-21): resolve the legacy department_id to a
  // kalnostics department id via the find-or-create map the runner built.
  if (row.department_id) {
    const deptId = deptMap?.get(row.department_id);
    if (deptId) {
      dto.departmentId = deptId;
    } else {
      notes.push({
        level: 'dropped',
        path: 'department_id',
        detail: `legacy department ${row.department_id} not resolved to a kalnostics department`,
      });
    }
  }

  if (s(row.primary_category)) {
    notes.push({
      level: 'dropped',
      path: 'primary_category',
      detail: `category "${s(row.primary_category)}" not migrated (category mapping not in scope)`,
    });
  }

  // samples + flattened params
  const isFasting = testName.toLowerCase().includes('fasting');
  const usedCodes = new Set<string>();
  const outSamples: LabTestSampleDto[] = [];
  const outParams: LabTestResultParamDto[] = [];
  decoded.forEach((sample, si) => {
    const path = `sample[${si}]`;
    outSamples.push(buildSample(sample, si === 0, isFasting, notes, path));
    const groupName = s(sample.name) ?? undefined;
    const results = asArray(sample.results) as LegacyResult[];
    results.forEach((res, ri) => {
      const p = buildParam(
        res,
        sample.method,
        groupName,
        usedCodes,
        outParams.length,
        notes,
        `${path}.results[${ri}]`,
      );
      if (p) outParams.push(p);
    });
  });

  if (outSamples.length === 0) {
    outSamples.push({
      sampleName: 'Sample',
      isDefault: true,
      isFastingRequired: isFasting ? true : undefined,
    });
    notes.push({
      level: 'generated',
      path: 'samples',
      detail:
        'legacy test had no samples; a default sample was synthesized (target requires ≥1)',
    });
  }
  dto.samples = outSamples;
  if (outParams.length) dto.resultParams = outParams;

  return { dto, notes, itemType: s(row.item_type) ?? 'diagnostic' };
}
