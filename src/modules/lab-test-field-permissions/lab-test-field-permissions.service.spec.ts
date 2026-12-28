import { LabTestFieldPermissionsService } from './lab-test-field-permissions.service';

type Config = Record<string, Record<string, boolean>>;

/** The service over one stored `config` (null = the tenant never saved). */
function build(config: Config | null) {
  const upsert = jest.fn((_args: { update: { config: Config } }) =>
    Promise.resolve({}),
  );
  const prisma = {
    labTestFieldPermissionSetting: {
      findUnique: jest.fn().mockResolvedValue(config ? { config } : null),
      upsert,
    },
  };
  return {
    service: new LabTestFieldPermissionsService(prisma as never),
    upsert,
  };
}

describe('LabTestFieldPermissionsService — Pricing fields', () => {
  it('lists the pricing fields in form order, all allowed by default', async () => {
    const config = await build(null).service.getForTenant('t');
    expect(Object.keys(config.Pricing!)).toEqual([
      'Price MSRP',
      'Price Maximum',
      'Price Minimum',
      'Price Original',
      'Franchise Price',
      'Franchisee Price – B2B',
      'Emergency Price',
      'Emergency Price – B2B',
      'Allow Discounts',
      'Discount Cap',
      'Allow Price Override',
      'Allow Partial Billing',
    ]);
    expect(Object.values(config.Pricing!).every(Boolean)).toBe(true);
    expect(config.Flags).not.toHaveProperty('Allow Discounts');
  });

  it('a denial of Allow Discounts saved under Flags still applies after the move', async () => {
    const { service } = build({ Flags: { 'Allow Discounts': false } });
    const config = await service.getForTenant('t');
    expect(config.Pricing!['Allow Discounts']).toBe(false);
  });

  it('the value saved under Pricing wins over the old one, and saving keeps it there', async () => {
    const { service, upsert } = build({ Flags: { 'Allow Discounts': false } });
    const saved = await service.saveForTenant('t', {
      config: { Pricing: { 'Allow Discounts': true } },
    });
    expect(saved.Pricing!['Allow Discounts']).toBe(true);
    const stored = upsert.mock.calls[0]![0].update.config;
    expect(stored.Pricing!['Allow Discounts']).toBe(true);
    expect(stored.Flags).not.toHaveProperty('Allow Discounts');
  });

  it('denials of the renamed Franchise Price and Emergency Price keep applying', async () => {
    const { service } = build({
      Pricing: { 'Franchise Price': false, 'Emergency Price': false },
    });
    const { Pricing } = await service.getForTenant('t');
    expect(Pricing).toMatchObject({
      'Franchise Price': false,
      'Emergency Price': false,
      'Franchisee Price – B2B': true,
      'Emergency Price – B2B': true,
    });
  });
});
