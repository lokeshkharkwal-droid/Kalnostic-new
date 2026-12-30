import { TechnicianBranchAccessService } from './access/technician-branch-access.service';
import {
  ReportBranchScope,
  ReportBranchScopeGuard,
} from './access/report-branch-scope.guard';
import { WorklistBranchQueryDto } from './dto/worklist-branch-query.dto';
import {
  UseGuards,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { AuditAction, AuditModule } from '@prisma/client';
import { ReRunService } from './re-run.service';
import { UpdateReRunStatusDto } from './dto/update-worklist-status.dto';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Audit } from '../../common/decorators/audit.decorator';
import { ReportDepartmentGuard } from './access/report-department.guard';
import { UserDepartmentScopeService } from '../department/user-department-scope.service';

/**
 * Re-Run worklist endpoints (LABORATORY.docx §8.1). Raising a re-run lives on
 * `LabReportController` (`POST /lab-reports/:id/re-run`) since it acts on the
 * report itself; this controller covers the worklist's own list/status-update.
 */
@Controller('re-run-requests')
@UseGuards(ReportBranchScopeGuard, ReportDepartmentGuard, PermissionGuard)
@ReportBranchScope({ entity: 'reRunRequest' })
export class ReRunController {
  constructor(
    private readonly reRunService: ReRunService,
    private readonly branchAccess: TechnicianBranchAccessService,
    private readonly departments: UserDepartmentScopeService,
  ) {}

  @Get()
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_RE_RUN_LIST)
  async findAll(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Query() query: WorklistBranchQueryDto,
  ) {
    const scope = await this.branchAccess.resolveScope(
      tenantId,
      personId,
      profile,
      query.branchId,
      PERMISSION_KEYS.LAB_ACCESS_RE_RUN_LIST,
    );
    scope.departmentIds = await this.departments.resolveDepartmentIds(
      tenantId,
      personId,
    );
    return this.reRunService.findAll(tenantId, scope, {
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
    });
  }

  @Patch(':id/status')
  @RequirePermission(PERMISSION_KEYS.LAB_UPDATE_RE_RUN)
  @Audit({
    module: AuditModule.RE_RUN_REQUEST,
    action: AuditAction.UPDATE,
    description: 'Updated a re-run request status',
  })
  updateStatus(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdateReRunStatusDto,
  ) {
    return this.reRunService.updateStatus(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }
}
