/**
 * Focused tests for the EZHT → Kalnostics CRITICAL (panic) range migration added
 * to `transform.ts` (client 2026-12-22). Exercises every branch of
 * `resolveCriticalLimits` + `applyCriticalRanges` through the public
 * `transformLabTest`, asserting the DB invariant criticalMin ≤ lowerLimit ≤
 * upperLimit ≤ criticalMax is never violated (the import would otherwise be
 * rejected by LabTestService.assertRange / the CHECK constraints).
 */
import { ReferenceGender } from '@prisma/client';
import { transformLabTest } from './transform';
import type {
  LegacyLabTestRow,
  LegacyReference,
  LegacyResult,
  LegacySample,
} from './sample-meta.types';

// ── builders ─────────────────────────────────────────────────────────────────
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

function normal(
  gender: string,
  vmin: number | null,
  vmax: number | null,
  extra: Partial<LegacyReference> = {},
): LegacyReference {
  return {
    gender,
    range_value_min: vmin === null ? '' : String(vmin),
    range_value_max: vmax === null ? '' : String(vmax),
    ...extra,
  };
}

function crit(
  vmin: number | null,
  vmax: number | null,
  extra: Partial<LegacyReference> = {},
): LegacyReference {
  return {
    ...(vmin === null ? {} : { range_value_min: String(vmin) }),
    ...(vmax === null ? {} : { range_value_max: String(vmax) }),
    ...extra,
  };
}

function result(
  references: LegacyReference[],
  critical_references: LegacyReference[],
  extra: Partial<LegacyResult> = {},
): LegacyResult {
  return {
    name: 'Analyte',
    unit: 'mg/dL',
    references,
    critical_references,
    ...extra,
  };
}

/** Transform a single-param test and return that param's reference ranges + notes. */
function run(res: LegacyResult): {
  ranges: NonNullable<
    ReturnType<typeof transformLabTest>['dto']['resultParams']
  >[number]['referenceRanges'];
  noteDetails: string[];
} {
  const decoded: LegacySample[] = [{ name: 'Sample', results: [res] }];
  const { dto, notes } = transformLabTest(row(), decoded);
  const param = dto.resultParams?.[0];
  return {
    ranges: param?.referenceRanges,
    noteDetails: notes.map((n) => n.detail),
  };
}

const byGender = (
  ranges: ReturnType<typeof run>['ranges'],
  g: ReferenceGender,
) => (ranges ?? []).find((r) => r.gender === g);

/** The invariant every surviving range must satisfy, or create() would reject it. */
function assertInvariant(r: {
  lowerLimit?: number;
  upperLimit?: number;
  criticalMin?: number;
  criticalMax?: number;
}): void {
  if (r.criticalMin != null && r.lowerLimit != null) {
    expect(r.criticalMin).toBeLessThanOrEqual(r.lowerLimit);
  }
  if (r.criticalMax != null && r.upperLimit != null) {
    expect(r.criticalMax).toBeGreaterThanOrEqual(r.upperLimit);
  }
  if (r.criticalMin != null && r.criticalMax != null) {
    expect(r.criticalMin).toBeLessThanOrEqual(r.criticalMax);
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
describe('critical range migration', () => {
  it('applies a single unstratified critical to every normal range', () => {
    const { ranges, noteDetails } = run(
      result(
        [normal('Male', 70, 100), normal('Female', 60, 90)],
        [crit(40, 400)],
      ),
    );
    expect(ranges).toHaveLength(2);
    const male = byGender(ranges, ReferenceGender.MALE);
    const female = byGender(ranges, ReferenceGender.FEMALE);
    expect(male).toMatchObject({ criticalMin: 40, criticalMax: 400 });
    expect(female).toMatchObject({ criticalMin: 40, criticalMax: 400 });
    (ranges ?? []).forEach(assertInvariant);
    expect(
      noteDetails.some((d) => /critical range migrated onto 2/.test(d)),
    ).toBe(true);
  });

  it('matches gender-stratified criticals to the right range', () => {
    const { ranges } = run(
      result(
        [normal('Male', 70, 100), normal('Female', 60, 90)],
        [
          crit(30, 420, { gender: 'Male' }),
          crit(35, 380, { gender: 'Female' }),
        ],
      ),
    );
    expect(byGender(ranges, ReferenceGender.MALE)).toMatchObject({
      criticalMin: 30,
      criticalMax: 420,
    });
    expect(byGender(ranges, ReferenceGender.FEMALE)).toMatchObject({
      criticalMin: 35,
      criticalMax: 380,
    });
    (ranges ?? []).forEach(assertInvariant);
  });

  it('skips the critical-low side (and notes it) when it exceeds lowerLimit', () => {
    const { ranges, noteDetails } = run(
      result([normal('Both', 70, 100)], [crit(80, 400)]),
    );
    const r = (ranges ?? [])[0];
    expect(r?.criticalMin).toBeUndefined(); // 80 > 70 → dropped
    expect(r?.criticalMax).toBe(400); // 400 ≥ 100 → kept
    assertInvariant(r!);
    expect(noteDetails.some((d) => /critical-low 80 not applied/.test(d))).toBe(
      true,
    );
  });

  it('skips the critical-high side (and notes it) when it is below upperLimit', () => {
    const { ranges, noteDetails } = run(
      result([normal('Both', 70, 100)], [crit(40, 90)]),
    );
    const r = (ranges ?? [])[0];
    expect(r?.criticalMin).toBe(40); // 40 ≤ 70 → kept
    expect(r?.criticalMax).toBeUndefined(); // 90 < 100 → dropped
    assertInvariant(r!);
    expect(
      noteDetails.some((d) => /critical-high 90 not applied/.test(d)),
    ).toBe(true);
  });

  it('reads a lone "<" critical as critical-low', () => {
    const { ranges } = run(
      result(
        [normal('Both', 3, 10)],
        [crit(2.5, null, { range_value_min_option: '<' })],
      ),
    );
    const r = (ranges ?? [])[0];
    expect(r?.criticalMin).toBe(2.5);
    expect(r?.criticalMax).toBeUndefined();
    assertInvariant(r!);
  });

  it('reads a lone ">" critical as critical-high', () => {
    const { ranges } = run(
      result(
        [normal('Both', 3, 10)],
        [crit(12, null, { range_value_min_option: '>' })],
      ),
    );
    const r = (ranges ?? [])[0];
    expect(r?.criticalMin).toBeUndefined();
    expect(r?.criticalMax).toBe(12);
    assertInvariant(r!);
  });

  it('swaps a reversed [max, min] critical band', () => {
    const { ranges } = run(result([normal('Both', 70, 100)], [crit(400, 40)]));
    expect((ranges ?? [])[0]).toMatchObject({
      criticalMin: 40,
      criticalMax: 400,
    });
  });

  it('does not set criticalMax above an open-ended (">") normal range', () => {
    const { ranges, noteDetails } = run(
      result(
        [normal('Both', 5, null, { range_value_min_option: '>' })],
        [crit(1, 20)],
      ),
    );
    const r = (ranges ?? [])[0];
    expect(r?.lowerLimit).toBe(5);
    expect(r?.criticalMin).toBe(1); // 1 ≤ 5 → kept
    expect(r?.criticalMax).toBeUndefined(); // sentinel upper → kept out
    assertInvariant(r!);
    expect(
      noteDetails.some((d) => /critical-high 20 not applied/.test(d)),
    ).toBe(true);
  });

  it('drops (and notes) a critical when the parameter has no numeric range', () => {
    const { ranges, noteDetails } = run(
      result([], [crit(40, 400)], {
        result_options: ['Positive', 'Negative'],
      }),
    );
    expect(ranges).toBeUndefined();
    expect(
      noteDetails.some((d) =>
        /no numeric reference range to attach it to/.test(d),
      ),
    ).toBe(true);
  });

  it('is a no-op when there are no critical references', () => {
    const { ranges, noteDetails } = run(result([normal('Both', 70, 100)], []));
    const r = (ranges ?? [])[0];
    expect(r?.criticalMin).toBeUndefined();
    expect(r?.criticalMax).toBeUndefined();
    expect(noteDetails.some((d) => /critical/.test(d))).toBe(false);
  });
});
