import {
  groupRenamesSinceFrozen,
  hasValueInPrintedGroup,
  missingInPrintedGroups,
  normaliseGroupNames,
  rowHasValue,
  selectPrintedGroups,
  staleGroupSelections,
  valueChangesInUncheckedGroups,
} from './group-selection.util';

const row = (group: string, v1 = '', v2 = '') => ({
  group_name: group,
  observed1_raw: v1,
  observed2_raw: v2,
});

describe('group-selection util (CR-04 v4.0 group tick box)', () => {
  describe('selectPrintedGroups', () => {
    it('prints every group that has a value when nothing is unticked', () => {
      const rows = [row('First 24H', 'No growth'), row('Second 24H', '1+')];
      expect(selectPrintedGroups(rows, [])).toEqual(rows);
    });

    it('leaves off an unticked group but keeps its neighbours, in order', () => {
      const rows = [row('A', '1'), row('B', '2'), row('C', '3')];
      expect(selectPrintedGroups(rows, ['B']).map((r) => r.group_name)).toEqual(
        ['A', 'C'],
      );
    });

    it('does not print a ticked group in which no row holds a value (Figure 6)', () => {
      const rows = [row('First 24H', 'No growth at 24 h'), row('Second 24H')];
      expect(selectPrintedGroups(rows, []).map((r) => r.group_name)).toEqual([
        'First 24H',
      ]);
    });

    it('keeps a blank row that sits inside a group that has another value', () => {
      const rows = [row('G', '5'), row('G', '', '')];
      expect(selectPrintedGroups(rows, [])).toHaveLength(2);
    });

    it('a row of spaces alone is not a value', () => {
      expect(selectPrintedGroups([row('G', '   ')], [])).toEqual([]);
    });

    it('a value in observed2 only counts as a value', () => {
      expect(selectPrintedGroups([row('G', '', '7')], [])).toHaveLength(1);
    });

    it('never touches a parameter that has no group', () => {
      const rows = [row('', ''), row('', '4')];
      expect(selectPrintedGroups(rows, ['anything'])).toEqual(rows);
    });

    it('compares names trimmed', () => {
      const rows = [row(' A ', '1')];
      expect(selectPrintedGroups(rows, ['A'])).toEqual([]);
    });

    it('keeps the Note and Overall Result with their row (they are row fields)', () => {
      const kept = { ...row('A', '1'), result_note: 'n', overall_result: 'o' };
      const gone = { ...row('B', '2'), result_note: 'x', overall_result: 'y' };
      const out = selectPrintedGroups([kept, gone], ['B']);
      expect(out).toEqual([kept]);
    });

    it('does not change the input', () => {
      const rows = [row('A', '1'), row('B', '')];
      const copy: unknown = JSON.parse(JSON.stringify(rows));
      selectPrintedGroups(rows, ['A']);
      expect(rows).toEqual(copy);
    });
  });

  describe('missingInPrintedGroups', () => {
    const missing = [
      { name: 'p1', group: 'A' },
      { name: 'p2', group: 'B' },
      { name: 'p3', group: '' },
    ];

    it('keeps a missing parameter only when its group prints, or it has none', () => {
      const printed = [row('A', '1')];
      expect(
        missingInPrintedGroups(missing, printed).map((m) => m.name),
      ).toEqual(['p1', 'p3']);
    });

    it('drops them all but the group-less one when nothing prints', () => {
      expect(missingInPrintedGroups(missing, []).map((m) => m.name)).toEqual([
        'p3',
      ]);
    });
  });

  describe('hasValueInPrintedGroup', () => {
    const vals = [
      { group: 'A', observed1: '1' },
      { group: 'B', observed1: '' },
    ];
    it('is true with a value in a ticked group', () => {
      expect(hasValueInPrintedGroup(vals, [])).toBe(true);
    });
    it('is false when the only value is in an unticked group', () => {
      expect(hasValueInPrintedGroup(vals, ['A'])).toBe(false);
    });
    it('a value without a group always counts', () => {
      expect(
        hasValueInPrintedGroup([{ group: null, observed1: '2' }], ['A']),
      ).toBe(true);
    });
    it('blank readings never count', () => {
      expect(
        hasValueInPrintedGroup([{ group: 'A', observed1: '  ' }], []),
      ).toBe(false);
    });
  });

  describe('normaliseGroupNames', () => {
    it('trims, drops blanks and repeats, ignores non-text', () => {
      expect(normaliseGroupNames([' A ', 'A', '', '  ', 3, null, 'B'])).toEqual(
        ['A', 'B'],
      );
    });
    it('answers empty for a non-list', () => {
      expect(normaliseGroupNames('A')).toEqual([]);
    });
  });

  it('rowHasValue reads either value field', () => {
    expect(rowHasValue(row('G', '', ''))).toBe(false);
    expect(rowHasValue(row('G', 'x', ''))).toBe(true);
  });
});

describe('staleGroupSelections (a tick whose group was renamed or removed)', () => {
  it('is empty when every tick still matches a group', () => {
    expect(staleGroupSelections(['B'], ['A', 'B', null])).toEqual([]);
  });
  it('names the ticks that match nothing, trimmed and without repeats', () => {
    expect(
      staleGroupSelections(
        [' Second 24H ', 'Second 24H', 'A'],
        ['A', '48 Hour'],
      ),
    ).toEqual(['Second 24H']);
  });
  it('matches the exact text: a different case is a different group', () => {
    expect(staleGroupSelections(['second 24h'], ['Second 24H'])).toEqual([
      'second 24h',
    ]);
  });
  it('treats blank group names as "no group", never as a match', () => {
    expect(staleGroupSelections(['A'], ['', '  ', null, undefined])).toEqual([
      'A',
    ]);
  });
  it('is empty for no ticks, and ignores blank ticks', () => {
    expect(staleGroupSelections([], ['A'])).toEqual([]);
    expect(staleGroupSelections(null, ['A'])).toEqual([]);
    expect(staleGroupSelections(['', '  '], ['A'])).toEqual([]);
  });
});

describe('groupRenamesSinceFrozen (a reading frozen under another group name)', () => {
  it('lists a parameter whose live group differs from the frozen one', () => {
    expect(
      groupRenamesSinceFrozen([
        { paramId: 'p1', frozen: 'Second 24H', live: '48 Hour' },
        { paramId: 'p2', frozen: 'First 24H', live: 'First 24H' },
      ]),
    ).toEqual([{ paramId: 'p1', from: 'Second 24H', to: '48 Hour' }]);
  });
  it('ignores a reading that is not frozen yet', () => {
    expect(
      groupRenamesSinceFrozen([
        { paramId: 'p1', frozen: null, live: 'X' },
        { paramId: 'p2', frozen: undefined, live: 'X' },
      ]),
    ).toEqual([]);
  });
  it('compares trimmed text, and sees a group added to or removed from a parameter', () => {
    expect(
      groupRenamesSinceFrozen([
        { paramId: 'p1', frozen: ' A ', live: 'A' },
        { paramId: 'p2', frozen: '', live: 'New' },
        { paramId: 'p3', frozen: 'Old', live: null },
      ]),
    ).toEqual([
      { paramId: 'p2', from: '', to: 'New' },
      { paramId: 'p3', from: 'Old', to: '' },
    ]);
  });
});

describe('valueChangesInUncheckedGroups (an unchecked group is locked, change of 2026-12-21)', () => {
  const params = new Map([
    ['a1', { groupName: 'First 24H', calculated: false }],
    ['a2', { groupName: ' First 24H ', calculated: false }],
    ['b1', { groupName: 'Second 24H', calculated: false }],
    ['c1', { groupName: 'Second 24H', calculated: true }],
    ['u1', { groupName: null, calculated: false }],
  ]);
  const stored = new Map([
    ['a1', { observed1: '5', observed2: null }],
    ['b1', { observed1: '7', observed2: '' }],
  ]);
  const check = (
    values: Parameters<typeof valueChangesInUncheckedGroups>[0],
    off: string[],
  ) => valueChangesInUncheckedGroups(values, stored, params, off);

  it('refuses a changed value in an unchecked group and names the group', () => {
    expect(
      check([{ resultParamId: 'a1', observed1: '6' }], ['First 24H']),
    ).toEqual(['First 24H']);
  });

  it('a value typed into an empty parameter of an unchecked group is a change', () => {
    expect(
      check([{ resultParamId: 'a2', observed1: '9' }], ['First 24H']),
    ).toEqual(['First 24H']);
  });

  it('a row sent unchanged is not a change (blank and missing are the same)', () => {
    expect(
      check(
        [
          { resultParamId: 'a1', observed1: ' 5 ', observed2: '' },
          { resultParamId: 'b1', observed1: '7' },
        ],
        ['First 24H', 'Second 24H'],
      ),
    ).toEqual([]);
  });

  it('a value in a checked group, or in no group, is never refused', () => {
    expect(
      check(
        [
          { resultParamId: 'b1', observed1: '8' },
          { resultParamId: 'u1', observed1: '1' },
        ],
        ['First 24H'],
      ),
    ).toEqual([]);
  });

  it('an emptied value is a change (clearing is editing)', () => {
    expect(
      check([{ resultParamId: 'a1', observed1: '' }], ['First 24H']),
    ).toEqual(['First 24H']);
  });

  it('a calculated value that moved is the system own, unless the technician typed over it', () => {
    expect(
      check([{ resultParamId: 'c1', observed1: '3.2' }], ['Second 24H']),
    ).toEqual([]);
    expect(
      check(
        [{ resultParamId: 'c1', observed1: '3.2', isManualOverride: true }],
        ['Second 24H'],
      ),
    ).toEqual(['Second 24H']);
  });

  it('lists each locked group once, in the order met; a field not sent is not a change', () => {
    expect(
      check(
        [
          { resultParamId: 'b1', observed1: '1' },
          { resultParamId: 'a1', observed1: '2' },
          { resultParamId: 'a2', observed1: '3' },
          { resultParamId: 'b1', observed2: undefined },
        ],
        ['First 24H', 'Second 24H'],
      ),
    ).toEqual(['Second 24H', 'First 24H']);
  });

  it('nothing is unchecked: nothing is refused; an unknown parameter is ignored', () => {
    expect(check([{ resultParamId: 'a1', observed1: '6' }], [])).toEqual([]);
    expect(
      check([{ resultParamId: 'zzz', observed1: '6' }], ['First 24H']),
    ).toEqual([]);
  });
});
