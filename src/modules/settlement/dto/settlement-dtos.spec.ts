import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { SettlementPartyType } from '@prisma/client';
import { ApproveSettlementDto } from './approve-settlement.dto';
import { CreateSettlementDto } from './create-settlement.dto';
import { UpdateSettlementDto } from './update-settlement.dto';

/**
 * The settlement approved amount is editable ONLY at creation. Approve and Edit
 * must refuse an `approvedAmount` — enforced by the global ValidationPipe config
 * (`whitelist` + `forbidNonWhitelisted`, see `main.ts`) since neither DTO declares
 * the field. Uses the same pipe options as the app so the test fails if a future
 * change re-adds the field.
 */
describe('Settlement DTOs — approved amount is read-only after creation', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const validate = (metatype: new () => object, value: unknown) =>
    pipe.transform(value, { type: 'body', metatype });

  it.each([
    ['ApproveSettlementDto', ApproveSettlementDto],
    ['UpdateSettlementDto', UpdateSettlementDto],
  ])('%s rejects approvedAmount', async (_name, metatype) => {
    await expect(
      validate(metatype, { approvedAmount: 100, notes: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['ApproveSettlementDto', ApproveSettlementDto],
    ['UpdateSettlementDto', UpdateSettlementDto],
  ])('%s still accepts notes + attachmentUrl', async (_name, metatype) => {
    await expect(
      validate(metatype, {
        notes: 'Verified',
        attachmentUrl: 'https://example.com/doc.pdf',
      }),
    ).resolves.toMatchObject({ notes: 'Verified' });
  });

  it('CreateSettlementDto still accepts an approvedAmount (editable at creation)', async () => {
    await expect(
      validate(CreateSettlementDto, {
        partyType: SettlementPartyType.B2B,
        sourcePaymentIds: ['0b6f4c1e-8a7b-4d2e-9f3a-1c2d3e4f5a6b'],
        approvedAmount: 500,
      }),
    ).resolves.toMatchObject({ approvedAmount: 500 });
  });
});
