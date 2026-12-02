import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CommunicationDeliveryQueryDto } from './communication-delivery-query.dto';

/** Query params arrive as strings; the global ValidationPipe converts implicitly. */
describe('CommunicationDeliveryQueryDto', () => {
  const asPipe = { enableImplicitConversion: true } as const;
  const uuid = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const parse = async (q: Record<string, unknown>) => {
    const dto = plainToInstance(CommunicationDeliveryQueryDto, q, asPipe);
    return { dto, errors: await validate(dto) };
  };

  it('splits a comma-separated id list', async () => {
    const { dto, errors } = await parse({ ids: `${uuid(1)},${uuid(2)},` });
    expect(errors).toEqual([]);
    expect(dto.ids).toEqual([uuid(1), uuid(2)]);
  });

  it('accepts a repeated param (already an array)', async () => {
    const { errors } = await parse({ ids: [uuid(1), uuid(2)] });
    expect(errors).toEqual([]);
  });

  it('rejects a missing / empty list, a non-uuid and more than 50 ids', async () => {
    expect((await parse({})).errors).not.toEqual([]);
    expect((await parse({ ids: '' })).errors).not.toEqual([]);
    expect((await parse({ ids: `${uuid(1)},nope` })).errors).not.toEqual([]);
    const many = Array.from({ length: 51 }, (_, i) => uuid(i)).join(',');
    expect((await parse({ ids: many })).errors).not.toEqual([]);
    const fifty = Array.from({ length: 50 }, (_, i) => uuid(i)).join(',');
    expect((await parse({ ids: fifty })).errors).toEqual([]);
  });
});
