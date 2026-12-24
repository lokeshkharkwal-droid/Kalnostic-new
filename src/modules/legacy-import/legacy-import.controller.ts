import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { LegacyImportJob } from '@prisma/client';
import { Public } from '../auth/decorators/public.decorator';
import { SiteAdminPermissionGuard } from '../siteadmin/guards/siteadmin-permission.guard';
import { RequireSiteAdminPermission } from '../siteadmin/decorators/require-siteadmin-permission.decorator';
import { CurrentSiteAdmin } from '../siteadmin/decorators/current-siteadmin.decorator';
import { SITE_ADMIN_PERM } from '../siteadmin/constants/siteadmin-permissions.constant';
import { LegacyImportService } from './legacy-import.service';
import { ImportLegacyDataDto } from './dto/import-legacy-data.dto';

/**
 * SiteAdmin "Import from Legacy Data" API (business detail page). Imports one
 * EzHealthTrack business's lab tests + departments into the Kalnostics business
 * `:id`. Runs as a background job the UI polls. `@Public()` opts out of the global
 * business JwtAuthGuard; auth here is the SiteAdmin token + the `migration:run`
 * permission (full_admin and above).
 */
@Controller('siteadmin/tenants')
@Public()
@UseGuards(SiteAdminPermissionGuard)
export class LegacyImportController {
  constructor(private readonly legacyImportService: LegacyImportService) {}

  /**
   * Start an import of EzHealthTrack tenant `body.legacyTenantId` into business
   * `:id`. Returns the created job (RUNNING) immediately; poll the GET endpoint.
   * @param id target Kalnostics tenant id (the business on the page).
   * @param dto `{ legacyTenantId }` — the source EzHealthTrack business id.
   */
  @Post(':id/legacy-import')
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MIGRATION_RUN)
  start(
    @Param('id') id: string,
    @Body() dto: ImportLegacyDataDto,
    @CurrentSiteAdmin('siteadmin_id') siteAdminId: string,
  ): Promise<LegacyImportJob> {
    return this.legacyImportService.start(id, dto.legacyTenantId, siteAdminId);
  }

  /**
   * Poll an import job's status + progress + result/error.
   * @param jobId the job id returned by the start call.
   */
  @Get(':id/legacy-import/:jobId')
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MIGRATION_RUN)
  get(@Param('jobId') jobId: string): Promise<LegacyImportJob> {
    return this.legacyImportService.get(jobId);
  }
}
