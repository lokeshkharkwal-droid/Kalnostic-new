import {
  AbnormalFlag,
  LabReportFreezeSource,
  ParameterType,
  ResultFlagOption,
  ResultType,
} from '@prisma/client';
import {
  PRINT_SNAPSHOT_VERSION,
  buildResultPrintSnapshot,
  parseResultPrintSnapshot,
} from './print-snapshot.util';

const param = (over: Record<string, unknown> = {}) => ({
  parameterName: 'Glucose',
  groupName: 'Chemistry' as string | null,
  sortOrder: 3,
  resultType: ResultType.QUANTITATIVE as ResultType | null,
  abnormalFlagLogic: AbnormalFlag.BOLD_ONLY as AbnormalFlag | null,
  notes: 'fasting' as string | null,
  ...over,
});
const val = (over: Record<string, unknown> = {}) => ({
  observed1: '150' as string | null,
  observed2: null as string | null,
  flagOption: ResultFlagOption.DEFAULT,
  highlightLogic: null as AbnormalFlag | null,
  ...over,
});
const RANGE = { lowerLimit: 70, upperLimit: 110 };

describe('buildResultPrintSnapshot', () => {
  it('freezes the decision (same function the print uses) and the parameter fields', () => {
    expect(buildResultPrintSnapshot(param(), val(), RANGE)).toEqual({
      v: PRINT_SNAPSHOT_VERSION,
      o1: { style: AbnormalFlag.BOLD_ONLY, label: null, abnormal: true },
      o2: { style: null, label: null, abnormal: false },
      name: 'Glucose',
      group: 'Chemistry',
      order: 3,
      type: ResultType.QUANTITATIVE,
      note: 'fasting',
    });
  });

  it('Observed 1 and Observed 2 are decided separately', () => {
    const s = buildResultPrintSnapshot(
      param(),
      val({ observed1: '90', observed2: '150' }),
      RANGE,
    );
    expect(s.o1.style).toBeNull();
    expect(s.o2.style).toBe(AbnormalFlag.BOLD_ONLY);
  });

  it('a High Low style freezes the word too', () => {
    const s = buildResultPrintSnapshot(
      param({ abnormalFlagLogic: AbnormalFlag.RED_HIGH_LOW }),
      val({ observed1: '50' }),
      RANGE,
    );
    expect(s.o1).toEqual({
      style: AbnormalFlag.RED_HIGH_LOW,
      label: 'Low',
      abnormal: true,
    });
  });

  it('a blank parameter style freezes Normal under Default, and the Bold and Red fallback under Highlight', () => {
    expect(
      buildResultPrintSnapshot(param({ abnormalFlagLogic: null }), val(), RANGE)
        .o1.style,
    ).toBeNull();
    expect(
      buildResultPrintSnapshot(
        param({ abnormalFlagLogic: null }),
        val({ flagOption: ResultFlagOption.HIGHLIGHT }),
        RANGE,
      ).o1,
    ).toEqual({
      style: AbnormalFlag.BOLD_AND_RED,
      label: null,
      abnormal: false,
    });
  });

  it('a missing group freezes as an empty string', () => {
    expect(
      buildResultPrintSnapshot(param({ groupName: null }), val(), RANGE).group,
    ).toBe('');
  });
});

describe('parseResultPrintSnapshot', () => {
  const good = buildResultPrintSnapshot(param(), val(), RANGE);

  it('round-trips a snapshot through JSON', () => {
    expect(parseResultPrintSnapshot(JSON.parse(JSON.stringify(good)))).toEqual(
      good,
    );
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'x'],
    ['a number', 1],
    ['an array', []],
    ['an empty object', {}],
    ['another version', { ...good, v: 2 }],
    ['no version', { ...good, v: undefined }],
    ['a missing mark', { ...good, o2: undefined }],
    ['an unknown style', { ...good, o1: { ...good.o1, style: 'PINK' } }],
    ['an unknown label', { ...good, o1: { ...good.o1, label: 'Huge' } }],
    [
      'a non-boolean abnormal',
      { ...good, o1: { ...good.o1, abnormal: 'yes' } },
    ],
    ['a non-string name', { ...good, name: 5 }],
    ['a non-string group', { ...good, group: null }],
    ['a non-numeric order', { ...good, order: 'first' }],
    ['an infinite order', { ...good, order: Infinity }],
    ['an unknown result type', { ...good, type: 'MAGIC' }],
    ['a non-string note', { ...good, note: 4 }],
  ])('refuses %s', (_n, bad) => {
    expect(parseResultPrintSnapshot(bad)).toBeNull();
  });

  it('accepts a null type and a null note', () => {
    const s = parseResultPrintSnapshot({ ...good, type: null, note: null });
    expect(s).toMatchObject({ type: null, note: null });
  });

  it('keeps only the known fields (an extra key is dropped)', () => {
    const s = parseResultPrintSnapshot({ ...good, evil: '<script>' });
    expect(s).not.toHaveProperty('evil');
  });
});

/**
 * W2: version 1 grew four OPTIONAL fields (src, at, code, ptype). The version number stays 1 so an application
 * version that does not know them keeps reading new snapshots, and new code keeps reading old ones.
 */
describe('snapshot metadata (W2) and version 1 compatibility', () => {
  const at = new Date('2026-12-15T06:30:00.000Z');
  const withMeta = () =>
    buildResultPrintSnapshot(
      param({ parameterCode: 'GLU', parameterType: ParameterType.CALCULATED }),
      val(),
      RANGE,
      { src: LabReportFreezeSource.VALIDATE, at },
    );
  /** A snapshot written BEFORE W2: exactly the version 1 fields, nothing else. */
  const oldShape = () => {
    const { src, at: _at, code, ptype, ...rest } = withMeta();
    void src;
    void _at;
    void code;
    void ptype;
    return rest;
  };

  it('writes version 1 with the source, the time, the parameter code and the parameter type', () => {
    expect(withMeta()).toMatchObject({
      v: 1,
      src: LabReportFreezeSource.VALIDATE,
      at: '2026-12-15T06:30:00.000Z',
      code: 'GLU',
      ptype: ParameterType.CALCULATED,
    });
    expect(PRINT_SNAPSHOT_VERSION).toBe(1);
  });

  it('a snapshot built without provenance or code carries none of the new fields (old callers are unchanged)', () => {
    const s = buildResultPrintSnapshot(param(), val(), RANGE);
    for (const key of ['src', 'at', 'code', 'ptype']) {
      expect(s).not.toHaveProperty(key);
    }
  });

  it('an old-shape snapshot (no new fields) still parses, with the new fields simply absent', () => {
    const s = parseResultPrintSnapshot(oldShape());
    expect(s).not.toBeNull();
    expect(s).toMatchObject({ v: 1, name: 'Glucose', group: 'Chemistry' });
    for (const key of ['src', 'at', 'code', 'ptype']) {
      expect(s).not.toHaveProperty(key);
    }
  });

  it('a new snapshot round-trips through JSON with its metadata', () => {
    expect(
      parseResultPrintSnapshot(JSON.parse(JSON.stringify(withMeta()))),
    ).toEqual(withMeta());
  });

  it('what an OLDER application version reads is unchanged: every old field is present with the same value', () => {
    // An old reader rebuilds from the version 1 fields only. Prove that all of them are still there and equal.
    const fresh = withMeta() as unknown as Record<string, unknown>;
    const old = oldShape() as unknown as Record<string, unknown>;
    for (const key of Object.keys(old)) {
      expect(fresh[key]).toEqual(old[key]);
    }
  });

  it('an unrecognised metadata value is dropped, never makes the snapshot invalid (the print must not break)', () => {
    const s = parseResultPrintSnapshot({
      ...withMeta(),
      src: 'SOMETHING_NEW',
      at: 'not a date',
      code: 5,
      ptype: 'MAGIC',
    });
    expect(s).not.toBeNull();
    for (const key of ['src', 'at', 'code', 'ptype']) {
      expect(s).not.toHaveProperty(key);
    }
  });

  it('a valid source from the other writer is kept', () => {
    const s = parseResultPrintSnapshot({
      ...withMeta(),
      src: LabReportFreezeSource.RELEASE_PROVISIONAL,
    });
    expect(s?.src).toBe(LabReportFreezeSource.RELEASE_PROVISIONAL);
  });

  it('a snapshot with no source is read as "origin unknown": nothing claims it is genuine', () => {
    expect(parseResultPrintSnapshot(oldShape())?.src).toBeUndefined();
  });

  it('another version is still refused, metadata or not (no incompatible version is introduced)', () => {
    expect(parseResultPrintSnapshot({ ...withMeta(), v: 2 })).toBeNull();
  });
});
