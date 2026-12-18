import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpsertResultValuesDto } from './upsert-result-values.dto';
import { UpdateProvisionalResultsDto } from './update-provisional-results.dto';

const PARAM = '11111111-1111-4111-8111-111111111111';
const one = (extra: Record<string, unknown> = {}) => ({
  resultParamId: PARAM,
  observed1: '10',
  ...extra,
});

async function errors(
  cls: new () => object,
  body: Record<string, unknown>,
): Promise<string[]> {
  const dto = plainToInstance(cls, body, { enableImplicitConversion: true });
  return (await validate(dto)).flatMap((e) => [
    e.property,
    ...(e.children ?? []).flatMap((c) => [
      c.property,
      ...(c.children ?? []).map((g) => g.property),
    ]),
  ]);
}

describe.each([
  ['UpsertResultValuesDto', UpsertResultValuesDto],
  ['UpdateProvisionalResultsDto', UpdateProvisionalResultsDto],
])('%s: the tick list (unprintedGroups)', (_name, cls) => {
  it('accepts a list, an empty list and no list at all', async () => {
    expect(
      await errors(cls, { values: [one()], unprintedGroups: ['Group B'] }),
    ).toEqual([]);
    expect(await errors(cls, { values: [one()], unprintedGroups: [] })).toEqual(
      [],
    );
    expect(await errors(cls, { values: [one()] })).toEqual([]);
  });

  it.each([
    ['an object', { a: 1 }],
    ['an empty object', {}],
    ['a string', 'Group B'],
    ['a number', 7],
    ['true', true],
  ])('refuses %s instead of turning it into an empty list', async (_l, v) => {
    expect(
      await errors(cls, { values: [one()], unprintedGroups: v }),
    ).toContain('unprintedGroups');
  });

  it('refuses a list that holds something other than text', async () => {
    expect(
      await errors(cls, { values: [one()], unprintedGroups: [1, { a: 1 }] }),
    ).toContain('unprintedGroups');
  });

  // A NUL character (in a name or a value) is refused by the global `rejectNullBytes` middleware in main.ts with a 400, before the
  // DTO is reached; that is tested in common/utils/null-byte.util.spec.ts, so it is not repeated here.
  it('limits: 200 names, each up to 255 characters (the longest group name Master Data accepts)', async () => {
    expect(
      await errors(cls, {
        values: [one()],
        unprintedGroups: Array.from({ length: 200 }, () => 'a'.repeat(255)),
      }),
    ).toEqual([]);
    expect(
      await errors(cls, {
        values: [one()],
        unprintedGroups: Array.from({ length: 201 }, () => 'a'),
      }),
    ).toContain('unprintedGroups');
    expect(
      await errors(cls, {
        values: [one()],
        unprintedGroups: ['a'.repeat(256)],
      }),
    ).toContain('unprintedGroups');
  });

  it.each(['untickGroups', 'tickGroups'])(
    '%s: accepts a list of names, and refuses an object, a string, a number or a non-text item',
    async (field) => {
      expect(
        await errors(cls, { values: [one()], [field]: ['A', 'B'] }),
      ).toEqual([]);
      expect(await errors(cls, { values: [one()], [field]: [] })).toEqual([]);
      expect(await errors(cls, { values: [one()] })).toEqual([]);
      for (const bad of [
        { a: 1 },
        'A',
        3,
        true,
        [1],
        [null],
        ['a'.repeat(256)],
      ]) {
        expect(await errors(cls, { values: [one()], [field]: bad })).toContain(
          field,
        );
      }
      expect(
        await errors(cls, {
          values: [one()],
          [field]: Array.from({ length: 201 }, () => 'a'),
        }),
      ).toContain(field);
    },
  );
});
