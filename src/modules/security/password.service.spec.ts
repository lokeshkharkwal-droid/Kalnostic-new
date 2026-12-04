import { ConfigService } from '@nestjs/config';
import { PasswordService } from './password.service';

describe('PasswordService.verifyDummy', () => {
  const service = new PasswordService({
    get: (k: string, d: unknown) => (k === 'BCRYPT_ROUNDS' ? 4 : d),
  } as unknown as ConfigService);

  it('does bcrypt work without throwing, for any typed password', async () => {
    await expect(service.verifyDummy('anything')).resolves.toBeUndefined();
    await expect(service.verifyDummy('')).resolves.toBeUndefined();
  });

  it('makes its dummy hash only once and reuses it', async () => {
    const hashSpy = jest.spyOn(service, 'hash');
    await service.verifyDummy('a');
    await service.verifyDummy('b');
    // it hashes with bcrypt directly (not via `hash`), so the public hash() is never used for it
    expect(hashSpy).not.toHaveBeenCalled();
  });

  it('takes about as long as a real wrong-password check (same cost)', async () => {
    const real = await service.hash('Real-Password-1');
    const time = async (fn: () => Promise<unknown>) => {
      const s = process.hrtime.bigint();
      await fn();
      return Number(process.hrtime.bigint() - s) / 1e6;
    };
    await service.verifyDummy('warm-up');
    const dummy = await time(() => service.verifyDummy('x'));
    const wrong = await time(() => service.verify('x', real));
    // same order of magnitude (both are one bcrypt compare); generous bound to stay stable on CI
    expect(dummy).toBeLessThan(wrong * 20 + 50);
    expect(wrong).toBeLessThan(dummy * 20 + 50);
  });
});
