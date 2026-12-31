import { Controller, Get, Query } from '@nestjs/common';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { PatientWalletReportsService } from './patient-wallet-reports.service';
import { WalletReportQueryDto } from './dto/wallet-report-query.dto';

/**
 * Patient-wallet reports (`/patient-wallets/reports/*`). The four reports the
 * Patient Wallet spec requires — statement, branch summary, cross-branch usage
 * (oldest-recharge-first), outstanding balances — tenant-scoped via the JWT.
 * Static routes; listed before the main controller's `:id` routes in the module.
 */
@Controller('patient-wallets/reports')
export class PatientWalletReportsController {
  constructor(private readonly reports: PatientWalletReportsService) {}

  /** Every wallet entry with branch + running balance (filter by patient/branch/date). */
  @Get('statement')
  statement(
    @CurrentTenant() tenantId: string,
    @Query() q: WalletReportQueryDto,
  ) {
    return this.reports.statement(tenantId, q);
  }

  /** Recharges received / withdrawals paid / wallet payments accepted, by branch. */
  @Get('branch-summary')
  branchSummary(
    @CurrentTenant() tenantId: string,
    @Query() q: WalletReportQueryDto,
  ) {
    return this.reports.branchSummary(tenantId, q);
  }

  /** Money recharged at one branch and spent at another (oldest recharge first). */
  @Get('cross-branch-usage')
  crossBranch(
    @CurrentTenant() tenantId: string,
    @Query() q: WalletReportQueryDto,
  ) {
    return this.reports.crossBranchUsage(tenantId, q);
  }

  /** Total unused patient money held by the business (per active wallet). */
  @Get('outstanding')
  outstanding(
    @CurrentTenant() tenantId: string,
    @Query() q: WalletReportQueryDto,
  ) {
    return this.reports.outstanding(tenantId, q);
  }
}
