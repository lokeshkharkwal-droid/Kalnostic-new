import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListCommunicationQueryDto } from './list-communication-query.dto';

/** Query params arrive as strings; the global ValidationPipe converts implicitly. */
describe('ListCommunicationQueryDto', () => {
  const asPipe = { enableImplicitConversion: true } as const;
  const errorsOf = async (q: Record<string, unknown>) =>
    validate(plainToInstance(ListCommunicationQueryDto, q, asPipe));

  it('accepts the Communication page params', async () => {
    expect(
      await errorsOf({
        page: '12',
        limit: '10',
        channel: 'SMS',
        state: 'FAILED',
        recipientType: 'PATIENT',
        search: 'ravi',
        from: '2026-11-30T18:30:00.000Z',
        to: '2026-12-01T18:29:59.999Z',
        sortBy: 'recipientName',
        sortOrder: 'asc',
      }),
    ).toEqual([]);
    for (const state of ['SENT', 'FAILED', 'QUEUED', 'SCHEDULED']) {
      expect(await errorsOf({ state })).toEqual([]);
    }
  });

  it('rejects an unknown state / sort and a non-ISO date', async () => {
    expect(await errorsOf({ state: 'READ' })).not.toEqual([]);
    expect(await errorsOf({ sortBy: 'body' })).not.toEqual([]);
    expect(await errorsOf({ sortOrder: 'up' })).not.toEqual([]);
    expect(await errorsOf({ from: 'yesterday' })).not.toEqual([]);
  });

  it('keeps the page-size cap (counts no longer depend on it)', async () => {
    expect(await errorsOf({ limit: '100' })).toEqual([]);
    expect(await errorsOf({ limit: '101' })).not.toEqual([]);
  });
});
