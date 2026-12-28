import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { extractClientIp } from '../../common/utils/client-ip.util';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import {
  CreateSampleMasterDto,
  ListSampleMasterDto,
  MergeSampleMasterDto,
  UpdateSampleMasterDto,
} from './dto/sample-master.dto';
import {
  SampleMasterActor,
  SampleMasterService,
} from './sample-master.service';

/**
 * Accession Settings › Sample Names / Sample Types (tenant-wide). The settings page needs the "Accession Settings" permissions;
 * `options` needs only a login, because everyone who can open Add / Edit Test must be able to fill its dropdowns. The service
 * writes the audit rows itself, in the same transaction as the change.
 */
@Controller('tenant/accession-settings/sample-master')
@UseGuards(PermissionGuard)
export class SampleMasterController {
  constructor(private readonly sampleMaster: SampleMasterService) {}

  /** The enabled Sample Names and Types, for dropdowns. */
  @Get('options')
  options(@CurrentTenant() tenantId: string) {
    return this.sampleMaster.options(tenantId);
  }

  /** One full list, with usage counts. */
  @Get()
  @RequirePermission(PERMISSION_KEYS.ACC_SETTINGS_VIEW)
  list(@CurrentTenant() tenantId: string, @Query() query: ListSampleMasterDto) {
    return this.sampleMaster.list(tenantId, query.kind);
  }

  /** What uses an entry, and whether it can be deleted. */
  @Get(':id/usage')
  @RequirePermission(PERMISSION_KEYS.ACC_SETTINGS_VIEW)
  usage(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.sampleMaster.usage(tenantId, id);
  }

  @Post()
  @RequirePermission(PERMISSION_KEYS.ACC_SETTINGS_UPDATE)
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Body() dto: CreateSampleMasterDto,
  ) {
    return this.sampleMaster.create(tenantId, dto, actorOf(user, req));
  }

  /** Merge this entry into another one (cleaning up a duplicate). */
  @Post(':id/merge')
  @RequirePermission(PERMISSION_KEYS.ACC_SETTINGS_UPDATE)
  merge(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: MergeSampleMasterDto,
  ) {
    return this.sampleMaster.merge(
      tenantId,
      id,
      dto.targetId,
      actorOf(user, req),
    );
  }

  /** Rename, enable or disable. */
  @Patch(':id')
  @RequirePermission(PERMISSION_KEYS.ACC_SETTINGS_UPDATE)
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: UpdateSampleMasterDto,
  ) {
    return this.sampleMaster.update(tenantId, id, dto, actorOf(user, req));
  }

  @Delete(':id')
  @RequirePermission(PERMISSION_KEYS.ACC_SETTINGS_UPDATE)
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Param('id') id: string,
  ) {
    return this.sampleMaster.remove(tenantId, id, actorOf(user, req));
  }
}

function actorOf(user: JwtPayload, req: Request): SampleMasterActor {
  return {
    personId: user.person_id,
    branchId: user.active_branch_id ?? null,
    roleKey: user.active_profile_key ?? null,
    roleLabel:
      user.profiles?.find((p) => p.profile_key === user.active_profile_key)
        ?.profile_label ?? null,
    ipAddress: extractClientIp(req) ?? null,
  };
}
