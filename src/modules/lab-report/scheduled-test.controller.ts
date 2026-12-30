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
import { ScheduledTestService } from './scheduled-test.service';
import { ScheduleTestDto } from './dto/schedule-test.dto';
import { UpdateScheduledTestStatusDto } from './dto/update-worklist-status.dto';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Audit } from '../../common/decorators/audit.decorator';
import { ReportDepartmentGuard } from './access/report-department.guard';
import { UserDepartmentScopeService } from '../department/user-department-scope.service';

/**
 * Schedule Test worklist endpoints (LABORATORY.docx §8.5). Creating a schedule
 * lives on `LabReportController` (`POST /lab-reports/:id/schedule`); per CR-03
 * there is no standalone create-from-worklist route here — only reschedule and
 * status update on an existing row.
 */
@Controller('scheduled-tests')
@UseGuards(ReportBranchScopeGuard, ReportDepartmentGuard, PermissionGuard)
@ReportBranchScope({ entity: 'scheduledTest' })
export class ScheduledTestController {
  constructor(
    private readonly scheduledTestService: ScheduledTestService,
    private readonly branchAccess: TechnicianBranchAccessService,
    private readonly departments: UserDepartmentScopeService,
  ) {}

  @Get()
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_SCHEDULED_LIST)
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
      PERMISSION_KEYS.LAB_ACCESS_SCHEDULED_LIST,
    );
    scope.departmentIds = await this.departments.resolveDepartmentIds(
      tenantId,
      personId,
    );
    return this.scheduledTestService.findAll(tenantId, scope, {
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
    });
  }

  @Patch(':id')
  @RequirePermission(PERMISSION_KEYS.LAB_UPDATE_SCHEDULED)
  @Audit({
    module: AuditModule.SCHEDULED_TEST,
    action: AuditAction.UPDATE,
    description: 'Rescheduled a test',
  })
  reschedule(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ScheduleTestDto,
  ) {
    return this.scheduledTestService.reschedule(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Patch(':id/status')
  @RequirePermission(PERMISSION_KEYS.LAB_UPDATE_SCHEDULED)
  @Audit({
    module: AuditModule.SCHEDULED_TEST,
    action: AuditAction.UPDATE,
    description: 'Updated a scheduled test status',
  })
  updateStatus(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdateScheduledTestStatusDto,
  ) {
    return this.scheduledTestService.updateStatus(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }
}
