import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { SaveRegistrationSettingsDto } from './save-registration-settings.dto';

/** The global pipe's options (main.ts): implicit conversion is what made "false" true. */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
});
const body: ArgumentMetadata = {
  type: 'body',
  metatype: SaveRegistrationSettingsDto,
};
const receive = (sent: object) => pipe.transform(sent, body) as Promise<object>;

describe('SaveRegistrationSettingsDto', () => {
  it.each(['false', 'true', 'abc', 0, 1, null])(
    'refuses %p for a switch',
    async (value) => {
      await expect(
        receive({ General_ViewPastOrders: value }),
      ).rejects.toThrow();
    },
  );

  it.each([true, false])('accepts %p for a switch', async (value) => {
    await expect(
      receive({ General_ViewPastOrders: value }),
    ).resolves.toMatchObject({ General_ViewPastOrders: value });
  });

  it('refuses null for a number and a choice, but either may be left out', async () => {
    await expect(
      receive({ ChargesAndDeductions_MinimumTdsPercent: null }),
    ).rejects.toThrow();
    await expect(
      receive({ General_DefaultPaymentMode: null }),
    ).rejects.toThrow();
    await expect(receive({})).resolves.toBeInstanceOf(
      SaveRegistrationSettingsDto,
    );
  });
});
