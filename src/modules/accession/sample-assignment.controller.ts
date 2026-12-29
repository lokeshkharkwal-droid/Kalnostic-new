import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import { Audit } from '../../common/decorators/audit.decorator';

import {
  CurrentProfile,
  type ActiveProfile,
} from '../auth/decorators/current-profile.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { RequireAnyPermission } from '../permissions/decorators/require-permission.decorator';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import {
  AssignNewSampleDto,
  SampleAssignmentQueryDto,
} from './dto/sample-assignment.dto';
import { SampleAssignmentService } from './sample-assignment.service';

/**
 * "No Sample Assigned": which tubes need a new sample, and assigning it. Used by the technician's Re-run and by the Accession
 * Repeat, so either permission is enough.
 */
@Controller('accession')
@UseGuards(PermissionGuard)
export class SampleAssignmentController {
  constructor(private readonly assignment: SampleAssignmentService) {}

  @Get('sample-assignment')
  @RequireAnyPermission(
    PERMISSION_KEYS.ACC_IH_ASSIGN_BARCODE,
    PERMISSION_KEYS.LAB_MARK_RE_RUN,
  )
  needed(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Query() query: SampleAssignmentQueryDto,
  ) {
    return this.assignment.needed(tenantId, profile.branchId, personId, query);
  }

  @Post('order-samples/:id/assign-new-sample')
  @RequireAnyPermission(
    PERMISSION_KEYS.ACC_IH_ASSIGN_BARCODE,
    PERMISSION_KEYS.LAB_MARK_RE_RUN,
  )
  @Audit({
    module: AuditModule.ACCESSION,
    action: AuditAction.UPDATE,
    description: 'Assigned a new sample after a Sample Name change',
  })
  assignNewSample(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: AssignNewSampleDto,
  ) {
    return this.assignment.assignNewSample(
      tenantId,
      profile.branchId,
      personId,
      id,
      dto.notes,
    );
  }
}
