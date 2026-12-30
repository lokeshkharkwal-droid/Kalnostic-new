import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { adoptRenamedGroups } from './utils/group-selection.util';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';

/** A small repeatable random generator, so a failing round can be replayed. */
function random(seed: number) {
  return (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
}

/** Rows of one report after Master Data renamed some groups (swaps and chains included, never a merge). */
function scenario(seed: number) {
  const next = random(seed + 7);
  const pool = ['A', 'B', 'C', 'D', 'E', 'F'];
  const old = pool.slice(0, 2 + next(3));
  const free = [...pool];
  const newName = new Map(
    old.map((g) => [g, free.splice(next(free.length), 1)[0]!]),
  );
  const rows = old.flatMap((g) =>
    Array.from({ length: 1 + next(3) }, (_, i) => {
      const filled = next(2) === 0;
      return {
        paramId: `${g}${i}`,
        was: g,
        frozen: filled ? g : undefined,
        live: newName.get(g)!,
      };
    }),
  );
  return rows;
}

describe('adoptRenamedGroups under random renames', () => {
  const rounds = Array.from({ length: 3000 }, (_, i) => scenario(i));
  const shown = (
    r: { paramId: string; live: string },
    out: ReturnType<typeof adoptRenamedGroups>,
  ) => out.get(r.paramId)?.from ?? r.live;

  it('every unfilled result of a renamed group stays under its old name', () => {
    const wrong = rounds.flatMap((rows, seed) => {
      const out = adoptRenamedGroups(rows);
      const released = new Set(rows.filter((r) => r.frozen).map((r) => r.was));
      return rows
        .filter((r) => !r.frozen && released.has(r.was))
        .filter((r) => shown(r, out) !== r.was)
        .map((r) => `seed ${seed}: ${r.paramId} shown as ${shown(r, out)}`);
    });
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it('never touches a filled result and does not depend on row order', () => {
    for (const rows of rounds) {
      const out = adoptRenamedGroups(rows);
      expect(rows.filter((r) => r.frozen && out.has(r.paramId))).toEqual([]);
      expect(adoptRenamedGroups([...rows].reverse())).toEqual(out);
    }
  });
});

describe('the worklist boolean filters', () => {
  const read = (query: Record<string, unknown>) =>
    plainToInstance(ListLabReportsDto, query, {
      enableImplicitConversion: true,
    });
  const keys = ['urgent', 'outsource', 'homeCollection'] as const;

  it.each([
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
    ['', undefined],
    [undefined, undefined],
  ])('reads %p as %p', (raw, expected) => {
    const dto = read(
      Object.fromEntries(keys.map((k) => [k, raw])) as Record<string, unknown>,
    );
    for (const k of keys) expect(dto[k]).toBe(expected);
  });
});
