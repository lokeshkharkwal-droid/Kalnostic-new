import { PrismaService } from '../../prisma/prisma.service';
import { BranchService } from '../branch/branch.service';
import { RegistrationSettingsService } from './registration-settings.service';
import { SaveRegistrationSettingsDto } from './dto/save-registration-settings.dto';
import { ConflictingDiscountModeException } from './exceptions/registration-settings.exceptions';
import { ValidationException } from '../../common/exceptions/kaltros.exception';

/**
 * Unit coverage for the branch-scoped upsert semantics and the two business
 * rules from the LIMS Settings doc: min/max threshold ordering and the
 * mutually-exclusive discount-mode toggles.
 */
describe('RegistrationSettingsService', () => {
  const prismaMock = {
    registrationSetting: {
      upsert: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
  };
  const branchServiceMock = {
    findById: jest.fn(),
  };

  let service: RegistrationSettingsService;

  beforeEach(() => {
    jest.clearAllMocks();
    branchServiceMock.findById.mockResolvedValue({ id: 'b1', tenantId: 't1' });
    service = new RegistrationSettingsService(
      prismaMock as unknown as PrismaService,
      branchServiceMock as unknown as BranchService,
    );
  });

  describe('getForBranch', () => {
    it('validates the branch then upserts with defaults on first access', async () => {
      prismaMock.registrationSetting.upsert.mockResolvedValue({
        tenantId: 't1',
        branchId: 'b1',
      });

      const result = await service.getForBranch('t1', 'b1');

      expect(branchServiceMock.findById).toHaveBeenCalledWith('b1', 't1');
      expect(prismaMock.registrationSetting.upsert).toHaveBeenCalledWith({
        where: { tenantId_branchId: { tenantId: 't1', branchId: 'b1' } },
        create: { tenantId: 't1', branchId: 'b1' },
        update: {},
      });
      expect(result).toEqual({ tenantId: 't1', branchId: 'b1' });
    });
  });

  describe('saveForBranch', () => {
    it('upserts only the provided fields (partial patch)', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue(null);
      prismaMock.registrationSetting.upsert.mockResolvedValue({
        tenantId: 't1',
        branchId: 'b1',
        General_DefaultPaymentMode: 'UPI',
      });

      const dto = { General_DefaultPaymentMode: 'UPI' as const };
      const result = await service.saveForBranch('t1', 'b1', dto);

      expect(prismaMock.registrationSetting.upsert).toHaveBeenCalledWith({
        where: { tenantId_branchId: { tenantId: 't1', branchId: 'b1' } },
        create: { tenantId: 't1', branchId: 'b1', ...dto },
        update: { ...dto },
      });
      expect(result.General_DefaultPaymentMode).toBe('UPI');
    });

    it.each([
      [
        'EmergencyPricing_ApplyEmergencyPricesInNonOperatingHours',
        'EmergencyPricing_OverrideEmergencyPrices',
      ],
      [
        'EmergencyPricing_OverrideEmergencyPrices',
        'EmergencyPricing_ApplyEmergencyPricesInNonOperatingHours',
      ],
    ] as const)(
      'saving %s alone never touches %s (independent toggles)',
      async (changed, other) => {
        // Existing row has BOTH toggles on; switching one off must leave the
        // other exactly as stored — no cross-field rule ties them together.
        prismaMock.registrationSetting.findUnique.mockResolvedValue({
          tenantId: 't1',
          branchId: 'b1',
          EmergencyPricing_ApplyEmergencyPricesInNonOperatingHours: true,
          EmergencyPricing_OverrideEmergencyPrices: true,
        });
        prismaMock.registrationSetting.upsert.mockResolvedValue({});

        await service.saveForBranch('t1', 'b1', { [changed]: false });

        const [arg] = prismaMock.registrationSetting.upsert.mock.calls[0] as [
          { update: Record<string, unknown>; create: Record<string, unknown> },
        ];
        expect(arg.update).toEqual({ [changed]: false });
        expect(arg.update).not.toHaveProperty(other);
        expect(arg.create).not.toHaveProperty(other);
      },
    );

    it('rejects a minimum discount percent above the maximum in the same payload', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue(null);

      await expect(
        service.saveForBranch('t1', 'b1', {
          ChargesAndDeductions_MinimumDiscountPercent: 80,
          ChargesAndDeductions_MaximumDiscountPercent: 20,
        }),
      ).rejects.toThrow(ValidationException);
      expect(prismaMock.registrationSetting.upsert).not.toHaveBeenCalled();
    });

    it('rejects raising the minimum above an already-saved maximum', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue({
        ChargesAndDeductions_MinimumTdsPercent: 5,
        ChargesAndDeductions_MaximumTdsPercent: 10,
      });

      await expect(
        service.saveForBranch('t1', 'b1', {
          ChargesAndDeductions_MinimumTdsPercent: 15,
        }),
      ).rejects.toThrow(ValidationException);
    });

    // The DTO class as the ValidationPipe builds it: every setting that was not sent is
    // present as `undefined`, which used to hide the saved value from these checks.
    const received = (sent: Partial<SaveRegistrationSettingsDto>) =>
      Object.assign(new SaveRegistrationSettingsDto(), {
        ChargesAndDeductions_MaximumTdsPercent: undefined,
        ChargesAndDeductions_AllowOrderDiscountOnly: undefined,
        ...sent,
      });

    it('checks a partial patch against the saved row, not against its unsent fields', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue({
        ChargesAndDeductions_MinimumTdsPercent: 10,
        ChargesAndDeductions_MaximumTdsPercent: 20,
        ChargesAndDeductions_AllowOrderDiscountOnly: true,
      });

      await expect(
        service.saveForBranch(
          't1',
          'b1',
          received({ ChargesAndDeductions_MinimumTdsPercent: 21 }),
        ),
      ).rejects.toThrow(ValidationException);
      await expect(
        service.saveForBranch(
          't1',
          'b1',
          received({ ChargesAndDeductions_AllowLineDiscountOnly: true }),
        ),
      ).rejects.toThrow(ConflictingDiscountModeException);
      expect(prismaMock.registrationSetting.upsert).not.toHaveBeenCalled();
    });

    it('checks a partial patch of the business-wide row the same way', async () => {
      prismaMock.registrationSetting.findFirst.mockResolvedValue({
        id: 'r1',
        ChargesAndDeductions_MaximumTdsPercent: 20,
      });

      await expect(
        service.saveTenantLevel(
          't1',
          received({ ChargesAndDeductions_MinimumTdsPercent: 21 }),
        ),
      ).rejects.toThrow(ValidationException);
    });

    it('allows more than one discount mode as long as at most one is true', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue({
        ChargesAndDeductions_AllowOrderDiscountOnly: true,
        ChargesAndDeductions_AllowLineDiscountOnly: false,
      });
      prismaMock.registrationSetting.upsert.mockResolvedValue({});

      await expect(
        service.saveForBranch('t1', 'b1', {
          ChargesAndDeductions_AllowLineDiscountOnly: false,
        }),
      ).resolves.toBeDefined();
    });

    it('rejects enabling a second mutually-exclusive discount mode', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue({
        ChargesAndDeductions_AllowOrderDiscountOnly: true,
      });

      await expect(
        service.saveForBranch('t1', 'b1', {
          ChargesAndDeductions_AllowLineDiscountOnly: true,
        }),
      ).rejects.toThrow(ConflictingDiscountModeException);
      expect(prismaMock.registrationSetting.upsert).not.toHaveBeenCalled();
    });

    it('rejects all three discount modes enabled at once in a single payload', async () => {
      prismaMock.registrationSetting.findUnique.mockResolvedValue(null);

      await expect(
        service.saveForBranch('t1', 'b1', {
          ChargesAndDeductions_AllowOrderDiscountOnly: true,
          ChargesAndDeductions_AllowLineDiscountOnly: true,
          ChargesAndDeductions_AllowBothOrderAndLineDiscount: true,
        }),
      ).rejects.toThrow(ConflictingDiscountModeException);
    });
  });

  describe('getEnums', () => {
    it('returns the enum lists consumed by the frontend selects', () => {
      const enums = service.getEnums();

      expect(enums).toHaveProperty('defaultPaymentModes');
      expect(enums).toHaveProperty('quotationValidityUnits');
    });
  });
  /* Branch Settings › Registration Settings: "Use Branch Address for Patient".
     Owned by the Branch Admin; it only decides what a NEW patient form starts
     with, so these paths never read or write a patient. */
  describe('Use Branch Address for Patient', () => {
    const branchWithAddress = {
      id: 'b1',
      tenantId: 't1',
      addressLine: '  12 MG Road ',
      country: 'India',
      state: 'Karnataka',
      city: 'Bengaluru',
      pincode: '560001',
    };

    it('reads the switch of the branch it is given; a branch with no row is OFF', async () => {
      prismaMock.registrationSetting.findFirst.mockResolvedValue(null);
      await expect(
        service.getUseBranchAddressForPatient('t1', 'b1'),
      ).resolves.toBe(false);
      expect(branchServiceMock.findById).toHaveBeenCalledWith('b1', 't1');
      expect(prismaMock.registrationSetting.findFirst).toHaveBeenCalledWith({
        where: { tenantId: 't1', branchId: 'b1', deletedAt: null },
        select: { Patients_UseBranchAddressForPatient: true },
      });

      prismaMock.registrationSetting.findFirst.mockResolvedValue({
        Patients_UseBranchAddressForPatient: true,
      });
      await expect(
        service.getUseBranchAddressForPatient('t1', 'b1'),
      ).resolves.toBe(true);
    });

    it('saves only this switch for the branch (no other setting is re-validated)', async () => {
      prismaMock.registrationSetting.upsert.mockResolvedValue({
        Patients_UseBranchAddressForPatient: true,
      });
      await expect(
        service.saveUseBranchAddressForPatient('t1', 'b1', true),
      ).resolves.toBe(true);
      expect(prismaMock.registrationSetting.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.registrationSetting.upsert).toHaveBeenCalledWith({
        where: { tenantId_branchId: { tenantId: 't1', branchId: 'b1' } },
        create: {
          tenantId: 't1',
          branchId: 'b1',
          Patients_UseBranchAddressForPatient: true,
        },
        update: { Patients_UseBranchAddressForPatient: true },
        select: { Patients_UseBranchAddressForPatient: true },
      });
    });

    it('a switch left out keeps its value (empty patch)', async () => {
      prismaMock.registrationSetting.upsert.mockResolvedValue({
        Patients_UseBranchAddressForPatient: false,
      });
      await service.saveUseBranchAddressForPatient('t1', 'b1', undefined);
      expect(prismaMock.registrationSetting.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { tenantId: 't1', branchId: 'b1' },
          update: {},
        }),
      );
    });

    it('a missing/other-tenant branch is rejected before anything is saved', async () => {
      branchServiceMock.findById.mockRejectedValue(new Error('no branch'));
      await expect(
        service.saveUseBranchAddressForPatient('t1', 'bX', true),
      ).rejects.toThrow('no branch');
      expect(prismaMock.registrationSetting.upsert).not.toHaveBeenCalled();
    });

    describe('getPatientAddressDefault', () => {
      it('switch ON: the branch address in patient field names, trimmed', async () => {
        branchServiceMock.findById.mockResolvedValue(branchWithAddress);
        prismaMock.registrationSetting.findFirst.mockResolvedValue({
          Patients_UseBranchAddressForPatient: true,
        });
        await expect(
          service.getPatientAddressDefault('t1', 'b1'),
        ).resolves.toEqual({
          enabled: true,
          address: {
            addressLine1: '12 MG Road',
            country: 'India',
            state: 'Karnataka',
            city: 'Bengaluru',
            pincode: '560001',
          },
        });
        expect(branchServiceMock.findById).toHaveBeenCalledWith('b1', 't1');
        // Read-only: no settings row is created by this read.
        expect(prismaMock.registrationSetting.upsert).not.toHaveBeenCalled();
      });

      it('switch OFF (or no row yet): disabled and no address', async () => {
        branchServiceMock.findById.mockResolvedValue(branchWithAddress);
        prismaMock.registrationSetting.findFirst.mockResolvedValue(null);
        await expect(
          service.getPatientAddressDefault('t1', 'b1'),
        ).resolves.toEqual({ enabled: false, address: null });
      });

      it('switch ON but the branch has no address: enabled with a null address', async () => {
        branchServiceMock.findById.mockResolvedValue({
          id: 'b1',
          addressLine: '   ',
          country: null,
          state: '',
          city: null,
          pincode: null,
        });
        prismaMock.registrationSetting.findFirst.mockResolvedValue({
          Patients_UseBranchAddressForPatient: true,
        });
        await expect(
          service.getPatientAddressDefault('t1', 'b1'),
        ).resolves.toEqual({ enabled: true, address: null });
      });

      it('a blank address part comes back as null; the others are kept', async () => {
        branchServiceMock.findById.mockResolvedValue({
          ...branchWithAddress,
          addressLine: null,
          pincode: ' ',
        });
        prismaMock.registrationSetting.findFirst.mockResolvedValue({
          Patients_UseBranchAddressForPatient: true,
        });
        const res = await service.getPatientAddressDefault('t1', 'b1');
        expect(res.address).toEqual({
          addressLine1: null,
          country: 'India',
          state: 'Karnataka',
          city: 'Bengaluru',
          pincode: null,
        });
      });

      it('no active branch (business tier): disabled, nothing is looked up', async () => {
        await expect(
          service.getPatientAddressDefault('t1', null),
        ).resolves.toEqual({ enabled: false, address: null });
        expect(branchServiceMock.findById).not.toHaveBeenCalled();
        expect(prismaMock.registrationSetting.findFirst).not.toHaveBeenCalled();
      });

      it('a missing/other-tenant branch is not swallowed', async () => {
        branchServiceMock.findById.mockRejectedValue(new Error('no branch'));
        await expect(
          service.getPatientAddressDefault('t1', 'bX'),
        ).rejects.toThrow('no branch');
      });
    });
  });
});
