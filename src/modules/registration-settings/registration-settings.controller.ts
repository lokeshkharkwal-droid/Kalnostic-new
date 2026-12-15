import {
  Body,
  Controller,
  Get,
  ParseEnumPipe,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuditAction, AuditModule, ExternalIdPurpose } from '@prisma/client';
import { Audit } from '../../common/decorators/audit.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { RegistrationSettingsService } from './registration-settings.service';
import { SaveRegistrationSettingsDto } from './dto/save-registration-settings.dto';
import { ExternalIdService } from './external-id.service';
import { EmergencyPricingService } from './emergency-pricing.service';

/**
 * Registration settings endpoints (LIMS Settings doc "Registration Module").
 * Business-authenticated; tenant from the JWT, branch from the active
 * profile. `GET` returns the effective settings (created with defaults on
 * first access); `PUT` upserts the active branch's settings as a partial
 * patch.
 */
@Controller('registration-settings')
export class RegistrationSettingsController {
  constructor(
    private readonly registrationSettingsService: RegistrationSettingsService,
    private readonly externalIdService: ExternalIdService,
    private readonly emergencyPricingService: EmergencyPricingService,
  ) {}

  /** Select/list enum values for the frontend controls. */
  @Get('enums')
  getEnums() {
    return this.registrationSettingsService.getEnums();
  }

  /**
   * Peek the next external Order/Quote id the active branch would generate
   * from its configured format — used by the create form to show a disabled
   * preview. Returns `{ format, value: null }` when the format is NONE
   * (operator enters the id manually). Does not bump the counter.
   */
  @Get('external-id/preview')
  previewExternalId(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query('purpose', new ParseEnumPipe(ExternalIdPurpose))
    purpose: ExternalIdPurpose,
  ) {
    return this.externalIdService.previewNext(
      tenantId,
      profile.branchId ?? '',
      purpose,
    );
  }

  /**
   * Whether the active branch's orders are emergency-priced right now
   * (Registration Settings → Emergency Pricing): `Override` toggle on, or the
   * non-operating-hours toggle on while the branch is outside its operating
   * hours. Used by Create Order to show (and price) lab tests at their Emergency
   * Price. Login-only like the external-id preview — order creators need it
   * without holding the settings-view permission; it exposes only booleans.
   * A business-tier caller (no active branch) always gets `active: false`.
   */
  @Get('emergency-pricing')
  getEmergencyPricingStatus(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
  ) {
    return this.emergencyPricingService.resolve(tenantId, profile.branchId);
  }

  /**
   * The active branch's Registration settings **as they apply** — read by the
   * operational screens (Create Order / Create Patient, Billings, Order
   * Console, Quotations) to honour the saved toggles in their UI.
   *
   * Login-only on purpose, like `emergency-pricing` / `external-id/preview`:
   * the `view/update registration settings` permissions control who may open
   * and change the Registration Settings PAGE — never whether the saved
   * settings take effect. Gating this read made every screen fall back to the
   * defaults for a user without the view permission (e.g. Mobile required again
   * on B2B orders) although nothing had changed in the database.
   *
   * Returns the same row the backend enforces with (`getForBranch`), so the
   * frontend gates and the server-side validation always agree (a branch with
   * no row yet gets its default row, exactly as order creation would). Tenant +
   * branch come only from the JWT.
   */
  @Get('effective')
  getEffectiveSettings(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
  ) {
    return this.registrationSettingsService.getForBranch(
      tenantId,
      profile.branchId ?? '',
    );
  }

  /**
   * What a NEW patient's address starts with on the active branch: `{ enabled,
   * address }`, where `address` is the branch's own address (patient field names)
   * when the branch's "Use Branch Address for Patient" switch (Branch Settings ›
   * Registration Settings) is on, else null. Read by Create Patient and by the
   * new-patient form in Create Order; it is only a form default and never touches
   * an existing patient.
   *
   * Login-only like `effective`: whoever registers patients needs it without
   * holding any settings permission. The branch comes only from the JWT, so after a
   * branch switch it is the new branch's address. A business-tier caller (no
   * active branch) gets `enabled: false`.
   */
  @Get('patient-address-default')
  getPatientAddressDefault(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
  ) {
    return this.registrationSettingsService.getPatientAddressDefault(
      tenantId,
      profile.branchId,
    );
  }

  /**
   * The tenant-level ("business") Registration settings — the `branchId = null`
   * row a Business Admin edits. Branches that have not customised their own row
   * fall back to this. Gated by `registration:settings` (Business Admin bypasses).
   */
  @Get('business')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.REGISTRATION_SETTINGS_VIEW)
  getBusinessSettings(@CurrentTenant() tenantId: string) {
    return this.registrationSettingsService.getTenantLevel(tenantId);
  }

  /** Save (partial patch) the tenant-level ("business") Registration settings. */
  @Put('business')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.REGISTRATION_SETTINGS_UPDATE)
  @Audit({
    module: AuditModule.REGISTRATION_SETTINGS,
    action: AuditAction.UPDATE,
    description: 'Updated business registration settings',
  })
  saveBusinessSettings(
    @CurrentTenant() tenantId: string,
    @Body() dto: SaveRegistrationSettingsDto,
  ) {
    return this.registrationSettingsService.saveTenantLevel(tenantId, dto);
  }

  /** Effective Registration settings for the active branch. */
  @Get()
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.REGISTRATION_SETTINGS_VIEW)
  getSettings(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
  ) {
    return this.registrationSettingsService.getForBranch(
      tenantId,
      profile.branchId ?? '',
    );
  }

  /** Save (partial patch, upsert) the active branch's Registration settings. */
  @Put()
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.REGISTRATION_SETTINGS_UPDATE)
  @Audit({
    module: AuditModule.REGISTRATION_SETTINGS,
    action: AuditAction.UPDATE,
    description: 'Updated registration settings',
  })
  saveSettings(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Body() dto: SaveRegistrationSettingsDto,
  ) {
    return this.registrationSettingsService.saveForBranch(
      tenantId,
      profile.branchId ?? '',
      dto,
    );
  }
}
