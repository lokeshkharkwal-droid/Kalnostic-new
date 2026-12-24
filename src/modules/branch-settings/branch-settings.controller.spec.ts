import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { BUSINESS_PERMISSIONS_KEY } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { BranchSettingsController } from './branch-settings.controller';
import { SaveRegistrationBranchSettingsDto } from './dto/save-registration-branch-settings.dto';

/**
 * Branch Settings belongs to the Branch Admin: every route, including the new
 * Registration Settings pair, needs the Branch Settings view/update keys, which
 * lab roles do not hold by default.
 */
describe('BranchSettingsController — Branch Settings permissions', () => {
  type Method = keyof BranchSettingsController;
  const required = (method: Method) =>
    Reflect.getMetadata(
      BUSINESS_PERMISSIONS_KEY,
      Object.getOwnPropertyDescriptor(
        BranchSettingsController.prototype,
        method,
      )!.value as object,
    ) as string[] | undefined;

  it('is guarded by the PermissionGuard at class level', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, BranchSettingsController) ?? [],
    ).toContain(PermissionGuard);
  });

  it('reads need view, saves need update', () => {
    for (const m of [
      'getReportPrinting',
      'getQrCodeScan',
      'getRegistration',
    ] as Method[]) {
      expect(required(m)).toEqual([PERMISSION_KEYS.BR_SETTINGS_VIEW]);
    }
    for (const m of [
      'saveReportPrinting',
      'saveQrCodeScan',
      'saveRegistration',
    ] as Method[]) {
      expect(required(m)).toEqual([PERMISSION_KEYS.BR_SETTINGS_UPDATE]);
    }
  });
});

describe('SaveRegistrationBranchSettingsDto — strict JSON booleans', () => {
  // Same options as the global pipe in main.ts.
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const run = (body: unknown) =>
    pipe.transform(body, {
      type: 'body',
      metatype: SaveRegistrationBranchSettingsDto,
    });

  it('accepts real booleans and an empty body', async () => {
    await expect(run({ useBranchAddressForPatient: false })).resolves.toEqual({
      useBranchAddressForPatient: false,
    });
    await expect(run({ useBranchAddressForPatient: true })).resolves.toEqual({
      useBranchAddressForPatient: true,
    });
    await expect(run({})).resolves.toEqual({});
  });

  it.each(['false', 'yes', 1, 0])(
    'refuses %p instead of coercing it',
    async (v) => {
      await expect(
        run({ useBranchAddressForPatient: v }),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('refuses a branchId in the body (the branch is the JWT active branch)', async () => {
    await expect(
      run({ useBranchAddressForPatient: true, branchId: 'b2' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
