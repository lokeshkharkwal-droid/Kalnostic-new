import { adoptRenamedGroups } from './group-selection.util';
import { reopenedReportData } from './reopened-report.util';
import { candidateAgeMatch, coversAllAges } from './reference-range.util';

/** Edge cases of the D-06, D-08 and D-11 fixes, written to find where they break. */
const row = (paramId: string, frozen: string | null, live: string | null) => ({
  paramId,
  frozen,
  live,
});

describe('adoptRenamedGroups: edge cases', () => {
  it('two groups swapping names: each empty parameter returns to its own released group', () => {
    const out = adoptRenamedGroups([
      row('a1', 'A', 'B'),
      row('a2', null, 'B'),
      row('b1', 'B', 'A'),
      row('b2', null, 'A'),
    ]);
    expect(out.get('a2')).toEqual({ from: 'A', certain: true });
    expect(out.get('b2')).toEqual({ from: 'B', certain: true });
  });

  it('a change of letter case only is a rename', () => {
    const out = adoptRenamedGroups([
      row('b1', 'Group B', 'GROUP B'),
      row('b2', null, 'GROUP B'),
    ]);
    expect(out.get('b2')?.from).toBe('Group B');
  });

  it('added spaces are not a rename', () => {
    expect(
      adoptRenamedGroups([
        row('b1', 'Group B', ' Group B '),
        row('b2', null, ' Group B '),
      ]).size,
    ).toBe(0);
  });

  it('two groups merged under a new name are not guessed for display', () => {
    const out = adoptRenamedGroups([
      row('b1', 'B', 'X'),
      row('c1', 'C', 'X'),
      row('x2', null, 'X'),
    ]);
    expect(out.get('x2')?.certain).toBe(false);
  });

  it('a partly renamed group leaves the parameters that stayed behind alone', () => {
    const out = adoptRenamedGroups([
      row('b1', 'B', '48 Hour'),
      row('b2', null, 'B'),
    ]);
    expect(out.has('b2')).toBe(false);
  });
});

describe('adoptRenamedGroups: results moved, or a group merged away', () => {
  it('one filled result moved into another group adopts nothing while its old group still exists', () => {
    const out = adoptRenamedGroups([
      row('a1', 'A', 'A'),
      row('a2', null, 'A'),
      row('b1', 'B', 'A'),
      row('b2', null, 'B'),
    ]);
    expect(out.size).toBe(0);
  });

  it('a group merged away entirely is still not guessed, so a first value there is refused', () => {
    const out = adoptRenamedGroups([
      row('a1', 'A', 'A'),
      row('a2', null, 'A'),
      row('b1', 'B', 'A'),
      row('b2', null, 'A'),
    ]);
    expect(out.get('b2')).toEqual({ from: 'B', certain: false });
  });
});

describe('unknown age (D-11): which bands still count as "all ages"', () => {
  const band = (
    ageFrom: number | null,
    ageTo: number | null,
    unit: 'YEARS' | 'MONTHS' = 'YEARS',
  ) => ({
    ageFrom,
    ageFromUnit: ageFrom === null ? null : unit,
    ageTo,
    ageToUnit: ageTo === null ? null : unit,
  });
  const noAge = { age: null, ageType: null };

  it.each([
    ['no restriction', band(null, null)],
    ['0 to 999 years', band(0, 999)],
    ['0 to 120 years', band(0, 120)],
    ['0 to 1440 months', band(0, 1440, 'MONTHS')],
    ['from 0 with no upper limit', band(0, null)],
    ['up to 999 years with no lower limit', band(null, 999)],
  ])('%s is picked', (_name, b) => {
    expect(coversAllAges(b)).toBe(true);
    expect(candidateAgeMatch(noAge, b)).toBe('match');
  });

  it.each([
    ['0 to 100 years', band(0, 100)],
    ['1 to 999 years', band(1, 999)],
    ['60 to 150 years', band(60, 150)],
    ['18 years upwards', band(18, null)],
  ])('%s is not picked', (_name, b) => {
    expect(candidateAgeMatch(noAge, b)).not.toBe('match');
  });
});

describe('reopenedReportData: edge cases', () => {
  it('a publish stamp alone is enough to clear', () => {
    expect(
      reopenedReportData({
        approvedAt: null,
        publishedAt: new Date(),
        isNablTat: false,
      }),
    ).toMatchObject({ publishedAt: null, publishedBy: null });
  });

  it('a row without the columns (nothing stamped) changes nothing', () => {
    expect(
      reopenedReportData(
        {} as unknown as Parameters<typeof reopenedReportData>[0],
      ),
    ).toEqual({});
  });
});
