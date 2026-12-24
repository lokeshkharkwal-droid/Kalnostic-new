/**
 * Shapes of the legacy EzHealthTrack `lab_test.sample_meta` JSON (and the columns
 * on the `lab_test` row itself). Every field is modelled as optional `unknown`
 * because the legacy blob is sparsely + inconsistently filled — callers MUST coerce
 * each value (via `str`/`num` in `transform.ts`) rather than trust a type here.
 *
 * Structure (confirmed from `sampleUpdateV3.php` window.default_* definitions):
 *   sample_meta: LegacySample[]        // one per required sample
 *     └ results: LegacyResult[]        // the parameters/analytes of that sample
 *         └ references: LegacyReference[]         // normal ranges (age/gender bands)
 *         └ critical_references: LegacyReference[] // critical ranges
 */

/** A single normal/critical reference row inside a result's `references[]`. */
export interface LegacyReference {
  gender?: unknown;
  gender_option?: unknown;
  age_range_required?: unknown;
  unit?: unknown;
  age_range_min?: unknown;
  age_range_max?: unknown;
  age_range_min_type?: unknown;
  age_range_max_type?: unknown;
  age_range_option?: unknown;
  range_value_min?: unknown;
  range_value_min_option?: unknown;
  range_value_max?: unknown;
  range_value_max_option?: unknown;
  normal_range_option?: unknown;
  display_reference_range?: unknown;
  reference_style_option?: unknown;
  display_range?: unknown;
  notes?: unknown;
  adapters?: unknown;
  [k: string]: unknown;
}

/** A single parameter/analyte inside a sample's `results[]`. */
export interface LegacyResult {
  name?: unknown;
  unit?: unknown;
  unit_type?: unknown;
  result_options?: unknown;
  notes?: unknown;
  lower_limit?: unknown;
  upper_limit?: unknown;
  group_name?: unknown;
  formula?: unknown;
  value?: unknown;
  references?: unknown;
  critical_references?: unknown;
  graphes?: unknown;
  [k: string]: unknown;
}

/** A single required sample inside `sample_meta[]`. */
export interface LegacySample {
  name?: unknown;
  method?: unknown;
  result_interpretation?: unknown;
  sample_size?: unknown;
  sample_type?: unknown;
  instruction?: unknown;
  test_category?: unknown;
  sample_note?: unknown;
  sample_reference?: unknown;
  sample_comment?: unknown;
  transport_temperature?: unknown;
  specimen_size?: unknown;
  special_handling?: unknown;
  light_protection?: unknown;
  stability?: unknown;
  rejection_criteria?: unknown;
  min_sample_size?: unknown;
  cpt_code?: unknown;
  vial_type?: unknown;
  instrument?: unknown;
  results?: unknown;
  [k: string]: unknown;
}

/** The subset of `lab_test` columns the transform reads (coerced at the edge). */
export interface LegacyLabTestRow {
  id: number;
  name: string | null;
  aka: string | null;
  code: string | null;
  primary_category: string | null;
  other_category: string | null;
  department_id: number | null;
  completion_time_min: string | null;
  completion_time_min_type: string | null;
  completion_time_max: string | null;
  completion_time_max_type: string | null;
  price_min: string | null;
  price_max: string | null;
  price_msrp: string | null;
  price_original: string | null;
  franchise_price: string | null;
  lonic_code: string | null;
  tags: string | null;
  technical_info: string | null;
  patient_info: string | null;
  item_type: string | null;
  is_public: number | null;
  is_dummy: number | null;
  is_bill_only: number | null;
  disable_discount: number | null;
  status: number | null;
}

/** Severity of a field-level migration note, surfaced in the dry-run report. */
export type NoteLevel = 'generated' | 'inferred' | 'approximated' | 'dropped';

/** One field-level observation about how a value was (or was not) migrated. */
export interface FieldNote {
  level: NoteLevel;
  /** Dotted source path, e.g. `sample[0].results[2].range_value_min_option`. */
  path: string;
  /** Short human explanation of what happened. */
  detail: string;
}
