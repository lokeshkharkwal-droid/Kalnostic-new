import {
  groupKey,
  hasValueInPrintedGroup,
  MAX_GROUP_NAME_LENGTH,
  MAX_UNPRINTED_GROUPS,
  missingInPrintedGroups,
  normaliseGroupNames,
  rowHasValue,
  selectPrintedGroups,
} from './group-selection.util';

/**
 * Attack tests for the group tick rule (CR-04 v4.0): odd text, odd lists, and a randomised comparison with a plain
 * reference implementation. A failing test names a way the rule can be wrong.
 */
type Row = {
  group_name?: unknown;
  observed1_raw?: unknown;
  observed2_raw?: unknown;
  id: number;
};
const row = (
  id: number,
  g: unknown,
  v1: unknown = '',
  v2: unknown = '',
): Row => ({
  id,
  group_name: g,
  observed1_raw: v1,
  observed2_raw: v2,
});

describe('groupKey', () => {
  it.each([
    ['plain', 'Group A', 'Group A'],
    ['edge spaces', '  Group A  ', 'Group A'],
    ['tabs and newlines', '\t\nGroup A\r\n', 'Group A'],
    ['no-break space', ' Group A ', 'Group A'],
    ['empty', '', ''],
    ['only spaces', '   ', ''],
    ['null', null, ''],
    ['undefined', undefined, ''],
    ['a number', 5, ''],
    ['an object', {}, ''],
    ['an array', ['Group A'], ''],
  ])('%s', (_n, input, expected) => {
    expect(groupKey(input)).toBe(expected);
  });

  it('is case sensitive and does not fold look-alike text (documented limits)', () => {
    expect(groupKey('Group A')).not.toBe(groupKey('group a'));
    // "é" typed as one character or as e + combining accent is the same on screen but a different string
    expect(groupKey('Café')).not.toBe(groupKey('Café'));
  });

  it('a zero-width space is NOT trimmed, so a group named only with one is treated as a real group', () => {
    expect(groupKey('​')).toBe('​');
  });
});

describe('rowHasValue', () => {
  it.each([
    ['a number', '5', '', true],
    ['zero', '0', '', true],
    ['a dash', '-', '', true],
    ['text', 'Positive', '', true],
    ['only the second field', '', '9', true],
    ['spaces', '   ', ' ', false],
    ['tab only', '\t', '', false],
    ['nothing', '', '', false],
    ['non-strings', 5, null, false],
  ])('%s', (_n, v1, v2, expected) => {
    expect(rowHasValue({ observed1_raw: v1, observed2_raw: v2 })).toBe(
      expected,
    );
  });

  it('a value made only of zero-width characters counts as a value (it would print an empty-looking row)', () => {
    expect(rowHasValue({ observed1_raw: '​' })).toBe(true);
  });
});

describe('normaliseGroupNames', () => {
  it('drops non-lists and non-text entries without throwing', () => {
    expect(normaliseGroupNames(undefined)).toEqual([]);
    expect(normaliseGroupNames(null)).toEqual([]);
    expect(normaliseGroupNames('Group A')).toEqual([]);
    expect(normaliseGroupNames({ 0: 'Group A', length: 1 })).toEqual([]);
    expect(
      normaliseGroupNames([1, null, undefined, {}, [], 'Group A', true]),
    ).toEqual(['Group A']);
  });

  it('trims, removes blanks and repeats, keeps first-seen order', () => {
    expect(normaliseGroupNames([' B ', 'A', 'B', '', '  ', 'A', 'C'])).toEqual([
      'B',
      'A',
      'C',
    ]);
  });

  it('stops at the limit and cuts every name at the limit', () => {
    const many = Array.from(
      { length: MAX_UNPRINTED_GROUPS + 50 },
      (_, i) => `G${i}`,
    );
    expect(normaliseGroupNames(many)).toHaveLength(MAX_UNPRINTED_GROUPS);
    const long = normaliseGroupNames(['x'.repeat(MAX_GROUP_NAME_LENGTH + 100)]);
    expect(long[0]).toHaveLength(MAX_GROUP_NAME_LENGTH);
  });

  it('the limit equals the longest group name Master Data accepts (255), so a real group can always be unticked', () => {
    expect(MAX_GROUP_NAME_LENGTH).toBe(255);
    const realName = 'y'.repeat(MAX_GROUP_NAME_LENGTH);
    const unticked = normaliseGroupNames([realName]);
    expect(unticked[0]).toBe(realName);
    expect(selectPrintedGroups([row(1, realName, '5')], unticked)).toHaveLength(
      0,
    );
  });

  it('does not choke on 100 000 entries', () => {
    const t = Date.now();
    normaliseGroupNames(Array.from({ length: 100_000 }, (_, i) => `G${i}`));
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('keeps names that look like object keys', () => {
    expect(
      normaliseGroupNames(['__proto__', 'constructor', 'hasOwnProperty']),
    ).toEqual(['__proto__', 'constructor', 'hasOwnProperty']);
  });
});

describe('selectPrintedGroups: scenarios', () => {
  it('an empty list of rows stays empty; no unticks changes nothing for filled groups', () => {
    expect(selectPrintedGroups([], ['A'])).toEqual([]);
    const rows = [row(1, 'A', '1'), row(2, 'B', '2')];
    expect(selectPrintedGroups(rows, [])).toEqual(rows);
    expect(selectPrintedGroups(rows, null)).toEqual(rows);
    expect(selectPrintedGroups(rows, undefined)).toEqual(rows);
  });

  it('does not change its input, and returns the same row objects in the same order', () => {
    const rows = [row(1, 'B', '1'), row(2, 'A', '2'), row(3, 'B', '3')];
    const copy = JSON.stringify(rows);
    const out = selectPrintedGroups(rows, ['A']);
    expect(JSON.stringify(rows)).toBe(copy);
    expect(out.map((r) => r.id)).toEqual([1, 3]);
    expect(out[0]).toBe(rows[0]);
  });

  it('a filled row in a group keeps its blank sibling rows (they print "Result awaited" later)', () => {
    const rows = [row(1, 'A', '5'), row(2, 'A', '')];
    expect(selectPrintedGroups(rows, [])).toHaveLength(2);
  });

  it('a group whose only value is whitespace prints nothing', () => {
    expect(
      selectPrintedGroups([row(1, 'A', '  '), row(2, 'A', '\t')], []),
    ).toHaveLength(0);
  });

  it('group names match after trimming on both sides', () => {
    const rows = [row(1, '  A ', '5')];
    expect(selectPrintedGroups(rows, ['A'])).toHaveLength(0);
    expect(selectPrintedGroups(rows, ['  A'])).toHaveLength(0);
  });

  it('rows with no group or a blank group always stay, even with no value and every group unticked', () => {
    const rows = [
      row(1, undefined),
      row(2, null),
      row(3, ''),
      row(4, '   '),
      row(5, 5),
    ];
    expect(selectPrintedGroups(rows, ['', ' ', 'A'])).toHaveLength(5);
  });

  it('a tick of the empty name does not hide the group-less rows', () => {
    expect(selectPrintedGroups([row(1, '', '1')], ['', '  '])).toHaveLength(1);
  });

  it('the same group name twice in the rows, once filled and once empty, counts as one group', () => {
    const rows = [row(1, 'A', ''), row(2, 'A', '7')];
    expect(selectPrintedGroups(rows, [])).toHaveLength(2);
  });

  it('works on 20 000 rows in well under a second', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) =>
      row(i, `G${i % 500}`, i % 3 ? '1' : ''),
    );
    const t = Date.now();
    selectPrintedGroups(rows, ['G1', 'G2', 'G3']);
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe('missingInPrintedGroups', () => {
  const m = (group: string) => ({ group, name: group });
  it('keeps a missing parameter only when it has no group or its group is printing', () => {
    const printed = [row(1, 'A', '5')];
    expect(
      missingInPrintedGroups([m('A'), m('B'), m('')], printed).map(
        (x) => x.group,
      ),
    ).toEqual(['A', '']);
  });

  it('matches group names after trimming', () => {
    expect(
      missingInPrintedGroups([m(' A ')], [row(1, 'A ', '1')]),
    ).toHaveLength(1);
  });

  it('with nothing printed, only the group-less parameters remain', () => {
    expect(missingInPrintedGroups([m('A'), m('')], [])).toHaveLength(1);
  });
});

describe('hasValueInPrintedGroup (the Save / Submit / Update Results rule)', () => {
  it('false for nothing, blanks, whitespace', () => {
    expect(hasValueInPrintedGroup([], [])).toBe(false);
    expect(
      hasValueInPrintedGroup(
        [
          { group: 'A', observed1: '' },
          { group: 'A', observed1: '  ' },
        ],
        [],
      ),
    ).toBe(false);
    expect(
      hasValueInPrintedGroup(
        [{ group: 'A', observed1: null }, { group: 'A' }],
        [],
      ),
    ).toBe(false);
  });

  it('true for a value in a ticked or group-less parameter, false when every value is unticked', () => {
    expect(hasValueInPrintedGroup([{ group: 'A', observed1: '1' }], [])).toBe(
      true,
    );
    expect(
      hasValueInPrintedGroup([{ group: null, observed1: '1' }], ['A']),
    ).toBe(true);
    expect(
      hasValueInPrintedGroup([{ group: ' A ', observed1: '1' }], ['A']),
    ).toBe(false);
  });

  it('AGREES WITH THE PRINT RULE: for every mix of the two fields, the Save rule and the print rule answer the same', () => {
    const texts: Array<string | null> = [null, '', ' ', '\t\n', '0', '9', 'x'];
    for (const o1 of texts) {
      for (const o2 of texts) {
        const print = rowHasValue({
          observed1_raw: o1 ?? '',
          observed2_raw: o2 ?? '',
        });
        const save = hasValueInPrintedGroup(
          [{ group: 'A', observed1: o1, observed2: o2 }],
          [],
        );
        expect([o1, o2, save]).toEqual([o1, o2, print]);
      }
    }
  });
});

describe('randomised: the rule against a plain reference', () => {
  const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const reference = (rows: Row[], off: string[]): number[] => {
    const offSet = new Set(off.map((x) => x.trim()));
    const out: number[] = [];
    for (const r of rows) {
      const g = typeof r.group_name === 'string' ? r.group_name.trim() : '';
      if (g === '') {
        out.push(r.id);
        continue;
      }
      if (offSet.has(g)) continue;
      const any = rows.some((q) => {
        const qg = typeof q.group_name === 'string' ? q.group_name.trim() : '';
        const has =
          (typeof q.observed1_raw === 'string' &&
            q.observed1_raw.trim() !== '') ||
          (typeof q.observed2_raw === 'string' &&
            q.observed2_raw.trim() !== '');
        return qg === g && has;
      });
      if (any) out.push(r.id);
    }
    return out;
  };

  it('1 000 random reports agree with the reference, and the result is stable when applied twice', () => {
    const r = rng(42);
    const groups = [
      '',
      ' ',
      'A',
      ' A ',
      'B',
      'C',
      'a',
      'Café',
      'Café',
      '​',
      "O'B",
      '{x,y}',
    ];
    const vals = ['', ' ', '0', '5', 'Pos', '\t', '-'];
    for (let n = 0; n < 1000; n++) {
      const rows = Array.from({ length: Math.floor(r() * 12) }, (_, i) =>
        row(
          i,
          groups[Math.floor(r() * groups.length)],
          vals[Math.floor(r() * vals.length)],
          vals[Math.floor(r() * vals.length)],
        ),
      );
      const off = Array.from(
        { length: Math.floor(r() * 4) },
        () => groups[Math.floor(r() * groups.length)]!,
      );
      const got = selectPrintedGroups(rows, off).map((x) => x.id);
      expect(got).toEqual(reference(rows, off));
      const again = selectPrintedGroups(
        selectPrintedGroups(rows, off),
        off,
      ).map((x) => x.id);
      expect(again).toEqual(got);
    }
  });
});
