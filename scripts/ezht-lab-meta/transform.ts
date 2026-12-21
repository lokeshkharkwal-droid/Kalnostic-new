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

import type { CreateLabTestDto } from '../../src/modules/lab-test/dto/create-lab-test.dto';
import type { LabTestSampleDto } from '../../src/modules/lab-test/dto/lab-test-sample.dto';
import type { LabTestResultParamDto } from '../../src/modules/lab-test/dto/lab-test-result-param.dto';
import type { LabTestReferenceRangeDto } from '../../src/modules/lab-test/dto/lab-test-reference-range.dto';
import type { LabTestReferenceValueDto } from '../../src/modules/lab-test/dto/lab-test-reference-value.dto';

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
  if (v === null || v === undefined) return null;
  const t = String(v).trim().toLowerCase();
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
  for (const [re, c] of table) if (re.test(t)) return { container: c, mappedToOther: false };
  return { container: ContainerType.OTHER, mappedToOther: true };
}
/** Map a legacy reference style to an AbnormalFlag (HIGH_LOW styles downgraded
 *  so the QUANTITATIVE-only CHECK constraint can never be tripped). */
function mapStyle(v: unknown): AbnormalFlag | undefined {
  // Strip every non-letter (incl. underscores) so "red_bold" → "redbold" matches.
  const t = (str(v) ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (t === '' || t === 'none') return undefined;
  if (t.includes('redbold') || t.includes('boldred')) return AbnormalFlag.BOLD_AND_RED;
  if (t.includes('redhighlow') || t.includes('redhigh')) return AbnormalFlag.BOLD_AND_RED;
  if (t.includes('bold')) return AbnormalFlag.BOLD_ONLY;
  if (t.includes('italic')) return AbnormalFlag.ITALIC;
  if (t.includes('red')) return AbnormalFlag.RED_ONLY;
  return undefined;
}

// ── reference range / value builders ─────────────────────────────────────────
function isPlainOp(op: string): boolean {
  return op === '' || op === '-' || op === '=';
}
function deriveDisplay(
  minOp: string,
  minVal: number | null,
  maxOp: string,
  maxVal: number | null,
): string | null {
  if ((minOp === '%' || maxOp === '%') && minVal !== null) return `${minVal}%`;
  if (minOp === '+-' && minVal !== null && maxVal !== null) return `${minVal} ± ${maxVal}`;
  if (minVal !== null && maxVal !== null) return `${minVal} - ${maxVal}`;
  if (minVal !== null) return `${minOp || '>'}${minVal}`.trim();
  if (maxVal !== null) return `${maxOp || '<'}${maxVal}`.trim();
  return null;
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

  let lowerLimit: number | undefined;
  let upperLimit: number | undefined;
  if (minVal !== null && isPlainOp(minOp)) lowerLimit = minVal;
  if (maxVal !== null && isPlainOp(maxOp)) upperLimit = maxVal;
  if (minVal !== null && (minOp === '>' || minOp === '>=')) {
    lowerLimit = minVal;
    notes.push({
      level: 'approximated',
      path: `${path}.range_value_min_option`,
      detail: `operator "${minOp}" kept as a plain numeric lower limit (${minVal}); operator semantics not preserved`,
    });
  }
  if (maxVal !== null && (maxOp === '<' || maxOp === '<=')) {
    upperLimit = maxVal;
    notes.push({
      level: 'approximated',
      path: `${path}.range_value_max_option`,
      detail: `operator "${maxOp}" kept as a plain numeric upper limit (${maxVal}); operator semantics not preserved`,
    });
  }
  if (['%', '+-'].includes(minOp) || ['%', '+-'].includes(maxOp)) {
    lowerLimit = undefined;
    upperLimit = undefined;
    notes.push({
      level: 'approximated',
      path,
      detail: `range operator "${minOp || maxOp}" cannot be a numeric band; preserved as display text only`,
    });
  }

  const from = convertAge(ref.age_range_min, ref.age_range_min_type);
  const to = convertAge(ref.age_range_max, ref.age_range_max_type);
  if (from?.weeksConverted || to?.weeksConverted) {
    notes.push({
      level: 'approximated',
      path: `${path}.age_range_type`,
      detail: 'age unit "Weeks" converted to Days (target AgeUnit has no WEEKS)',
    });
  }
  const ageOpt = str(ref.age_range_option);
  if (ageOpt && !['>', '<', '=', '>=', '<=', '-'].includes(ageOpt)) {
    notes.push({
      level: 'dropped',
      path: `${path}.age_range_option`,
      detail: `categorical age band "${ageOpt}" has no numeric target; dropped`,
    });
  }
  const genderOpt = str(ref.gender_option);
  if (genderOpt && !['>', '<', '=', '>=', '<='].includes(genderOpt)) {
    notes.push({
      level: 'dropped',
      path: `${path}.gender_option`,
      detail: `categorical option "${genderOpt}" has no target; dropped`,
    });
  }

  const display =
    str(ref.display_reference_range) ??
    str(ref.display_range) ??
    deriveDisplay(minOp, minVal, maxOp, maxVal);

  return {
    gender: mapRefGender(ref.gender),
    unit: str(ref.unit)?.slice(0, 255) ?? defaultUnit?.slice(0, 255) ?? undefined,
    ageFrom: from?.value ?? 0,
    ageFromUnit: from?.unit ?? AgeUnit.YEARS,
    ageTo: to?.value ?? 999,
    ageToUnit: to?.unit ?? AgeUnit.YEARS,
    lowerLimit,
    upperLimit,
    displayOfReferenceRange: display?.slice(0, 255) ?? undefined,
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
  const from = convertAge(ref.age_range_min, ref.age_range_min_type);
  const to = convertAge(ref.age_range_max, ref.age_range_max_type);
  const explicit = str(ref.display_reference_range) ?? str(ref.display_range);
  let normalValueText = explicit ?? resultOptions[0] ?? null;
  if (!normalValueText) {
    normalValueText = 'Normal';
    notes.push({
      level: 'generated',
      path,
      detail: 'qualitative reference had no normal-value text; defaulted to "Normal"',
    });
  }
  return {
    gender: mapRefGender(ref.gender),
    ageFrom: from?.value ?? 0,
    ageFromUnit: from?.unit ?? AgeUnit.YEARS,
    ageTo: to?.value ?? 999,
    ageToUnit: to?.unit ?? AgeUnit.YEARS,
    normalValueText: normalValueText.slice(0, 255),
    displayOfReferenceRange: explicit?.slice(0, 255) ?? undefined,
    sortOrder: idx,
  };
}
/** First numeric {min,max} across a list of (critical) references. */
function firstNumericRange(
  refs: LegacyReference[],
): { min: number | null; max: number | null } | null {
  for (const r of refs) {
    const min = num(r.range_value_min);
    const max = num(r.range_value_max);
    if (min !== null || max !== null) return { min, max };
  }
  return null;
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
function buildBasicRange(result: LegacyResult): LabTestReferenceRangeDto | null {
  const lower = num(result.lower_limit);
  const upper = num(result.upper_limit);
  if (lower === null && upper === null) return null;
  return {
    gender: ReferenceGender.ALL,
    unit: str(result.unit)?.slice(0, 255) ?? undefined,
    ageFrom: 0,
    ageFromUnit: AgeUnit.YEARS,
    ageTo: 999,
    ageToUnit: AgeUnit.YEARS,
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
    notes.push({ level: 'dropped', path, detail: 'result had no name; parameter skipped' });
    return null;
  }
  const options = toStringArray(result.result_options);
  const formula = str(result.formula);
  const resultType = options.length > 0 ? ResultType.QUALITATIVE : ResultType.QUANTITATIVE;
  notes.push({
    level: 'inferred',
    path: `${path}.resultType`,
    detail: `result type inferred as ${resultType} (${options.length ? 'has result options' : 'numeric / no options'})`,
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
      detail: 'sample-level method copied onto the parameter (legacy has no per-parameter method)',
    });
  }
  if (hasHtml(result.notes)) {
    notes.push({
      level: 'approximated',
      path: `${path}.notes`,
      detail: 'HTML notes flattened to plain text',
    });
  }

  const refs = asArray(result.references) as LegacyReference[];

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

  const crit = firstNumericRange(asArray(result.critical_references) as LegacyReference[]);
  if (crit) {
    if (crit.min !== null) param.criticalMin = crit.min;
    if (crit.max !== null) param.criticalMax = crit.max;
  }

  if (resultType === ResultType.QUANTITATIVE) {
    // §2 + §8: the age/gender stratified reference ranges are PENDING (migrated
    // in a separate exercise). Here we create only ONE basic range from the
    // parameter-level lower/upper limit, when present.
    const basic = buildBasicRange(result);
    if (basic) {
      param.referenceRanges = [basic];
      notes.push({
        level: 'inferred',
        path: `${path}.referenceRanges`,
        detail: 'basic range built from result lower/upper limit; stratified ranges left Pending (§2)',
      });
    } else if (refs.length) {
      notes.push({
        level: 'dropped',
        path: `${path}.references`,
        detail: `${refs.length} stratified reference range(s) left Pending — separate migration (§2)`,
      });
    }
  } else {
    // §2: qualitative reference VALUES are migrated now.
    const values = refs.map((r, i) =>
      buildValue(r, i, options, notes, `${path}.references[${i}]`),
    );
    if (values.length) param.referenceValues = values;
  }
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
      str(sample.rejection_criteria) ? `Rejection: ${str(sample.rejection_criteria)}` : null,
    ]
      .filter((x): x is string => !!x)
      .join('\n') || undefined;

  const lp = boolFrom(sample.light_protection);
  return {
    sampleName: str(sample.name)?.slice(0, 100) ?? undefined,
    sampleType: str(sample.sample_type)?.slice(0, 100) ?? undefined,
    sampleSize:
      (str(sample.sample_size) ?? str(sample.specimen_size) ?? str(sample.min_sample_size))?.slice(0, 100) ?? undefined,
    transportTemperature: str(sample.transport_temperature)?.slice(0, 100) ?? undefined,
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
      minRaw !== null && maxRaw !== null && msrpRaw !== null &&
      minRaw <= maxRaw && maxRaw <= msrpRaw;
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
    const key = [
      r.method ?? '',
      (r.unit ?? '').toLowerCase().trim(),
      r.gender ?? 'ALL',
      `${r.ageFrom ?? 0}${r.ageFromUnit ?? 'YEARS'}`,
      `${r.ageTo ?? 999}${r.ageToUnit ?? 'YEARS'}`,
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
): TransformResult {
  const notes: FieldNote[] = [];

  const rawName = s(row.name);
  let testName = (rawName ?? `Test ${row.id}`).slice(0, 255);
  if (!rawName) {
    notes.push({ level: 'generated', path: 'name', detail: `test had no name; defaulted to "${testName}"` });
  }
  if (testName.length < 2) testName = testName.padEnd(2, '.');

  const baseCode = ((s(row.code) ?? slug(rawName ?? `EZT ${row.id}`)).slice(0, 50)) || `EZT_${row.id}`;
  if (!s(row.code)) {
    notes.push({ level: 'generated', path: 'code', detail: `test code "${baseCode}" generated` });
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
      notes.push({ level: 'approximated', path: 'lonic_code', detail: 'LOINC code truncated to 50 chars' });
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
      notes.push({ level: 'approximated', path: 'completion_time_min_type', detail: 'TAT unit "Weeks" converted to Days' });
    }
  }
  const tatMax = intOf(row.completion_time_max);
  const tatMaxU = mapTatUnit(row.completion_time_max_type);
  if (tatMax !== null && tatMaxU) {
    dto.tatMaxValue = tatMax * tatMaxU.factor;
    dto.tatMaxUnit = tatMaxU.unit;
    if (tatMaxU.factor !== 1) {
      notes.push({ level: 'approximated', path: 'completion_time_max_type', detail: 'TAT unit "Weeks" converted to Days' });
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
    notes.push({ level: 'approximated', path: 'is_dummy', detail: 'legacy "no sample required" → isSampleFlow=false' });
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
  const interpretation = first ? rawHtml(first.result_interpretation) : undefined;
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

  if (s(row.primary_category)) {
    notes.push({
      level: 'dropped',
      path: 'primary_category',
      detail: `classification "${s(row.primary_category)}" not migrated (§4/§5: left empty, department pending)`,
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
      const p = buildParam(res, sample.method, groupName, usedCodes, outParams.length, notes, `${path}.results[${ri}]`);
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
      detail: 'legacy test had no samples; a default sample was synthesized (target requires ≥1)',
    });
  }
  dto.samples = outSamples;
  if (outParams.length) dto.resultParams = outParams;

  return { dto, notes, itemType: s(row.item_type) ?? 'diagnostic' };
}
