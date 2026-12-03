import { PrismaService } from '../../prisma/prisma.service';
import { InternalException } from '../../common/exceptions/kaltros.exception';
import { UsernameGeneratorService } from './username-generator.service';

function build(findUnique: jest.Mock) {
  const prisma = { personCredentials: { findUnique } };
  return new UsernameGeneratorService(prisma as unknown as PrismaService);
}

describe('UsernameGeneratorService (patient usernames)', () => {
  const PATTERN = /^PTL-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

  it('builds PTL- plus six characters from the safe alphabet (no I, O, 0 or 1)', () => {
    const service = build(jest.fn());
    for (let i = 0; i < 500; i++) {
      const candidate = service.generatePatientCandidate();
      expect(candidate).toMatch(PATTERN);
      expect(candidate.slice(4)).not.toMatch(/[IO01]/);
    }
  });

  it('cannot equal a staff username (typed ones are lowercase, generated ones have five letters before the dash)', () => {
    const service = build(jest.fn());
    const candidate = service.generatePatientCandidate();
    expect(candidate).not.toMatch(/^[a-z0-9._]+$/); // typed staff / panel usernames
    expect(candidate).not.toMatch(/^[A-Z]{5}-\d{5}$/); // generated staff usernames
  });

  it('returns the first candidate that is not taken', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const service = build(findUnique);

    const username = await service.generatePatientUsername();

    expect(username).toMatch(PATTERN);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('retries when a candidate is taken, and gives up with a typed exception', async () => {
    const taken = jest.fn().mockResolvedValue({ id: 'x' });
    await expect(build(taken).generatePatientUsername()).rejects.toBeInstanceOf(
      InternalException,
    );
    expect(taken).toHaveBeenCalledTimes(10);

    const takenOnce = jest
      .fn()
      .mockResolvedValueOnce({ id: 'x' })
      .mockResolvedValue(null);
    await build(takenOnce).generatePatientUsername();
    expect(takenOnce).toHaveBeenCalledTimes(2);
  });
});
