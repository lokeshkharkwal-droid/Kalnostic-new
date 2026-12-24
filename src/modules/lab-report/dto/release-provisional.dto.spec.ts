import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ReleaseProvisionalDto } from './release-provisional.dto';

const check = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(ReleaseProvisionalDto, body))).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

describe('ReleaseProvisionalDto', () => {
  it('accepts a normal note and next-update text', async () => {
    expect(
      await check({ note: 'Culture pending', nextUpdateText: 'In 48 hours' }),
    ).toEqual([]);
  });

  it('rejects a NUL character in the note (Postgres cannot store it)', async () => {
    const errs = await check({ note: 'bad \u0000 note' });
    expect(errs).toEqual(['note must not contain a NUL (null) character']);
  });

  it('rejects a NUL character in the next-update text, even at the edges', async () => {
    for (const t of ['\u0000', 'x\u0000', '\u0000x', 'a\u0000b']) {
      expect(await check({ note: 'ok', nextUpdateText: t })).toEqual([
        'nextUpdateText must not contain a NUL (null) character',
      ]);
    }
  });

  it('still accepts other control and unicode characters (tab, newline, emoji, RTL)', async () => {
    expect(
      await check({ note: 'a\tb\nc 🧪 نتيجة', nextUpdateText: 'e\u0301' }),
    ).toEqual([]);
  });

  it('keeps the existing limits: 2000 / 200 ok, one more is refused', async () => {
    expect(
      await check({ note: 'a'.repeat(2000), nextUpdateText: 'b'.repeat(200) }),
    ).toEqual([]);
    expect((await check({ note: 'a'.repeat(2001) })).length).toBe(1);
    expect(
      (await check({ note: 'ok', nextUpdateText: 'b'.repeat(201) })).length,
    ).toBe(1);
  });
});
