import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ApplyPriceSyncDto, MAX_SYNC_CHOICES } from './price-sync.dto';
import { UpdateOrderDto } from './update-order.dto';

/**
 * What the real request pipeline (same options as `main.ts`) does with hostile or sloppy bodies for the two DTOs
 * this feature touches. Anything the pipe lets through must be harmless to the service behind it.
 */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});
const run = <T>(metatype: new () => T, body: unknown): Promise<T> =>
  pipe.transform(body, { type: 'body', metatype }) as Promise<T>;
const rejects = async (metatype: new () => object, body: unknown) => {
  await expect(run(metatype, body)).rejects.toBeInstanceOf(BadRequestException);
};
const uuid = () => randomUUID();

describe('ApplyPriceSyncDto through the request pipe', () => {
  it('accepts an empty body and a full, valid one', async () => {
    await expect(run(ApplyPriceSyncDto, {})).resolves.toBeDefined();
    const full = await run(ApplyPriceSyncDto, {
      decisions: [{ orderItemId: uuid(), decision: 'DELETE' }],
      clearLineDiscountItemIds: [uuid()],
      clearOrderDiscount: true,
    });
    expect(full.decisions).toHaveLength(1);
    expect(full.clearOrderDiscount).toBe(true);
  });

  it('takes an optional expectedContextKey (the fingerprint of the preview on screen) and caps its length', async () => {
    const dto = await run(ApplyPriceSyncDto, {
      expectedContextKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    });
    expect(dto.expectedContextKey).toBe('a1b2c3d4e5f60718293a4b5c6d7e8f90');
    await expect(run(ApplyPriceSyncDto, {})).resolves.toMatchObject({});
    await rejects(ApplyPriceSyncDto, { expectedContextKey: 'x'.repeat(129) });
    await expect(
      run(ApplyPriceSyncDto, { expectedContextKey: 'x'.repeat(128) }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['decisions is not an array', { decisions: 'DELETE' }],
    ['decisions is an object', { decisions: { orderItemId: 'x' } }],
    [
      'an item id that is not a uuid',
      { decisions: [{ orderItemId: 'nope', decision: 'DELETE' }] },
    ],
    [
      'an empty item id',
      { decisions: [{ orderItemId: '', decision: 'CONTINUE' }] },
    ],
    [
      'a lower-case decision',
      { decisions: [{ orderItemId: uuid(), decision: 'delete' }] },
    ],
    [
      'an unknown decision',
      { decisions: [{ orderItemId: uuid(), decision: 'KEEP' }] },
    ],
    ['a missing decision', { decisions: [{ orderItemId: uuid() }] }],
    ['a null entry', { decisions: [null] }],
    ['a number entry', { decisions: [5] }],
    [
      'an extra field inside a decision',
      { decisions: [{ orderItemId: uuid(), decision: 'DELETE', price: 1 }] },
    ],
    ['an extra top-level field (tenantId)', { tenantId: uuid() }],
    ['an extra top-level field (branchId)', { branchId: uuid() }],
    [
      'an extra top-level field (prices)',
      { prices: [{ id: uuid(), price: 0 }] },
    ],
    [
      'clearLineDiscountItemIds with a non-uuid',
      { clearLineDiscountItemIds: ['x'] },
    ],
    [
      'clearLineDiscountItemIds not an array',
      { clearLineDiscountItemIds: uuid() },
    ],
    [
      'clearOrderDiscount that is not a boolean',
      { clearOrderDiscount: 'maybe' },
    ],
  ])('rejects %s', async (_label, body) => {
    await rejects(ApplyPriceSyncDto, body);
  });

  it(`rejects more than ${MAX_SYNC_CHOICES} decisions or discount ids (oversized body), accepts exactly ${MAX_SYNC_CHOICES}`, async () => {
    const decisions = (n: number) =>
      Array.from({ length: n }, () => ({
        orderItemId: uuid(),
        decision: 'CONTINUE',
      }));
    const ids = (n: number) => Array.from({ length: n }, () => uuid());
    await expect(
      run(ApplyPriceSyncDto, { decisions: decisions(MAX_SYNC_CHOICES) }),
    ).resolves.toBeDefined();
    await rejects(ApplyPriceSyncDto, {
      decisions: decisions(MAX_SYNC_CHOICES + 1),
    });
    await expect(
      run(ApplyPriceSyncDto, {
        clearLineDiscountItemIds: ids(MAX_SYNC_CHOICES),
      }),
    ).resolves.toBeDefined();
    await rejects(ApplyPriceSyncDto, {
      clearLineDiscountItemIds: ids(MAX_SYNC_CHOICES + 1),
    });
  });

  it('null for an optional array / flag passes validation (the service treats it as "none")', async () => {
    const dto = await run(ApplyPriceSyncDto, {
      decisions: null,
      clearLineDiscountItemIds: null,
      clearOrderDiscount: null,
    });
    expect(dto.decisions ?? []).toEqual([]);
    expect(dto.clearLineDiscountItemIds ?? []).toEqual([]);
    expect(Boolean(dto.clearOrderDiscount)).toBe(false);
  });

  it('the destructive flag clearOrderDiscount only takes a real boolean: the TEXT "false" / "true" / "no" is refused, not silently turned into true', async () => {
    for (const text of ['false', 'true', 'no', '0', '1', '']) {
      await rejects(ApplyPriceSyncDto, { clearOrderDiscount: text });
    }
    expect(
      (await run(ApplyPriceSyncDto, { clearOrderDiscount: false }))
        .clearOrderDiscount,
    ).toBe(false);
    expect(
      (await run(ApplyPriceSyncDto, { clearOrderDiscount: true }))
        .clearOrderDiscount,
    ).toBe(true);
  });
});

describe('UpdateOrderDto through the request pipe: referral ids, dues amount, Patient Category', () => {
  const FIELDS = [
    'referralPanelId',
    'referredByDoctorId',
    'internalReferralId',
    'externalReferralId',
    'ptCategoryId',
  ] as const;

  it.each(FIELDS)(
    '%s: a uuid and null are accepted; "", text, a number and an object are rejected',
    async (field) => {
      await expect(
        run(UpdateOrderDto, { [field]: uuid() }),
      ).resolves.toBeDefined();
      await expect(
        run(UpdateOrderDto, { [field]: null }),
      ).resolves.toBeDefined();
      for (const bad of ['', 'abc', 5, {}, [uuid()], ' ']) {
        await rejects(UpdateOrderDto, { [field]: bad });
      }
    },
  );

  it.each([
    ['0', 0, true],
    ['500', 500, true],
    ['negative', -1, false],
    ['a fraction', 1.5, false],
    ['NaN', Number.NaN, false],
    ['a word', 'abc', false],
    ['an object', {}, false],
    ['null', null, true], // @IsOptional: the service reads it as "not given"
  ])('previousDuesCleared %s', async (_label, value, ok) => {
    const p = run(UpdateOrderDto, { previousDuesCleared: value });
    if (ok) await expect(p).resolves.toBeDefined();
    else await expect(p).rejects.toBeInstanceOf(BadRequestException);
  });

  it('previousDuesCleared sent as numeric TEXT is converted to a number (JSON clients send numbers anyway)', async () => {
    const dto = await run(UpdateOrderDto, {
      previousDuesCleared: '250' as unknown as number,
    });
    expect(dto.previousDuesCleared).toBe(250);
  });

  it('a huge previousDuesCleared passes the pipe (no maximum): only the server-side "cannot exceed what is owed" check bounds it', async () => {
    const dto = await run(UpdateOrderDto, {
      previousDuesCleared: 2_000_000_000,
    });
    expect(dto.previousDuesCleared).toBe(2_000_000_000);
  });

  it.each(['tenantId', 'branchId', 'createdBy', 'priceSyncPending'])(
    'rejects the field %s (never a client input)',
    async (field) => {
      await rejects(UpdateOrderDto, {
        [field]: field === 'priceSyncPending' ? true : uuid(),
      });
    },
  );
});
