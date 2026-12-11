import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { LabTestService } from './lab-test.service';
import { CreateLabTestDto } from './dto/create-lab-test.dto';
import { UpdateLabTestDto } from './dto/update-lab-test.dto';
import { BrowseLabTestTemplatesDto } from './dto/list-lab-tests.dto';
import { LabTestOptionsQueryDto } from './dto/lab-test-options-query.dto';
import { SiteAdminPermissionGuard } from '../siteadmin/guards/siteadmin-permission.guard';
import { RequireSiteAdminPermission } from '../siteadmin/decorators/require-siteadmin-permission.decorator';
import { CurrentSiteAdmin } from '../siteadmin/decorators/current-siteadmin.decorator';
import { SITE_ADMIN_PERM } from '../siteadmin/constants/siteadmin-permissions.constant';
import { Public } from '../auth/decorators/public.decorator';
import { AuditAction, AuditModule } from '@prisma/client';
import { Audit } from '../../common/decorators/audit.decorator';

/**
 * SiteAdmin global lab-test **template** management
 * (`/siteadmin/lab-tests`). Templates carry `source = SITE_ADMIN` and no
 * tenant/branch/master data — businesses adopt them by cloning (see
 * `LabTestOptionsController`). A template's department / category /
 * sub-category reference the SITE_ADMIN catalogue templates; on adoption they are
 * re-pointed at the business's own rows.
 *
 * `@Public()` opts out of the global *business* JwtAuthGuard; auth here is the
 * SiteAdmin token validated by `SiteAdminPermissionGuard`. Template content is
 * master-data content, so reads require `master-data:read` and writes
 * `master-data:write` (content_admin and above).
 */
@Controller('siteadmin/lab-tests')
@Public()
@UseGuards(SiteAdminPermissionGuard)
export class SiteAdminLabTestController {
  constructor(private readonly labTestService: LabTestService) {}

  /**
   * Create a global template lab test (with nested samples + result parameters).
   */
  @Post()
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Created a template lab test',
  })
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MASTER_DATA_WRITE)
  create(
    @CurrentSiteAdmin('siteadmin_id') actorId: string,
    @Body() dto: CreateLabTestDto,
  ) {
    return this.labTestService.createTemplate(actorId, dto);
  }

  /**
   * List global template lab tests (paginated; search + status filters).
   */
  @Get()
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MASTER_DATA_READ)
  findAll(@Query() query: BrowseLabTestTemplatesDto) {
    return this.labTestService.findAllTemplates(query);
  }

  /**
   * Lightweight `{ id, name }` options for SITE_ADMIN template lab tests — feeds
   * the Test Groups multi-select. Declared before `:id` so `options` isn't matched
   * as an id. Returns the full array when `page` is omitted, or a paginated
   * envelope when `page` is supplied. `branchId` on the query is ignored (templates
   * have no branch).
   */
  @Get('options')
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MASTER_DATA_READ)
  findOptions(@Query() query: LabTestOptionsQueryDto) {
    return this.labTestService.findTemplateOptions({
      search: query.search,
      page: query.page,
      limit: query.limit,
    });
  }

  /**
   * Fetch one global template lab test with all its children.
   */
  @Get(':id')
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MASTER_DATA_READ)
  findOne(@Param('id') id: string) {
    return this.labTestService.findTemplateById(id);
  }

  /**
   * Update a global template lab test (children replaced when provided).
   */
  @Patch(':id')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Updated a template lab test',
  })
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MASTER_DATA_WRITE)
  update(@Param('id') id: string, @Body() dto: UpdateLabTestDto) {
    return this.labTestService.updateTemplate(id, dto);
  }

  /**
   * Soft-delete a global template lab test (cascade soft-delete of its children).
   */
  @Delete(':id')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.DELETE,
    description: 'Deleted a template lab test',
  })
  @RequireSiteAdminPermission(SITE_ADMIN_PERM.MASTER_DATA_WRITE)
  remove(@Param('id') id: string) {
    return this.labTestService.removeTemplate(id);
  }
}
