/**
 * Tests for the legacy "Age Range" checkbox (`age_range_required`) rule added to
 * transform.ts (client 2026-12-22): the checkbox is the source of truth for the
 * NUMERIC age range — unchecked ⇒ no age migrated (NULL), even if stale numeric
 * values are present; the gender_option age CATEGORY is independent and still
 * migrates. "No age restriction" is stored as explicit NULL (columns now nullable).
 */
import { AgeUnit, ReferenceGender } from '@prisma/client';
import { transformLabTest } from './transform';
import type {
  LegacyLabTestRow,
  LegacyReference,
  LegacyResult,
  LegacySample,
} from './sample-meta.types';

function row(): LegacyLabTestRow {
  return {
    id: 1,
    name: 'Test',
    aka: null,
    code: 'TEST',
    primary_category: null,
    other_category: null,
    department_id: null,
    completion_time_min: null,
    completion_time_min_type: null,
    completion_time_max: null,
    completion_time_max_type: null,
    price_min: null,
    price_max: null,
    price_msrp: null,
    price_original: null,
    franchise_price: null,
    lonic_code: null,
    tags: null,
    technical_info: null,
    patient_info: null,
    item_type: 'diagnostic',
    is_public: null,
    is_dummy: null,
    is_bill_only: null,
    disable_discount: null,
    status: 1,
  };
}

/** A numeric normal reference with the given age fields + checkbox state. */
function ref(extra: Partial<LegacyReference>): LegacyReference {
  return {
    gender: 'Both',
    range_value_min: '70',
    range_value_max: '100',
    ...extra,
  };
}

function singleResult(
  references: LegacyReference[],
  extra: Partial<LegacyResult> = {},
): LegacyResult {
  return { name: 'Analyte', unit: 'mg/dL', references, ...extra };
}

/** Transform one test and return its single param's first reference range. */
function firstRange(res: LegacyResult) {
  const decoded: LegacySample[] = [{ name: 'Sample', results: [res] }];
  const { dto, notes } = transformLabTest(row(), decoded);
  const r = dto.resultParams?.[0]?.referenceRanges?.[0];
  return { r, noteDetails: notes.map((n) => n.detail) };
}

function firstValue(res: LegacyResult) {
  const decoded: LegacySample[] = [{ name: 'Sample', results: [res] }];
  const { dto } = transformLabTest(row(), decoded);
  return dto.resultParams?.[0]?.referenceValues?.[0];
}

describe('Age Range checkbox (age_range_required)', () => {
  it('CHECKED + numeric age → migrates the numeric age range', () => {
    const { r } = firstRange(
      singleResult([
        ref({
          age_range_required: 'true',
          age_range_min: '18',
          age_range_min_type: 'Years',
          age_range_max: '60',
          age_range_max_type: 'Years',
        }),
      ]),
    );
    expect(r).toMatchObject({
      ageFrom: 18,
      ageFromUnit: AgeUnit.YEARS,
      ageTo: 60,
      ageToUnit: AgeUnit.YEARS,
    });
  });

  it('UNCHECKED + numeric age present → age is NULL (ignored) and noted', () => {
    const { r, noteDetails } = firstRange(
      singleResult([
        ref({
          age_range_required: false,
          age_range_min: '18',
          age_range_min_type: 'Years',
          age_range_max: '60',
          age_range_max_type: 'Years',
        }),
      ]),
    );
    expect(r?.ageFrom).toBeNull();
    expect(r?.ageFromUnit).toBeNull();
    expect(r?.ageTo).toBeNull();
    expect(r?.ageToUnit).toBeNull();
    expect(
      noteDetails.some((d) => /Age Range checkbox unchecked/.test(d)),
    ).toBe(true);
  });

  it('UNCHECKED + age category still migrates the category (independent control)', () => {
    const { r } = firstRange(
      singleResult([
        ref({ age_range_required: false, gender_option: 'Child' }),
      ]),
    );
    expect(r).toMatchObject({
      ageFrom: 1,
      ageFromUnit: AgeUnit.YEARS,
      ageTo: 17,
      ageToUnit: AgeUnit.YEARS,
    });
  });

  it('CHECKED + category only (no numeric) → migrates the category band', () => {
    const { r } = firstRange(
      singleResult([
        ref({ age_range_required: 'true', gender_option: 'Adult' }),
      ]),
    );
    expect(r).toMatchObject({ ageFrom: 18, ageTo: 120 });
  });

  it('CHECKED + age type "all" → NULL (all ages)', () => {
    const { r } = firstRange(
      singleResult([
        ref({ age_range_required: 'true', age_range_min_type: 'all' }),
      ]),
    );
    expect(r?.ageFrom).toBeNull();
    expect(r?.ageTo).toBeNull();
  });

  it('CHECKED + one-sided "<" → no lower bound (NULL), upper = value', () => {
    const { r } = firstRange(
      singleResult([
        ref({
          age_range_required: 'true',
          age_range_min: '5',
          age_range_min_type: 'Years',
          age_range_option: '<',
        }),
      ]),
    );
    expect(r?.ageFrom).toBeNull();
    expect(r?.ageTo).toBe(5);
    expect(r?.ageToUnit).toBe(AgeUnit.YEARS);
  });

  it('CHECKED + one-sided ">" → lower = value, no upper bound (NULL)', () => {
    const { r } = firstRange(
      singleResult([
        ref({
          age_range_required: 'true',
          age_range_min: '18',
          age_range_min_type: 'Years',
          age_range_option: '>',
        }),
      ]),
    );
    expect(r?.ageFrom).toBe(18);
    expect(r?.ageFromUnit).toBe(AgeUnit.YEARS);
    expect(r?.ageTo).toBeNull();
  });

  it('absent checkbox → defaults to CHECKED (legacy default) and migrates age', () => {
    const { r } = firstRange(
      singleResult([
        ref({
          age_range_min: '18',
          age_range_min_type: 'Years',
          age_range_max: '60',
          age_range_max_type: 'Years',
        }),
      ]),
    );
    expect(r).toMatchObject({ ageFrom: 18, ageTo: 60 });
  });

  it('param-level basic range (no references) → NULL age (all ages)', () => {
    const { r } = firstRange(
      singleResult([], { lower_limit: '70', upper_limit: '100' }),
    );
    expect(r?.lowerLimit).toBe(70);
    expect(r?.ageFrom).toBeNull();
    expect(r?.ageTo).toBeNull();
  });

  it('reference VALUES also respect the checkbox (UNCHECKED → NULL age)', () => {
    const v = firstValue(
      singleResult([
        {
          gender: 'Both',
          range_value_min: 'Positive',
          range_value_min_option: 'text',
          age_range_required: false,
          age_range_min: '18',
          age_range_min_type: 'Years',
        },
      ]),
    );
    expect(v?.gender).toBe(ReferenceGender.ALL);
    expect(v?.ageFrom).toBeNull();
    expect(v?.ageTo).toBeNull();
  });
});
