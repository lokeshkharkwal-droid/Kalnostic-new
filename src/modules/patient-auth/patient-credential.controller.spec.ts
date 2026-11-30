import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PatientCredentialController } from './patient-credential.controller';
import { BUSINESS_PERMISSIONS_KEY } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { PermissionGuard } from '../permissions/guards/permission.guard';

/**
 * A patient's portal login is shared by all her labs, so enabling it or resetting its password
 * must not be open to every signed-in staff member (decided 2026-11-30). It needs the same
 * permission as editing a patient's details.
 */
describe('PatientCredentialController permissions', () => {
  const required = (method: keyof PatientCredentialController): unknown =>
    Reflect.getMetadata(
      BUSINESS_PERMISSIONS_KEY,
      PatientCredentialController.prototype[method],
    );

  // The label alone does nothing: a controller without the guard never checks it (found by testing
  // against a real server, where a technician could still reset a password).
  it('the controller APPLIES the permission guard, so the labels are really enforced', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, PatientCredentialController),
    ).toContain(PermissionGuard);
  });

  it('enabling a patient login needs the permission to update patient details', () => {
    expect(required('issue')).toEqual([
      PERMISSION_KEYS.REG_UPDATE_PATIENT_DETAILS,
    ]);
  });

  it("resetting a patient's password needs the permission to update patient details", () => {
    expect(required('reset')).toEqual([
      PERMISSION_KEYS.REG_UPDATE_PATIENT_DETAILS,
    ]);
  });
});
