import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';
import { BillingQueryDto } from './dto/billing-query.dto';
import {
  RegistrationReportParamDto,
  type RegistrationReportKind,
} from './dto/registration-report.dto';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ActiveBranchRequiredException } from '../branch-lab-test/exceptions/branch-lab-test.exceptions';

/**
 * The order statuses each report covers — exactly what the Finance › Reports
 * pages send, so a Registration report is the Finance report's Userwise view of
 * the caller's records and nothing else.
 */
const REPORT_STATUSES: Record<RegistrationReportKind, OrderStatus[]> = {
  billing: [OrderStatus.ORDER, OrderStatus.APPOINTMENT, OrderStatus.CANCELLED],
  collection: [
    OrderStatus.ORDER,
    OrderStatus.APPOINTMENT,
    OrderStatus.CANCELLED,
  ],
  outstanding: [
    OrderStatus.ORDER,
    OrderStatus.APPOINTMENT,
    OrderStatus.CANCELLED,
  ],
  refund: [OrderStatus.ORDER, OrderStatus.APPOINTMENT, OrderStatus.CANCELLED],
  cancel: [OrderStatus.CANCELLED],
};

/**
 * Registration › Reports (Billing / Collection / Outstanding / Refund / Cancel).
 *
 * Each report is the Finance report's **Userwise** view, restricted on the
 * server to the caller's OWN records at the caller's ACTIVE branch:
 * - person = the JWT `person_id`, matched on the report's actor (order creator
 *   for Billing / Outstanding, collector for Collection, refunder for Refund,
 *   canceller for Cancel — see `ReportActorScope`);
 * - branch = the JWT active profile's branch (tenant-level profiles get 400).
 * Any `branchId` / `userId` / `status(es)` the client sends is ignored. The
 * figures come from the same `OrderService` report methods Finance uses.
 * Gated by `registration:reports__view_reports_of_users` (no finance key).
 */
@Controller('registration-reports')
@UseGuards(PermissionGuard)
@RequirePermission(PERMISSION_KEYS.REG_REPORTS_VIEW_USERS)
export class RegistrationReportController {
  constructor(private readonly orderService: OrderService) {}

  /** The scope enforced for the caller: who (person + name) and where (branch). */
  @Get('scope')
  scope(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
  ) {
    return this.orderService.registrationReportScope(
      tenantId,
      personId,
      requireBranch(profile),
    );
  }

  /**
   * Metric-card totals of the caller's records (same figures as Finance). Takes
   * the Finance summary query; its `dimension` is accepted but ignored — the
   * report is always the Userwise view.
   */
  @Get(':report/summary')
  summary(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param() { report }: RegistrationReportParamDto,
    @Query() query: BillingQueryDto,
  ) {
    const branchId = requireBranch(profile);
    return this.orderService.billingSummary(
      tenantId,
      branchId,
      report,
      'userwise',
      scopeRegistrationQuery(report, branchId, query),
      { personId },
    );
  }

  /**
   * Paginated detailed records of the caller (Collection: their receipts).
   * `dimension` is accepted but ignored, as on the summary.
   */
  @Get(':report/records')
  records(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param() { report }: RegistrationReportParamDto,
    @Query() query: BillingQueryDto,
  ) {
    const branchId = requireBranch(profile);
    return this.orderService.billingRecords(
      tenantId,
      branchId,
      report,
      'userwise',
      scopeRegistrationQuery(report, branchId, query),
      { personId },
    );
  }

  /** The Userwise summary panel: one row — the caller — or none. */
  @Get(':report/summary/by-user')
  summaryByUser(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param() { report }: RegistrationReportParamDto,
    @Query() query: ListOrdersDto,
  ) {
    const branchId = requireBranch(profile);
    return this.orderService.billingSummaryByUser(
      tenantId,
      branchId,
      report,
      scopeRegistrationQuery(report, branchId, query),
      { personId },
    );
  }
}

/**
 * The caller's active branch — Registration reports are always branch-scoped.
 * @throws ActiveBranchRequiredException (400) for a tenant-level profile
 */
function requireBranch(profile: ActiveProfile): string {
  if (!profile.branchId) throw new ActiveBranchRequiredException();
  return profile.branchId;
}

/**
 * A copy of the client's filters with every scope field forced by the server:
 * the branch is the caller's active branch, no `userId` (the person scope is
 * applied by the report's actor rule instead), and the report's own statuses
 * (the same ones Finance sends); a Finance `dimension` is dropped. Search,
 * dates, referral / catalogue / payment-mode filters, flags and paging pass
 * through unchanged.
 * @param report the report being served
 * @param branchId the caller's active branch (JWT)
 * @param query the validated client query
 */
export function scopeRegistrationQuery(
  report: RegistrationReportKind,
  branchId: string,
  query: ListOrdersDto,
): ListOrdersDto {
  const scoped = Object.assign(new ListOrdersDto(), query, {
    branchId,
    userId: undefined,
    status: undefined,
    statuses: [...REPORT_STATUSES[report]],
    includeCheckedInAppointments: undefined,
  });
  // The Finance `dimension` is never used here: the report is always Userwise.
  delete (scoped as ListOrdersDto & { dimension?: unknown }).dimension;
  return scoped;
}
