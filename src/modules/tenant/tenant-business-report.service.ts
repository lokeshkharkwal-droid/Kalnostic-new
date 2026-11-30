import { Injectable } from '@nestjs/common';
import { BranchStatus, OrderStatus, StaffStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { SubscriptionReportSnapshotService } from '../subscription/subscription-report-snapshot.service';
import type { StoredFeature } from '../subscription/subscription-report-snapshot.service';
import { BUSINESS_FEATURE } from '../subscription/business-feature.constants';
import type {
  BusinessReport,
  BusinessReportBranch,
  BusinessReportMonth,
  BusinessReportPersonnel,
  MonthlyBranchByType,
  MonthlyUserByRole,
} from './entities/business-report.entity';

/** A trailing-month window. */
interface MonthWindow {
  period: string; // YYYY-MM
  label: string; // "Oct 2026"
}

/** The live Prisma rows needed to compute personnel per role. */
interface ProfileRow {
  personId: string;
  isActive: boolean;
  branchStatus: StaffStatus;
  authRole: { key: string; name: string } | null;
}

/**
 * Composes the SiteAdmin per-business **usage report** (a clone of the legacy
 * EzHealthTrack `reporting/admin/business` dashboard):
 *  - the 4 summary cards + Branches + Personnel tables are computed **live** from
 *    Kalnostics tables (exactly as EzHealthTrack computed them live);
 *  - the month-wise tables are read from the **local monthly snapshot store**
 *    (`business_subscription_report` via {@link SubscriptionReportSnapshotService})
 *    — the EzHealthTrack-equivalent single source for every month-wise column,
 *    populated by the snapshot cron + backfill.
 *
 * Live reads run under `runWithTenant` so RLS is satisfied without a JWT.
 */
@Injectable()
export class TenantBusinessReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: SubscriptionReportSnapshotService,
  ) {}

  /**
   * Build the full business usage report for a tenant over the last `months`.
   * @param tenantId the tenant uuid (SiteAdmin passes it)
   * @param months trailing months for the month-wise tables (default 12)
   * @throws NotFoundException when the tenant does not exist
   */
  async getBusinessReport(
    tenantId: string,
    months = 12,
  ): Promise<BusinessReport> {
    const tenant = await this.resolveTenant(tenantId);
    const windows = this.monthWindows(months);

    // ── Live snapshot: summary cards + branches + personnel ──
    const live = await this.prisma.runWithTenant(tenantId, async () => {
      const [
        activeBranches,
        totalOrders,
        patientsTotal,
        patientsActive,
        branchRows,
        profileRows,
      ] = await Promise.all([
        this.prisma.branch.count({
          where: { tenantId, status: BranchStatus.ACTIVE, deletedAt: null },
        }),
        this.prisma.order.count({
          where: { tenantId, status: OrderStatus.ORDER, deletedAt: null },
        }),
        this.prisma.patient.count({ where: { tenantId, deletedAt: null } }),
        this.prisma.patient.count({
          where: { tenantId, deletedAt: null, isActive: true },
        }),
        this.prisma.branch.findMany({
          where: { tenantId, deletedAt: null },
          select: {
            name: true,
            code: true,
            branchType: true,
            city: true,
            status: true,
          },
          orderBy: { name: 'asc' },
        }),
        this.prisma.userBranchProfile.findMany({
          where: { tenantId, deletedAt: null },
          select: {
            personId: true,
            isActive: true,
            branchStatus: true,
            authRole: { select: { key: true, name: true } },
          },
        }),
      ]);
      return {
        activeBranches,
        totalOrders,
        patientsTotal,
        patientsActive,
        branchRows,
        profileRows,
      };
    });

    const branches: BusinessReportBranch[] = live.branchRows.map((b) => ({
      name: b.name,
      code: b.code,
      branchType: b.branchType,
      city: b.city ?? null,
      status: b.status,
    }));
    const personnel = this.groupPersonnel(live.profileRows);

    // ── Month-wise: read from the local snapshot store ──
    const storeMap = await this.store.getReportFeatureCount(tenantId, months);

    const monthly: BusinessReportMonth[] = windows.map((w) => {
      const f = storeMap.get(w.period) ?? null;
      const cnt = (code: string) => (f?.[code] ? (f[code].count ?? 0) : 0);
      const val = (code: string) => (f?.[code] ? (f[code].value ?? 0) : 0);
      return {
        period: w.period,
        label: w.label,
        source: f ? 'stored' : 'empty',
        orderCount: cnt('order_count'),
        orderAmount: val('order_amount'),
        discountAmount: val('discount_amount'),
        billedAmount: val('billed_amount'),
        sms: cnt('sms'),
        email: cnt('email'),
        whatsapp: cnt('whatsapp'),
        adapters: f
          ? (f['machine-interface']?.count ?? f['adapter']?.count ?? null)
          : null,
        resultsFilled: cnt(BUSINESS_FEATURE.ADAPTER_FILLED),
        branchByType: f ? this.branchByType(f) : null,
        userByRole: f ? this.userByRole(f) : null,
      };
    });

    return {
      tenantId,
      businessId: tenant.businessId,
      generatedAt: new Date().toISOString(),
      summary: {
        activeBranches: live.activeBranches,
        activeProfileTypes: personnel.filter((p) => p.totalPersons > 0).length,
        registeredPatients: live.patientsTotal,
        activePatients: live.patientsActive,
        totalOrders: live.totalOrders,
      },
      branches,
      personnel,
      monthly,
      gaps: [
        'Month-wise tables read from the local business_subscription_report store, which is populated ONLY when the external Subscription service calls generateBusinessFeatureReport (daily + monthly) — there is no Kalnostics cron or backfill, so a month stays empty until the service reports it (matches EzHealthTrack, where the store accrues as the scheduler runs).',
        'Point-in-time features (branches/users/machines) reflect the value captured at each monthly report run.',
        'Communication usage (sms/email/whatsapp/whatsapp_marketing) is sourced from the Exchange server, the single source of truth.',
        'Personnel active/suspended is the current live snapshot only.',
        'cms, in-app sales/phlebo logins, failed transactions, and PG/EZ commission have no Kalnostics data source (several are 0 in EzHealthTrack too) and report 0.',
        'Online Payment is disabled — no payment gateway is integrated.',
      ],
    };
  }

  /** Resolve tenant existence + the integer business id (platform read, no RLS). */
  private async resolveTenant(
    tenantId: string,
  ): Promise<{ id: string; businessId: number | null }> {
    const t = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: { id: true, legacyTenantId: true, exchangeTenantId: true },
    });
    if (!t) throw new NotFoundException('tenant', tenantId);
    return {
      id: t.id,
      businessId: t.legacyTenantId ?? t.exchangeTenantId ?? null,
    };
  }

  /** Group live branch profiles into per-role personnel rows (current snapshot). */
  private groupPersonnel(rows: ProfileRow[]): BusinessReportPersonnel[] {
    const byRole = new Map<
      string,
      { name: string; all: Set<string>; active: Set<string> }
    >();
    for (const r of rows) {
      const key = r.authRole?.key ?? 'unknown';
      const name = r.authRole?.name ?? key;
      let bucket = byRole.get(key);
      if (!bucket) {
        bucket = { name, all: new Set(), active: new Set() };
        byRole.set(key, bucket);
      }
      bucket.all.add(r.personId);
      if (r.isActive && r.branchStatus === StaffStatus.ACTIVE) {
        bucket.active.add(r.personId);
      }
    }
    return [...byRole.entries()]
      .map(([roleKey, b]) => ({
        roleKey,
        roleName: b.name,
        totalPersons: b.all.size,
        active: b.active.size,
        inactive: b.all.size - b.active.size,
      }))
      .sort((a, b) => b.totalPersons - a.totalPersons);
  }

  /** Map a month's stored features to the Branch Detail row. */
  private branchByType(f: Record<string, StoredFeature>): MonthlyBranchByType {
    const g = (code: string) => (f[code] ? (f[code].count ?? 0) : null);
    return {
      total: g('branch') ?? 0,
      opd: g('opd'),
      ipd: g('ipd'),
      diagnostic: g('diagnostic'),
      radiology: g('radiology'),
      collectionCenter: g('collection_center'),
      inventory: g('branch-inventory'),
    };
  }

  /** Map a month's stored features to the User Detail row. */
  private userByRole(f: Record<string, StoredFeature>): MonthlyUserByRole {
    const g = (code: string) => (f[code] ? (f[code].count ?? 0) : null);
    return {
      total: g('users') ?? 0,
      web: g('user-web'),
      webB2b: g('user-web-b2b'),
      sales: g('user-sales'),
      phlebo: g('user-phlebo'),
      doctor: g('user-doctor'),
      assistant: g('user-assistant'),
    };
  }

  /** The last `months` trailing month windows, newest first. */
  private monthWindows(months: number): MonthWindow[] {
    const out: MonthWindow[] = [];
    const now = new Date();
    for (let i = 0; i < months; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const period = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleString('en-US', {
        month: 'short',
        year: 'numeric',
      });
      out.push({ period, label });
    }
    return out;
  }
}
