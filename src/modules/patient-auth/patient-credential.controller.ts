import {
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import { PatientCredentialService } from './patient-credential.service';
import { Audit } from '../../common/decorators/audit.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { PermissionGuard } from '../permissions/guards/permission.guard';

/**
 * Staff-facing management of patient-portal login credentials. Business-
 * authenticated (the global `JwtAuthGuard` applies — this is a staff action);
 * tenant + actor come from the JWT, never the body. Enables a patient to log in
 * by issuing the fixed temp password (bcrypt-hashed, forced reset on first use).
 *
 * Both routes need the same permission as editing a patient's details (decided 2026-11-30):
 * before, any signed-in staff member could reset any patient's password, and a patient's login is
 * shared by all her labs. The permission label only takes effect because the controller also applies
 * PermissionGuard, as the patient controller does.
 */
@Controller('patients')
@UseGuards(PermissionGuard)
export class PatientCredentialController {
  constructor(
    private readonly patientCredentialService: PatientCredentialService,
  ) {}

  /**
   * Enable patient-portal login for a patient: link the platform identity, create
   * credentials with the temp password, and enrol the patient's business. If the
   * person already has credentials (e.g. a staff+patient hybrid) they are kept.
   */
  @Post(':id/login-credentials')
  @RequirePermission(PERMISSION_KEYS.REG_UPDATE_PATIENT_DETAILS)
  @HttpCode(HttpStatus.CREATED)
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.UPDATE,
    description: 'Enabled patient-portal login',
  })
  issue(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
  ) {
    return this.patientCredentialService.ensureLoginCredentials(
      tenantId,
      id,
      actorId,
      { reset: false },
    );
  }

  /**
   * Reset a patient's portal password back to the temp password (forces a change
   * on next login). Overwrites an existing password — use for a staff-driven
   * reset.
   */
  @Post(':id/login-credentials/reset')
  @RequirePermission(PERMISSION_KEYS.REG_UPDATE_PATIENT_DETAILS)
  @HttpCode(HttpStatus.OK)
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.UPDATE,
    description: 'Reset patient-portal password',
  })
  reset(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
  ) {
    return this.patientCredentialService.ensureLoginCredentials(
      tenantId,
      id,
      actorId,
      { reset: true },
    );
  }
}
