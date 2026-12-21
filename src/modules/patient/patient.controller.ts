import { AuditActorCtx } from '../../common/decorators/request-audit-actor.decorator';
import type { RequestAuditActor } from '../../common/utils/audit-actor.util';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { PatientService } from './patient.service';
import { CreatePatientDto } from './dto/create-patient.dto';
import { UpdatePatientDto } from './dto/update-patient.dto';
import { UpdatePatientQueryDto } from './dto/update-patient-query.dto';
import { UpdatePatientNotificationPreferencesDto } from './dto/update-patient-notification-preferences.dto';
import { ListPatientQueryDto } from './dto/list-patient-query.dto';
import { CrossTenantLookupQueryDto } from './dto/cross-tenant-lookup-query.dto';
import { ImportCrossTenantPatientDto } from './dto/import-cross-tenant-patient.dto';
import { Audit } from '../../common/decorators/audit.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';

/**
 * Patient endpoints (business-authenticated; tenant comes from the JWT and the
 * registration branch from the active profile). The global `JwtAuthGuard`
 * protects all routes.
 */
@Controller('patients')
@UseGuards(PermissionGuard)
export class PatientController {
  constructor(private readonly patientService: PatientService) {}

  /**
   * Register a patient in the caller's tenant, optionally with initial
   * medical-history records. The registration branch is taken from the active
   * profile (JWT), never the body.
   */
  @Post()
  @RequirePermission(PERMISSION_KEYS.REG_CREATE_PATIENT)
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.CREATE,
    description: 'Registered a patient',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: CreatePatientDto,
  ) {
    return this.patientService.create(tenantId, dto, {
      branchId: profile.branchId,
      actorId: personId,
    });
  }

  /**
   * List patients in the caller's tenant (paginated). Supports optional
   * `search` (name/mobile), `patientCategory`, `status`, `isActive`, `gender`,
   * `bloodGroup`, a registration-date range, and `branchId` filters.
   */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @Query() query: ListPatientQueryDto,
  ) {
    return this.patientService.findAllForTenant(
      tenantId,
      query.page ?? 1,
      query.limit ?? 20,
      {
        search: query.search,
        patientCategory: query.patientCategory,
        status: query.status,
        isActive: query.isActive,
        gender: query.gender,
        bloodGroup: query.bloodGroup,
        dateFrom: query.dateFrom,
        dateTo: query.dateTo,
        branchId: query.branchId,
        includeFamily: query.includeFamily,
      },
    );
  }

  /**
   * Aggregate patient counts for the dashboard summary cards, scoped to the
   * caller's tenant (patients are tenant-scoped, matching the tenant-wide
   * patient list). Declared before `:id` so `stats` is not captured as a
   * patient id.
   */
  @Get('stats')
  getStats(@CurrentTenant() tenantId: string) {
    return this.patientService.getStats(tenantId);
  }

  /**
   * Look up a mobile number across ALL tenants via the shared `Person` identity.
   * Used by order creation when no existing patient is selected, to detect a
   * patient already registered at another business before a duplicate is created.
   * Declared before `:id` so the static path isn't captured as a patient id.
   */
  @Get('cross-tenant-lookup')
  crossTenantLookup(
    @CurrentTenant() tenantId: string,
    @Query() query: CrossTenantLookupQueryDto,
  ) {
    return this.patientService.crossTenantLookup(tenantId, query.phone);
  }

  /**
   * Reuse a patient that exists in another tenant: create the caller tenant's own
   * patient projection linked to the shared identity (idempotent — never
   * duplicated). Called after the operator confirms the cross-tenant match.
   */
  @Post('import-from-person')
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.CREATE,
    description: 'Reused a cross-tenant patient identity',
  })
  importFromPerson(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: ImportCrossTenantPatientDto,
  ) {
    return this.patientService.importFromPerson(tenantId, dto.personId, {
      branchId: profile.branchId,
      actorId: personId,
    });
  }

  /**
   * Register a patient as the precursor to a quotation (Create Quotation flow).
   * Identical to `POST /patients`, except on a branch configured for manual
   * (NONE) UMIDs a system-generated fallback UMID is used instead of requiring
   * one from the caller — a quotation's patient doesn't need a permanent UMID
   * yet. Requires the same permission as normal patient registration.
   */
  @Post('for-quotation')
  @RequirePermission(PERMISSION_KEYS.REG_CREATE_PATIENT)
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.CREATE,
    description: 'Registered a patient (quotation)',
  })
  createForQuotation(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: CreatePatientDto,
  ) {
    return this.patientService.create(
      tenantId,
      dto,
      { branchId: profile.branchId, actorId: personId },
      { allowAutoUmId: true },
    );
  }

  /**
   * Fetch one patient (with active medical-history records) plus `portalLogin`: how she signs in to
   * the portal (her login mobile, email or generated `PTL-` username), or `null`. Never the password.
   */
  @Get(':id')
  findOne(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.patientService.findDetail(id, tenantId);
  }

  /**
   * List the patient's lab attachments (technician uploads + analyzer/LIS
   * histogram images), aggregated read-only across the patient's orders for the
   * Documents section's Lab panel.
   */
  @Get(':id/lab-documents')
  findLabDocuments(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.patientService.findPatientLabDocuments(tenantId, id);
  }

  /**
   * Update a patient's details. Editable from any branch in the tenant; only the
   * per-branch PT Category is restricted to the patient's registration branch
   * (a cross-branch caller's `ptCategoryId` is ignored, not rejected).
   */
  @Patch(':id')
  @RequirePermission(PERMISSION_KEYS.REG_UPDATE_PATIENT_DETAILS)
  // Audited by the service: "Updated a patient" with the changed fields (old → new),
  // or — when saved from an order's Update Order (`?orderId=`) — a row on that
  // order's Audit Trail. Replaces the generic @Audit row.
  update(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @AuditActorCtx() auditActor: RequestAuditActor,
    @Param('id') id: string,
    @Query() query: UpdatePatientQueryDto,
    @Body() dto: UpdatePatientDto,
  ) {
    return this.patientService.update(
      id,
      tenantId,
      dto,
      { branchId: profile.branchId, actorId: personId },
      { actor: auditActor, orderId: query.orderId ?? null },
    );
  }

  /**
   * Read a patient's notification opt-out preferences (channels they've opted out
   * of globally + per feature). Used by the Patient Detail preferences UI and by
   * patient self-service.
   */
  @Get(':id/notification-preferences')
  getNotificationPreferences(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
  ) {
    return this.patientService.getNotificationPreferences(id, tenantId);
  }

  /** Replace a patient's notification opt-out preferences. */
  @Put(':id/notification-preferences')
  @RequirePermission(PERMISSION_KEYS.REG_UPDATE_PATIENT_DETAILS)
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.UPDATE,
    description: 'Updated patient notification preferences',
  })
  updateNotificationPreferences(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdatePatientNotificationPreferencesDto,
  ) {
    return this.patientService.updateNotificationPreferences(
      id,
      tenantId,
      dto,
      personId,
    );
  }

  /**
   * Soft-delete a patient (and its medical-history records). Only from the
   * patient's registration branch (or a tenant-level profile).
   */
  @Delete(':id')
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.DELETE,
    description: 'Deleted a patient',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.patientService.remove(id, tenantId, profile.branchId);
  }
}
