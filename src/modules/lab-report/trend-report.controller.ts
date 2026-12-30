import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import {
  ReportBranchScope,
  ReportBranchScopeGuard,
} from './access/report-branch-scope.guard';
import { TrendReportService } from './trend-report.service';
import { ReportDepartmentGuard } from './access/report-department.guard';

/**
 * Trend Report on Test Entry: two read-only endpoints so each Reload button refreshes its own
 * part. Both need the `view_trend_report` permission and a report the caller may open
 * (`ReportBranchScopeGuard`, the same rule as every single-report route). Only Approved and
 * Published reports answer; the history is the same test copy, same patient, same branch.
 */
@Controller('lab-reports/:id/trend-report')
@UseGuards(ReportBranchScopeGuard, ReportDepartmentGuard, PermissionGuard)
@ReportBranchScope({ entity: 'report' })
export class TrendReportController {
  constructor(private readonly trendReportService: TrendReportService) {}

  /** The table rows: the opened report's test as configured now, with the patient and time zone. */
  @Get('template')
  @RequirePermission(PERMISSION_KEYS.LAB_VIEW_TREND)
  getTemplate(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trendReportService.getTemplate(id, tenantId, profile.branchId);
  }

  /** The history columns and, per parameter, the cells (flag, plot value) and the chart band. */
  @Get('results')
  @RequirePermission(PERMISSION_KEYS.LAB_VIEW_TREND)
  getResults(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trendReportService.getResults(id, tenantId, profile.branchId);
  }
}
