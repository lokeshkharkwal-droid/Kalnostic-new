import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../../prisma/prisma.service';
import { tenantContext } from '../../../prisma/tenant-context';
import type { JwtPayload } from '../../auth/types/jwt-payload.type';
import { UserDepartmentScopeService } from '../../department/user-department-scope.service';
import { LabReportNotFoundException } from '../exceptions/lab-report.exceptions';
import {
  REPORT_BRANCH_SCOPE_KEY,
  ReportBranchScopeMeta,
} from './report-branch-scope.guard';
import { reportDepartmentWhere } from './report-department.util';

/**
 * Refuses an ACTION on a report outside the caller's departments, with the same "not found" the worklist and
 * the report read already give. Reads and print are left as they are. Uses the {@link ReportBranchScopeMeta}
 * of the controller, so worklist entries (alerts, flags, schedules) follow their report.
 */
@Injectable()
export class ReportDepartmentGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly departments: UserDepartmentScopeService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const meta = this.reflector.getAllAndOverride<
      ReportBranchScopeMeta | undefined
    >(REPORT_BRANCH_SCOPE_KEY, targets);
    const request = context.switchToHttp().getRequest<{
      user?: JwtPayload;
      params?: Record<string, string>;
    }>();
    const user = request.user;
    const id = request.params?.[meta?.param ?? 'id'];
    if (!meta || !user || !id) return true;

    const run = async () => {
      const scopeIds = await this.departments.resolveDepartmentIds(
        user.tenant_id,
        user.person_id,
      );
      if (scopeIds.length === 0) return true;
      const reportId = await this.reportIdOf(user.tenant_id, meta, id);
      if (!reportId) return true; // unknown id: the handler answers
      const base = { id: reportId, tenantId: user.tenant_id, deletedAt: null };
      const allowed = await this.prisma.labReport.findFirst({
        where: { ...base, AND: [reportDepartmentWhere(scopeIds)] },
        select: { id: true },
      });
      if (allowed) return true;
      const exists = await this.prisma.labReport.findFirst({
        where: base,
        select: { id: true },
      });
      if (exists) throw new LabReportNotFoundException(reportId);
      return true;
    };
    // Guards run before the tenant interceptor: open the RLS context if absent.
    return tenantContext.getStore()?.tenantId
      ? run()
      : this.prisma.runWithTenant(user.tenant_id, run);
  }

  /** The report a route id stands for: the report itself, or the report of a worklist entry. */
  private async reportIdOf(
    tenantId: string,
    meta: ReportBranchScopeMeta,
    id: string,
  ): Promise<string | null> {
    if (meta.entity === 'report') return id;
    const args = {
      where: { id, tenantId, deletedAt: null },
      select: { labReportId: true },
    };
    const row =
      meta.entity === 'criticalAlert'
        ? await this.prisma.criticalAlert.findFirst(args)
        : meta.entity === 'reRunRequest'
          ? await this.prisma.reRunRequest.findFirst(args)
          : meta.entity === 'outOfRangeFlag'
            ? await this.prisma.outOfRangeFlag.findFirst(args)
            : meta.entity === 'deltaCheck'
              ? await this.prisma.deltaCheck.findFirst(args)
              : await this.prisma.scheduledTest.findFirst(args);
    return row?.labReportId ?? null;
  }
}
