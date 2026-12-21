import {
  Prisma,
  LabReportStatus,
  ResultFlagOption,
  ResultType,
} from '@prisma/client';
import {
  buildTrendBand,
  compareTrendColumns,
  decideTrendPoint,
  effectiveRangeUnit,
  isTrendHistoryStatus,
  isTrendOpenableStatus,
  parseTrendValue,
  pickColumnDate,
  rangeDiffersFromThisOrder,
  toTrendRange,
  type TrendRange,
} from './trend-report.util';

const range = (
  lower: number | null,
  upper: number | null,
  unit: string | null = 'mg/dL',
): TrendRange => ({ lower, upper, unit });

const Q = ResultType.QUANTITATIVE;
const D = ResultFlagOption.DEFAULT;

describe('isTrendHistoryStatus', () => {
  it('accepts only Approved and Published', () => {
    const accepted = Object.values(LabReportStatus).filter((s) =>
      isTrendHistoryStatus(s),
    );
    expect(accepted.sort()).toEqual(['APPROVED', 'PUBLISHED']);
  });
});

describe('isTrendOpenableStatus (CR-04 v4.0)', () => {
  it('the Trend Report may be opened from Result Done, Provisionally Approved, Approved and Published only', () => {
    const accepted = Object.values(LabReportStatus).filter((s) =>
      isTrendOpenableStatus(s),
    );
    expect(accepted.sort()).toEqual([
      'APPROVED',
      'PROVISIONAL',
      'PUBLISHED',
      'RESULT_DONE',
    ]);
  });

  it('but a Result Done or Provisionally Approved report never counts as HISTORY for another report', () => {
    expect(isTrendHistoryStatus(LabReportStatus.RESULT_DONE)).toBe(false);
    expect(isTrendHistoryStatus(LabReportStatus.PROVISIONAL)).toBe(false);
  });
});

describe('parseTrendValue', () => {
  it.each([
    [null, { kind: 'EMPTY' }],
    ['', { kind: 'EMPTY' }],
    ['   ', { kind: 'EMPTY' }],
    ['212', { kind: 'NUMBER', value: 212 }],
    [' 4.5 ', { kind: 'NUMBER', value: 4.5 }],
    ['-2.1', { kind: 'NUMBER', value: -2.1 }],
    ['<0.5', { kind: 'SIGNED', operator: '<', value: 0.5 }],
    ['> 1000', { kind: 'SIGNED', operator: '>', value: 1000 }],
    ['<=5', { kind: 'SIGNED', operator: '<=', value: 5 }],
    ['>=5', { kind: 'SIGNED', operator: '>=', value: 5 }],
    ['≤5', { kind: 'SIGNED', operator: '<=', value: 5 }],
    ['≥ 5', { kind: 'SIGNED', operator: '>=', value: 5 }],
    ['Hemolysed', { kind: 'OTHER' }],
    ['Negative', { kind: 'OTHER' }],
    ['1,200', { kind: 'OTHER' }],
    ['1e3', { kind: 'OTHER' }],
    ['0x1F', { kind: 'OTHER' }],
    ['<abc', { kind: 'OTHER' }],
    ['<', { kind: 'OTHER' }],
    ['<<5', { kind: 'OTHER' }],
  ])('reads %j', (text, expected) => {
    expect(parseTrendValue(text)).toEqual(expected);
  });
});

describe('toTrendRange', () => {
  it('returns null for a missing row or a row with no usable limit', () => {
    expect(toTrendRange(undefined)).toBeNull();
    expect(toTrendRange(null)).toBeNull();
    expect(toTrendRange({ lowerLimit: null, upperLimit: null })).toBeNull();
    expect(
      toTrendRange({ lowerLimit: 'abc', upperLimit: undefined }),
    ).toBeNull();
  });

  it('does not trust a range whose lower limit is above its upper limit', () => {
    expect(toTrendRange({ lowerLimit: '20', upperLimit: '10' })).toBeNull();
    // equal limits are a legal single-value range
    expect(toTrendRange({ lowerLimit: '10', upperLimit: '10' })).toEqual({
      lower: 10,
      upper: 10,
      unit: null,
    });
  });

  it('reads decimal-like limits and keeps a one-sided range', () => {
    expect(
      toTrendRange({ lowerLimit: '12.5', upperLimit: null, unit: 'g/dL' }),
    ).toEqual({ lower: 12.5, upper: null, unit: 'g/dL' });
  });

  it('reads Prisma Decimal limits', () => {
    expect(
      toTrendRange({
        lowerLimit: new Prisma.Decimal('3.5'),
        upperLimit: new Prisma.Decimal('7'),
      }),
    ).toEqual({ lower: 3.5, upper: 7, unit: null });
  });

  it('keeps the unit null when the row has none', () => {
    expect(toTrendRange({ lowerLimit: 1, upperLimit: 2 })?.unit).toBeNull();
  });
});

describe('effectiveRangeUnit', () => {
  it('uses the range unit, else the result unit', () => {
    expect(effectiveRangeUnit(range(1, 2, 'G/dL'), 'mg/dL')).toBe('g/dl');
    expect(effectiveRangeUnit(range(1, 2, null), ' mg/dL ')).toBe('mg/dl');
    expect(effectiveRangeUnit(range(1, 2, '  '), 'mg/dL')).toBe('mg/dl');
    expect(effectiveRangeUnit(range(1, 2, null), null)).toBe('');
  });
});

describe('decideTrendPoint', () => {
  const base = {
    resultType: Q,
    unit: 'mg/dL',
    flagOption: D,
    range: range(0, 200),
    referenceUnit: 'mg/dL',
  };

  it('flags a number against its own saved range', () => {
    const high = decideTrendPoint({ ...base, observed1: '212' });
    expect(high.flag).toBe('HIGH');
    expect(high.plot).toEqual({ value: 212, bound: null });
    const normal = decideTrendPoint({ ...base, observed1: '150' });
    expect(normal.flag).toBe('NORMAL');
    const low = decideTrendPoint({
      ...base,
      observed1: '5',
      range: range(10, 20),
    });
    expect(low.flag).toBe('LOW');
  });

  it('gives no result at all for a blank reading', () => {
    expect(decideTrendPoint({ ...base, observed1: '  ' })).toEqual({
      flag: null,
      flagNote: null,
      manual: null,
      plot: null,
      plotNote: null,
    });
  });

  it('flags nothing and charts nothing for qualitative or semi-quantitative types', () => {
    for (const resultType of [
      ResultType.QUALITATIVE,
      ResultType.SEMI_QUANTITATIVE,
    ]) {
      const d = decideTrendPoint({ ...base, resultType, observed1: '5' });
      expect(d).toMatchObject({
        flag: null,
        flagNote: 'TEXT_TYPE',
        plot: null,
        plotNote: 'TEXT_TYPE',
      });
    }
  });

  it('does not flag or chart text inside a quantitative parameter', () => {
    expect(decideTrendPoint({ ...base, observed1: 'Hemolysed' })).toMatchObject(
      {
        flag: null,
        flagNote: 'NOT_A_NUMBER',
        plot: null,
        plotNote: 'NOT_NUMERIC',
      },
    );
  });

  it('charts a signed value at its bound and never flags it', () => {
    const d = decideTrendPoint({ ...base, observed1: '<0.5' });
    expect(d.flag).toBeNull();
    expect(d.flagNote).toBe('SIGNED_VALUE');
    expect(d.plot).toEqual({ value: 0.5, bound: '<' });
  });

  it('gives no flag when there is no saved range', () => {
    const d = decideTrendPoint({ ...base, observed1: '5', range: null });
    expect(d).toMatchObject({ flag: null, flagNote: 'NO_RANGE' });
    expect(d.plot).toEqual({ value: 5, bound: null });
  });

  it('gives no flag when the range unit differs from the result unit (no conversion)', () => {
    const d = decideTrendPoint({
      ...base,
      observed1: '5',
      range: range(0, 200, 'g/L'),
    });
    expect(d).toMatchObject({ flag: null, flagNote: 'UNIT_MISMATCH' });
  });

  it('lets a range with no unit use the result unit', () => {
    const d = decideTrendPoint({
      ...base,
      observed1: '300',
      range: range(0, 200, null),
    });
    expect(d.flag).toBe('HIGH');
  });

  it('ignores letter case and spacing in units', () => {
    const d = decideTrendPoint({
      ...base,
      observed1: '300',
      unit: ' MG/DL ',
      range: range(0, 200, 'mg/dl'),
    });
    expect(d.flag).toBe('HIGH');
    expect(d.plot).not.toBeNull();
  });

  it('does not chart a point whose unit differs from the opened report, but still flags it', () => {
    const d = decideTrendPoint({
      ...base,
      observed1: '300',
      unit: 'g/L',
      range: range(0, 200, 'g/L'),
    });
    expect(d.plot).toBeNull();
    expect(d.plotNote).toBe('DIFFERENT_UNIT');
    expect(d.flag).toBe('HIGH');
  });

  it('reports the technician choice as a tag and never changes the flag', () => {
    const hi = decideTrendPoint({
      ...base,
      observed1: '150',
      flagOption: ResultFlagOption.HIGHLIGHT,
    });
    expect(hi.manual).toBe('HIGHLIGHT');
    expect(hi.flag).toBe('NORMAL');
    const not = decideTrendPoint({
      ...base,
      observed1: '300',
      flagOption: ResultFlagOption.NOT_HIGHLIGHT,
    });
    expect(not.manual).toBe('NOT_HIGHLIGHT');
    expect(not.flag).toBe('HIGH');
  });

  it('keeps the tag on text and blank readings too', () => {
    expect(
      decideTrendPoint({
        ...base,
        resultType: ResultType.QUALITATIVE,
        observed1: 'Positive',
        flagOption: ResultFlagOption.HIGHLIGHT,
      }).manual,
    ).toBe('HIGHLIGHT');
  });

  it('treats a missing result type as not quantitative', () => {
    expect(
      decideTrendPoint({ ...base, resultType: null, observed1: '5' }).flagNote,
    ).toBe('TEXT_TYPE');
  });

  it('handles a one-sided range', () => {
    const d = decideTrendPoint({
      ...base,
      observed1: '250',
      range: range(null, 200),
    });
    expect(d.flag).toBe('HIGH');
    expect(
      decideTrendPoint({ ...base, observed1: '-5', range: range(null, 200) })
        .flag,
    ).toBe('NORMAL');
  });
});

describe('rangeDiffersFromThisOrder', () => {
  const opened = { range: range(12, 16, 'g/dL'), unit: 'g/dL' };

  it('is false for equal limits and unit, whatever the range id', () => {
    expect(
      rangeDiffersFromThisOrder(
        { range: range(12, 16, 'G/DL'), unit: 'g/dL' },
        opened,
      ),
    ).toBe(false);
  });

  it('is true when a limit differs', () => {
    expect(
      rangeDiffersFromThisOrder(
        { range: range(13, 17, 'g/dL'), unit: 'g/dL' },
        opened,
      ),
    ).toBe(true);
    expect(
      rangeDiffersFromThisOrder(
        { range: range(12, null, 'g/dL'), unit: 'g/dL' },
        opened,
      ),
    ).toBe(true);
  });

  it('is true when the unit differs', () => {
    expect(
      rangeDiffersFromThisOrder(
        { range: range(12, 16, 'g/L'), unit: 'g/L' },
        opened,
      ),
    ).toBe(true);
  });

  it('treats a range with no unit as using the result unit', () => {
    expect(
      rangeDiffersFromThisOrder(
        { range: range(12, 16, null), unit: 'g/dL' },
        opened,
      ),
    ).toBe(false);
  });

  it('is false when either range is missing', () => {
    expect(
      rangeDiffersFromThisOrder({ range: null, unit: 'g/dL' }, opened),
    ).toBe(false);
    expect(
      rangeDiffersFromThisOrder(
        { range: range(1, 2), unit: 'mg/dL' },
        { range: null, unit: 'g/dL' },
      ),
    ).toBe(false);
  });
});

describe('buildTrendBand', () => {
  it('draws the opened report range when its unit matches the result unit', () => {
    expect(
      buildTrendBand({ range: range(10, 20, 'g/dL'), unit: 'g/dL' }),
    ).toEqual({ band: { lower: 10, upper: 20, unit: 'g/dL' }, note: null });
  });

  it('uses the result unit as the printed unit when the range has none', () => {
    expect(
      buildTrendBand({ range: range(10, 20, null), unit: ' g/dL ' }).band?.unit,
    ).toBe('g/dL');
  });

  it('prints no unit when neither states one', () => {
    expect(
      buildTrendBand({ range: range(10, 20, null), unit: null }).band?.unit,
    ).toBeNull();
  });

  it('gives no band and a reason when the range is missing or the unit differs', () => {
    expect(buildTrendBand({ range: null, unit: 'g/dL' })).toEqual({
      band: null,
      note: 'NO_RANGE',
    });
    expect(
      buildTrendBand({ range: range(10, 20, 'g/L'), unit: 'g/dL' }),
    ).toEqual({ band: null, note: 'UNIT_MISMATCH' });
  });
});

describe('pickColumnDate', () => {
  const order = new Date('2026-03-01T00:00:00Z');

  it('uses the earliest sample collection time', () => {
    const a = new Date('2026-03-05T10:00:00Z');
    const b = new Date('2026-03-04T08:00:00Z');
    expect(pickColumnDate([a, null, b], order)).toEqual({
      date: b,
      source: 'COLLECTED',
    });
  });

  it('falls back to the order date when no sample has a time', () => {
    expect(pickColumnDate([], order)).toEqual({
      date: order,
      source: 'ORDER_DATE',
    });
    expect(pickColumnDate([null, undefined], order).source).toBe('ORDER_DATE');
  });

  it('ignores an invalid date', () => {
    expect(pickColumnDate([new Date('nope')], order).source).toBe('ORDER_DATE');
  });
});

describe('compareTrendColumns', () => {
  const col = (id: string, date: string, approvedAt: string | null) => ({
    id,
    date: new Date(date),
    approvedAt: approvedAt ? new Date(approvedAt) : null,
  });

  it('sorts newest date first', () => {
    const cols = [
      col('a', '2026-01-01T00:00:00Z', null),
      col('b', '2026-03-01T00:00:00Z', null),
      col('c', '2026-02-01T00:00:00Z', null),
    ];
    expect(cols.sort(compareTrendColumns).map((c) => c.id)).toEqual([
      'b',
      'c',
      'a',
    ]);
  });

  it('breaks a date tie by later approval, then by id', () => {
    const cols = [
      col('z', '2026-03-01T00:00:00Z', '2026-03-02T00:00:00Z'),
      col('y', '2026-03-01T00:00:00Z', '2026-03-03T00:00:00Z'),
      col('x', '2026-03-01T00:00:00Z', null),
      col('w', '2026-03-01T00:00:00Z', null),
    ];
    expect(cols.sort(compareTrendColumns).map((c) => c.id)).toEqual([
      'y',
      'z',
      'w',
      'x',
    ]);
  });

  it('is stable regardless of the input order', () => {
    const cols = [
      col('b', '2026-03-01T00:00:00Z', null),
      col('a', '2026-03-01T00:00:00Z', null),
    ];
    const forward = [...cols].sort(compareTrendColumns).map((c) => c.id);
    const backward = [...cols]
      .reverse()
      .sort(compareTrendColumns)
      .map((c) => c.id);
    expect(forward).toEqual(backward);
  });
});
