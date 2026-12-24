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
import { AuditAction, AuditModule } from '@prisma/client';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Audit } from '../../common/decorators/audit.decorator';
import { ConsentFormTemplateService } from './consent-form-template.service';
import { CreateConsentFormTemplateDto } from './dto/create-consent-form-template.dto';
import { UpdateConsentFormTemplateDto } from './dto/update-consent-form-template.dto';
import { ListConsentFormTemplateDto } from './dto/list-consent-form-template.dto';

/**
 * Business Admin › Templates › Consent Forms endpoints (business-authenticated;
 * tenant comes from the JWT). Tenant-wide, not branch-scoped. `GET` routes are
 * open to any authenticated business user — the patient Consent tab's "Add Form"
 * picker lists the active templates; writes need the matching
 * `business_admin:templates__*_consent_form` permission key.
 */
@Controller('consent-form-templates')
@UseGuards(PermissionGuard)
export class ConsentFormTemplateController {
  constructor(private readonly service: ConsentFormTemplateService) {}

  /** Create a consent form template. */
  @Post()
  @RequirePermission(PERMISSION_KEYS.BA_TPL_ADD_CONSENT)
  @Audit({
    module: AuditModule.TEMPLATE,
    action: AuditAction.CREATE,
    description: 'Created a consent form template',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Body() dto: CreateConsentFormTemplateDto,
  ) {
    return this.service.create(tenantId, dto, personId);
  }

  /** List the tenant's consent form templates (paginated; optional filters). */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @Query() query: ListConsentFormTemplateDto,
  ) {
    return this.service.findAll(tenantId, query);
  }

  /** Fetch one consent form template. */
  @Get(':id')
  findOne(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.service.findById(id, tenantId);
  }

  /** Update a consent form template. */
  @Patch(':id')
  @RequirePermission(PERMISSION_KEYS.BA_TPL_EDIT_CONSENT)
  @Audit({
    module: AuditModule.TEMPLATE,
    action: AuditAction.UPDATE,
    description: 'Updated a consent form template',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdateConsentFormTemplateDto,
  ) {
    return this.service.update(id, tenantId, dto, personId);
  }

  /** Soft-delete a consent form template. */
  @Delete(':id')
  @RequirePermission(PERMISSION_KEYS.BA_TPL_DELETE_CONSENT)
  @Audit({
    module: AuditModule.TEMPLATE,
    action: AuditAction.DELETE,
    description: 'Deleted a consent form template',
  })
  remove(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.service.remove(id, tenantId);
  }
}
