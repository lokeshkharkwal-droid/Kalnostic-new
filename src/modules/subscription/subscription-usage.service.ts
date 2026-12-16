import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AdapterStatus,
  BranchStatus,
  BranchType,
  OrderStatus,
  PaymentEntryType,
  Prisma,
  ResultValueSource,
  StaffStatus,
  SubscriptionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ExchangeRegistrationService } from '../communication/exchange/exchange-registration.service';
import type { ExchangeUsageCounts } from '../communication/exchange/exchange-registration.service';
import { SubscriptionReportSnapshotService } from './subscription-report-snapshot.service';
import {
  BUSINESS_FEATURE,
  DAILY_BUSINESS_FEATURES,
  INBOUND_FEATURE_ALIASES,
  MONTHLY_BUSINESS_FEATURES,
  SUBSCRIPTION_REPORT_TYPE,
  USER_ROLE_GROUPS,
  type ReportContext,
  type SubscriptionReportType,
} from './business-feature.constants';
import type { BusinessFeatureCountInput } from './dto/business-feature-count.dto';
import { ChangeBusinessStatusQueryDto } from './dto/change-business-status-query.dto';

/** One metric's value — a `count` (integer) or a monetary/aggregate `value`. */
export interface FeatureMetric {
  count?: number;
  value?: number;
}

/** The computed `{ code → metric }` map returned for a business + period. */
export type FeatureCountMap = Record<string, FeatureMetric>;

/**
 * The EzHealthTrack-shaped response envelope the subscription scheduler expects
 * (`{ s, m, data }`, `s === '200'` = ok). Returned raw by the controller so the
 * scheduler sees a byte-compatible payload, NOT the Kalnostics `{ success, data,
 * meta }` envelope.
 */
export interface SubscriptionUsageEnvelope {
  s: string;
  m: string;
  data?: unknown;
}

/** Narrow window the collector computes over. */
interface ReportWindow {
  reportType: SubscriptionReportType;
  from: Date;
  to: Date;
  features: string[];
}

/** The tenant fields needed to change a business's subscription status. */
interface TenantStatusRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  subscriptionStatus: SubscriptionStatus;
  gracePeriodEndsAt: Date | null;
}

/**
 * Computes a tenant's per-period subscription "business feature" usage — the
 * Kalnostics port of EzHealthTrack's `BusinessFeature::getFeaturesCount` +
 * `BusinessSubscriptionReport::generateReport`.
 *
 * The flow is **inbound pull**: the external subscription scheduler calls our
 * endpoint per business (daily + monthly); we resolve the integer `business_id`
 * to a tenant and aggregate the requested metrics for the period. Order / branch
 * / user / adapter metrics are read live from the transactional tables (inside
 * `prisma.withTenant` so RLS is satisfied without a JWT); **communication usage
 * (SMS / Email / WhatsApp / WhatsApp-marketing) is sourced from the external
 * Exchange server** — the single source of truth, exactly as in EzHealthTrack
 * (`Exchange::getExchangeUsages`) — via {@link ExchangeRegistrationService}.
 *
 * `generateBusinessFeatureReport` then **persists** the computed set to the
 * `business_subscription_report` store via {@link SubscriptionReportSnapshotService}
 * (ports `generateReport`), so the SiteAdmin month-wise dashboard reads it back.
 * `businessFeatureCount` stays read-only (ports `actionBusinessFeatureCount`).
 *
 * Metrics with no Kalnostics source (CMS enablement, in-app sales/phlebo login
 * counts, payment-gateway failures/commission) are emitted as `0`, mirroring the
 * legacy endpoint — several of which are hardcoded to 0 in EzHealthTrack too. See
 * the gap block in {@link collectFeatures} for the per-metric rationale.
 */
@Injectable()
export class SubscriptionUsageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly exchangeUsage: ExchangeRegistrationService,
    private readonly reportStore: SubscriptionReportSnapshotService,
  ) {}

  /**
   * Generate **and persist** the scheduled daily/monthly feature report for one
   * business (`GET /subscription/api/generateBusinessFeatureReport`, ports
   * `actionGenerateBusinessFeatureReport` + `BusinessSubscriptionReport::generateReport`).
   * Picks the feature set + window from `reportContext`, computes the metrics,
   * **stores them in `business_subscription_report`** (idempotent replace of the
   * window, so a duplicate request never duplicates/corrupts rows), and returns
   * them in the EzHealthTrack envelope. Returns `{ s: '500' }` when the business
   * id does not resolve to a tenant (mirrors the legacy "Business not found!").
   *
   * This persistence is the store's **only** writer — there is no independent
   * Kalnostics cron; the external Subscription service drives it.
   * @param businessIdRaw the integer business id as a string (validated upstream)
   * @param reportContext `yesterday` | `today` (daily) or `monthly`
   */
  async generateBusinessFeatureReport(
    businessIdRaw: string,
    reportContext: ReportContext,
  ): Promise<SubscriptionUsageEnvelope> {
    const tenant = await this.resolveTenantByBusinessId(businessIdRaw);
    if (!tenant) {
      return { s: '500', m: 'Business not found!' };
    }

    const window = this.resolveWindow(reportContext);
    const features = await this.collectFeatures(
      tenant.id,
      window.from,
      window.to,
      window.features,
    );

    await this.reportStore.persistReport(
      tenant.id,
      window.reportType,
      window.from,
      window.to,
      features,
    );

    return {
      s: '200',
      m: 'Business feature report successfully done!',
      data: {
        business_id: Number(businessIdRaw),
        report_type: window.reportType,
        report_context: reportContext,
        date_from: this.formatDateTime(window.from),
        date_to: this.formatDateTime(window.to),
        features,
      },
    };
  }

  /**
   * Ad-hoc feature count for an arbitrary period + feature subset
   * (`POST /subscription/api/business-feature-count`, ports
   * `actionBusinessFeatureCount`). Returns the `{ code → metric }` map directly
   * on `data`.
   * @param dto the business id, optional period bounds, and optional feature list
   */
  async businessFeatureCount(
    dto: BusinessFeatureCountInput,
  ): Promise<SubscriptionUsageEnvelope> {
    const tenant = await this.resolveTenantByBusinessId(dto.business_id ?? '');
    if (!tenant) {
      return { s: '500', m: 'Business not found!' };
    }

    const now = new Date();
    const from = dto.bill_period_from
      ? this.parsePeriodBound(dto.bill_period_from, 'start')
      : this.startOfDay(now);
    const to = dto.bill_period_to
      ? this.parsePeriodBound(dto.bill_period_to, 'end')
      : this.endOfDay(now);
    const features =
      dto.bill_features && dto.bill_features.length > 0
        ? dto.bill_features
        : [
            ...new Set([
              ...DAILY_BUSINESS_FEATURES,
              ...MONTHLY_BUSINESS_FEATURES,
            ]),
          ];

    const data = await this.collectFeatures(tenant.id, from, to, features);
    return { s: '200', m: 'Business feature details', data };
  }

  /**
   * Suspend or reactivate a business (`GET /subscription/api/changeBusinessStatus`,
   * ports `actionChangeBusinessStatus`). The subscription scheduler calls this to
   * suspend an overdue tenant once its grace period has elapsed, or to reinstate a
   * suspended one.
   *
   * Grace handling is adapted to Kalnostics: the legacy endpoint inspected a
   * business-activity log; here a suspend is held off while the tenant is still
   * inside a known grace window (`gracePeriodEndsAt` in the future). The state
   * change mirrors `TenantService.setSubscriptionStatus` (same `subscriptionStatus`
   * transition + `business.status.suspended` / `.unsuspended` notification events);
   * it is re-implemented here rather than injected to avoid a circular module
   * dependency (`TenantModule` already imports `SubscriptionModule`).
   * @param dto business id, grace period (days), and action (`suspend` | `active`)
   */
  async changeBusinessStatus(
    dto: ChangeBusinessStatusQueryDto,
  ): Promise<SubscriptionUsageEnvelope> {
    const grace = Number(dto.grace_period ?? '0');
    if (!Number.isFinite(grace) || grace <= 0) {
      return { s: '500', m: 'suspension grace period is not set' };
    }

    const tenant = await this.resolveTenantForStatus(dto.business_id);
    if (!tenant) {
      return { s: '500', m: 'Business details not found!' };
    }

    if (dto.action === 'active') {
      if (tenant.subscriptionStatus === SubscriptionStatus.ACTIVE) {
        return { s: '500', m: 'Business is already active!' };
      }
      await this.applyStatus(tenant, SubscriptionStatus.ACTIVE);
      return { s: '200', m: 'Business activated!' };
    }

    // action === 'suspend'
    if (tenant.subscriptionStatus === SubscriptionStatus.SUSPENDED) {
      return { s: '500', m: 'Business is not active!' };
    }
    if (
      tenant.gracePeriodEndsAt &&
      tenant.gracePeriodEndsAt.getTime() > Date.now()
    ) {
      return {
        s: '200',
        m: 'Business is within the grace period; not suspended.',
      };
    }
    await this.applyStatus(tenant, SubscriptionStatus.SUSPENDED);
    return { s: '200', m: 'Business suspended!' };
  }

  /**
   * Apply a `subscriptionStatus` transition and fire the business suspend/reinstate
   * notification event (mirrors `TenantService.setSubscriptionStatus`). The actor
   * is stamped as `subscription-scheduler` since the call is machine-to-machine.
   */
  private async applyStatus(
    tenant: TenantStatusRow,
    status: SubscriptionStatus,
  ): Promise<void> {
    const before = tenant.subscriptionStatus;
    await this.prisma.tenant.update({
      where: { id: tenant.id },
      data: { subscriptionStatus: status, updatedBy: 'subscription-scheduler' },
    });
    const payload = {
      tenantId: tenant.id,
      businessName: tenant.name,
      email: tenant.email,
      phone: tenant.phone,
    };
    if (
      status === SubscriptionStatus.SUSPENDED &&
      before !== SubscriptionStatus.SUSPENDED
    ) {
      void this.events.emitAsync('business.status.suspended', payload);
    } else if (
      status === SubscriptionStatus.ACTIVE &&
      before === SubscriptionStatus.SUSPENDED
    ) {
      void this.events.emitAsync('business.status.unsuspended', payload);
    }
  }

  /** Resolve a business id to the tenant fields needed for a status change. */
  private async resolveTenantForStatus(
    businessIdRaw: string,
  ): Promise<TenantStatusRow | null> {
    const businessId = Number(businessIdRaw);
    if (!Number.isInteger(businessId) || businessId <= 0) {
      return null;
    }
    return this.prisma.tenant.findFirst({
      where: {
        deletedAt: null,
        OR: [{ legacyTenantId: businessId }, { exchangeTenantId: businessId }],
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        subscriptionStatus: true,
        gracePeriodEndsAt: true,
      },
    });
  }

  /**
   * Resolve the integer subscription `business_id` to a (non-deleted) tenant.
   * The subscription server keys clients by the integer id, which Kalnostics
   * holds as `legacyTenantId` (migrated tenants) or `exchangeTenantId` (native).
   * `Tenant` is platform-level (no RLS), so this reads directly.
   * @param businessIdRaw the integer business id as a string
   * @returns the tenant `{ id }`, or `null` when no tenant matches
   */
  private async resolveTenantByBusinessId(
    businessIdRaw: string,
  ): Promise<{ id: string } | null> {
    const businessId = Number(businessIdRaw);
    if (!Number.isInteger(businessId) || businessId <= 0) {
      return null;
    }
    return this.prisma.tenant.findFirst({
      where: {
        deletedAt: null,
        OR: [{ legacyTenantId: businessId }, { exchangeTenantId: businessId }],
      },
      select: { id: true },
    });
  }

  /**
   * Aggregate the requested feature codes for a tenant over `[from, to]`. All
   * reads run inside `prisma.withTenant` so the RLS tenant GUC is set (the call
   * is unauthenticated — no JWT sets the context). Only the bundles whose
   * features were requested are queried.
   * @param tenantId the resolved tenant uuid
   * @param from inclusive period start
   * @param to inclusive period end
   * @param features the feature codes to compute
   */
  private async collectFeatures(
    tenantId: string,
    from: Date,
    to: Date,
    features: string[],
  ): Promise<FeatureCountMap> {
    // Expand canonical Subscription-service slugs to internal metric codes so the
    // right bundles are computed; re-keyed back to the requested slugs at the end.
    const want = new Set(features.map((f) => INBOUND_FEATURE_ALIASES[f] ?? f));
    const result: FeatureCountMap = {};
    const period = { gte: from, lte: to };

    // ── Communication usage (daily) ── the Exchange server is the single source
    //    of truth for SMS / Email / WhatsApp / WhatsApp-marketing (ports
    //    Exchange::getExchangeUsages). Fetched OUTSIDE the DB transaction (it is a
    //    network call, not a DB read) and merged into `result` after it; degrades
    //    to all-zero when the Exchange is unconfigured/unreachable.
    const wantsMessaging =
      want.has(BUSINESS_FEATURE.SMS) ||
      want.has(BUSINESS_FEATURE.EMAIL) ||
      want.has(BUSINESS_FEATURE.WHATSAPP) ||
      want.has(BUSINESS_FEATURE.WHATSAPP_MARKETING);
    const messaging: ExchangeUsageCounts | null = wantsMessaging
      ? await this.exchangeUsage.getUsageForPeriod(tenantId, from, to)
      : null;

    await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        // ── Orders (daily) ──
        if (
          want.has(BUSINESS_FEATURE.ORDER_COUNT) ||
          want.has(BUSINESS_FEATURE.ORDER_AMOUNT) ||
          want.has(BUSINESS_FEATURE.DISCOUNT_AMOUNT) ||
          want.has(BUSINESS_FEATURE.BILLED_AMOUNT)
        ) {
          const agg = await tx.order.aggregate({
            where: {
              tenantId,
              deletedAt: null,
              status: OrderStatus.ORDER,
              createdAt: period,
            },
            _count: { _all: true },
            _sum: { grossAmount: true, discountAmount: true, netAmount: true },
          });
          if (want.has(BUSINESS_FEATURE.ORDER_COUNT)) {
            result[BUSINESS_FEATURE.ORDER_COUNT] = { count: agg._count._all };
          }
          if (want.has(BUSINESS_FEATURE.ORDER_AMOUNT)) {
            result[BUSINESS_FEATURE.ORDER_AMOUNT] = {
              value: agg._sum.grossAmount ?? 0,
            };
          }
          if (want.has(BUSINESS_FEATURE.DISCOUNT_AMOUNT)) {
            result[BUSINESS_FEATURE.DISCOUNT_AMOUNT] = {
              value: agg._sum.discountAmount ?? 0,
            };
          }
          if (want.has(BUSINESS_FEATURE.BILLED_AMOUNT)) {
            result[BUSINESS_FEATURE.BILLED_AMOUNT] = {
              value: agg._sum.netAmount ?? 0,
            };
          }
        }

        // ── Transactions: collected payments (daily) ──
        if (
          want.has(BUSINESS_FEATURE.TRANSACTION_SUCCESSFUL) ||
          want.has(BUSINESS_FEATURE.TRANSACTION_SUCCESSFUL_AMOUNT)
        ) {
          const agg = await tx.paymentDetails.aggregate({
            where: {
              tenantId,
              deletedAt: null,
              revertedAt: null,
              entryType: PaymentEntryType.PAYMENT,
              // Rows the system writes to carry an invoice receipt onto its orders are
              // not new transactions (one receipt would count once per order).
              invoicePaymentId: null,
              createdAt: period,
            },
            _count: { _all: true },
            _sum: { paidAmount: true },
          });
          if (want.has(BUSINESS_FEATURE.TRANSACTION_SUCCESSFUL)) {
            result[BUSINESS_FEATURE.TRANSACTION_SUCCESSFUL] = {
              count: agg._count._all,
            };
          }
          if (want.has(BUSINESS_FEATURE.TRANSACTION_SUCCESSFUL_AMOUNT)) {
            result[BUSINESS_FEATURE.TRANSACTION_SUCCESSFUL_AMOUNT] = {
              value: this.toNumber(agg._sum.paidAmount),
            };
          }
        }

        // ── Transactions: refunds (daily) ──
        if (
          want.has(BUSINESS_FEATURE.TRANSACTION_REFUNDED) ||
          want.has(BUSINESS_FEATURE.TRANSACTION_REFUNDED_AMOUNT)
        ) {
          const agg = await tx.paymentDetails.aggregate({
            where: {
              tenantId,
              deletedAt: null,
              revertedAt: null,
              entryType: PaymentEntryType.REFUND,
              createdAt: period,
            },
            _count: { _all: true },
            _sum: { refundAmount: true },
          });
          if (want.has(BUSINESS_FEATURE.TRANSACTION_REFUNDED)) {
            result[BUSINESS_FEATURE.TRANSACTION_REFUNDED] = {
              count: agg._count._all,
            };
          }
          if (want.has(BUSINESS_FEATURE.TRANSACTION_REFUNDED_AMOUNT)) {
            result[BUSINESS_FEATURE.TRANSACTION_REFUNDED_AMOUNT] = {
              value: this.toNumber(agg._sum.refundAmount),
            };
          }
        }

        // Communication usage is sourced from the Exchange (merged in after this
        // transaction — see `messaging` above), not from the local message log.

        // ── Branches (monthly) ── one read, counted by type in memory.
        const branchFeatures = [
          BUSINESS_FEATURE.BRANCH,
          BUSINESS_FEATURE.OPD,
          BUSINESS_FEATURE.IPD,
          BUSINESS_FEATURE.DIAGNOSTIC,
          BUSINESS_FEATURE.RADIOLOGY,
          BUSINESS_FEATURE.COLLECTION_CENTER,
          BUSINESS_FEATURE.INVENTORY,
        ];
        if (branchFeatures.some((f) => want.has(f))) {
          const branches = await tx.branch.findMany({
            where: { tenantId, deletedAt: null, status: BranchStatus.ACTIVE },
            select: { branchType: true },
          });
          const byType = (t: BranchType) =>
            branches.filter((b) => b.branchType === t).length;
          if (want.has(BUSINESS_FEATURE.BRANCH)) {
            // Total active branches, excluding the COMBINED umbrella (EZHT parity).
            result[BUSINESS_FEATURE.BRANCH] = {
              count: branches.filter(
                (b) => b.branchType !== BranchType.COMBINED,
              ).length,
            };
          }
          if (want.has(BUSINESS_FEATURE.OPD)) {
            result[BUSINESS_FEATURE.OPD] = { count: byType(BranchType.OPD) };
          }
          if (want.has(BUSINESS_FEATURE.IPD)) {
            result[BUSINESS_FEATURE.IPD] = { count: byType(BranchType.IPD) };
          }
          if (want.has(BUSINESS_FEATURE.DIAGNOSTIC)) {
            result[BUSINESS_FEATURE.DIAGNOSTIC] = {
              count: byType(BranchType.DIAGNOSTIC),
            };
          }
          if (want.has(BUSINESS_FEATURE.RADIOLOGY)) {
            result[BUSINESS_FEATURE.RADIOLOGY] = {
              count: byType(BranchType.RADIOLOGY),
            };
          }
          if (want.has(BUSINESS_FEATURE.COLLECTION_CENTER)) {
            result[BUSINESS_FEATURE.COLLECTION_CENTER] = {
              count: byType(BranchType.COLLECTION_CENTER),
            };
          }
          if (want.has(BUSINESS_FEATURE.INVENTORY)) {
            // EZHT "inventory" = pharmacy/inventory branches.
            result[BUSINESS_FEATURE.INVENTORY] = {
              count: byType(BranchType.PHARMACY) + byType(BranchType.INVENTORY),
            };
          }
        }

        // ── Branches with the Inventory module enabled (monthly) ──
        if (want.has(BUSINESS_FEATURE.BRANCH_INVENTORY)) {
          const rows = await tx.branchModule.findMany({
            where: {
              tenantId,
              moduleKey: 'inventory',
              isEnabled: true,
              deletedAt: null,
            },
            select: { branchId: true },
            distinct: ['branchId'],
          });
          result[BUSINESS_FEATURE.BRANCH_INVENTORY] = { count: rows.length };
        }

        // ── Users (monthly) ──
        const needWeb = want.has(BUSINESS_FEATURE.USER_WEB);
        if (
          want.has(BUSINESS_FEATURE.USERS) ||
          needWeb ||
          want.has(BUSINESS_FEATURE.USER_SALES) ||
          want.has(BUSINESS_FEATURE.USER_PHLEBO) ||
          want.has(BUSINESS_FEATURE.USER_DOCTOR) ||
          want.has(BUSINESS_FEATURE.USER_ASSISTANT) ||
          want.has(BUSINESS_FEATURE.USER_WEB_B2B)
        ) {
          const total =
            want.has(BUSINESS_FEATURE.USERS) || needWeb
              ? await tx.tenantStaffMembership.count({
                  where: {
                    tenantId,
                    deletedAt: null,
                    status: StaffStatus.ACTIVE,
                  },
                })
              : 0;
          const doctor =
            want.has(BUSINESS_FEATURE.USER_DOCTOR) || needWeb
              ? await this.distinctUsersByRole(
                  tx,
                  tenantId,
                  USER_ROLE_GROUPS.DOCTOR,
                )
              : 0;
          const assistant =
            want.has(BUSINESS_FEATURE.USER_ASSISTANT) || needWeb
              ? await this.distinctUsersByRole(
                  tx,
                  tenantId,
                  USER_ROLE_GROUPS.ASSISTANT,
                )
              : 0;
          const b2b =
            want.has(BUSINESS_FEATURE.USER_WEB_B2B) || needWeb
              ? await this.distinctUsersByRole(
                  tx,
                  tenantId,
                  USER_ROLE_GROUPS.B2B,
                )
              : 0;

          if (want.has(BUSINESS_FEATURE.USERS)) {
            result[BUSINESS_FEATURE.USERS] = { count: total };
          }
          if (want.has(BUSINESS_FEATURE.USER_DOCTOR)) {
            result[BUSINESS_FEATURE.USER_DOCTOR] = { count: doctor };
          }
          if (want.has(BUSINESS_FEATURE.USER_ASSISTANT)) {
            result[BUSINESS_FEATURE.USER_ASSISTANT] = { count: assistant };
          }
          if (want.has(BUSINESS_FEATURE.USER_WEB_B2B)) {
            result[BUSINESS_FEATURE.USER_WEB_B2B] = { count: b2b };
          }
          if (want.has(BUSINESS_FEATURE.USER_SALES)) {
            result[BUSINESS_FEATURE.USER_SALES] = {
              count: await this.distinctUsersByRole(
                tx,
                tenantId,
                USER_ROLE_GROUPS.SALES,
              ),
            };
          }
          if (want.has(BUSINESS_FEATURE.USER_PHLEBO)) {
            result[BUSINESS_FEATURE.USER_PHLEBO] = {
              count: await this.distinctUsersByRole(
                tx,
                tenantId,
                USER_ROLE_GROUPS.PHLEBO,
              ),
            };
          }
          if (needWeb) {
            // Web users = total active − (doctor + assistant + b2b). The two
            // in-app login counts (sales/phlebo app) have no source yet (0), so
            // they drop out of the subtraction. See gaps below.
            result[BUSINESS_FEATURE.USER_WEB] = {
              count: Math.max(0, total - (doctor + assistant + b2b)),
            };
          }
        }

        // ── Machines / adapters (monthly) ── active (non-INACTIVE) lab adapters.
        if (
          want.has(BUSINESS_FEATURE.MACHINE_INTERFACE) ||
          want.has(BUSINESS_FEATURE.ADAPTER)
        ) {
          const adapters = await tx.labAdapter.count({
            where: {
              tenantId,
              deletedAt: null,
              status: { not: AdapterStatus.INACTIVE },
            },
          });
          if (want.has(BUSINESS_FEATURE.MACHINE_INTERFACE)) {
            result[BUSINESS_FEATURE.MACHINE_INTERFACE] = { count: adapters };
          }
          if (want.has(BUSINESS_FEATURE.ADAPTER)) {
            result[BUSINESS_FEATURE.ADAPTER] = { count: adapters };
          }
        }

        // ── Adapter-filled results (daily) ── result values filled by a machine
        //    interface in the period (LabReportResultValue.source = ADAPTER). This
        //    is a REAL Kalnostics metric; EzHealthTrack's own `adapter_filled` is
        //    a broken stub (always 0), so this is the intended value it never had.
        if (want.has(BUSINESS_FEATURE.ADAPTER_FILLED)) {
          result[BUSINESS_FEATURE.ADAPTER_FILLED] = {
            count: await tx.labReportResultValue.count({
              where: {
                tenantId,
                source: ResultValueSource.ADAPTER,
                deletedAt: null,
                createdAt: period,
              },
            }),
          };
        }
      },
      { maxWait: 10000, timeout: 30000 },
    );

    // ── Communication usage (daily) ── merge the Exchange counts (fetched above,
    //    outside the transaction) into the result.
    if (messaging) {
      if (want.has(BUSINESS_FEATURE.SMS)) {
        result[BUSINESS_FEATURE.SMS] = { count: messaging.sms };
      }
      if (want.has(BUSINESS_FEATURE.EMAIL)) {
        result[BUSINESS_FEATURE.EMAIL] = { count: messaging.email };
      }
      if (want.has(BUSINESS_FEATURE.WHATSAPP)) {
        result[BUSINESS_FEATURE.WHATSAPP] = { count: messaging.whatsapp };
      }
      if (want.has(BUSINESS_FEATURE.WHATSAPP_MARKETING)) {
        result[BUSINESS_FEATURE.WHATSAPP_MARKETING] = {
          count: messaging.whatsappMarketing,
        };
      }
    }

    // ── Gap metrics (no Kalnostics data source) ── emit 0 for requested codes.
    //    Each is a genuine gap, not a shortcut — and 4 of the 6 are ALSO hardcoded
    //    to 0 in EzHealthTrack itself (its transaction/commission block is a known
    //    copy-paste stub), so returning 0 here is faithful, not fabricated:
    //      • cms              — Kalnostics has no CMS module/enablement flag. EZHT
    //                           reads `business_features_visibility` (feature='cms');
    //                           there is no equivalent table here. `BranchModule`
    //                           has no `cms` key and `isEnableCms` columns are
    //                           per-lab-test print filters, unrelated to billing.
    //      • user-app-sales   — Kalnostics has no in-app (mobile) login/session
    //      • user-app-phlebo    tracking. EZHT counts distinct `session` rows with
    //                           TYPE='app' by role; `RefreshToken` here carries no
    //                           app-vs-web distinction nor a role, so it cannot
    //                           reproduce the count.
    //      • transaction_failed        — `PaymentDetails.entryType` is only
    //                                     PAYMENT | REFUND; failed/declined attempts
    //                                     are never persisted (no PG attempt log).
    //      • transaction_commission_ez — no payment-gateway integration and no
    //      • transaction_commission_pg   realized-commission amount on any payment
    //                                     (only platform-level `PaymentRule`
    //                                     definitions exist, not per-txn charges).
    //    (`adapter_filled` and `whatsapp_marketing` are now real — computed above.)
    const countGaps = [
      BUSINESS_FEATURE.TRANSACTION_FAILED,
      BUSINESS_FEATURE.CMS,
      BUSINESS_FEATURE.USER_APP_SALES,
      BUSINESS_FEATURE.USER_APP_PHLEBO,
    ];
    const valueGaps = [
      BUSINESS_FEATURE.TRANSACTION_COMMISSION_EZ,
      BUSINESS_FEATURE.TRANSACTION_COMMISSION_PG,
    ];
    for (const code of countGaps) {
      if (want.has(code) && !(code in result)) result[code] = { count: 0 };
    }
    for (const code of valueGaps) {
      if (want.has(code) && !(code in result)) result[code] = { value: 0 };
    }

    // Echo aliased metrics back under the requested canonical slug so the bill
    // line maps 1:1 (e.g. internal `diagnostic` is also exposed as `lab-diagnostic`).
    for (const requested of features) {
      const internal = INBOUND_FEATURE_ALIASES[requested];
      if (!internal || requested in result) continue;
      const metric = result[internal];
      if (metric !== undefined) result[requested] = metric;
    }

    return result;
  }

  /**
   * Count DISTINCT people holding any of `roleKeys` via an active branch profile
   * in the tenant (a user with the role at several branches counts once).
   */
  private async distinctUsersByRole(
    tx: Prisma.TransactionClient,
    tenantId: string,
    roleKeys: readonly string[],
  ): Promise<number> {
    const rows = await tx.userBranchProfile.findMany({
      where: {
        tenantId,
        deletedAt: null,
        isActive: true,
        authRole: { key: { in: [...roleKeys] } },
      },
      select: { personId: true },
      distinct: ['personId'],
    });
    return rows.length;
  }

  /** Pick the feature set + day/month window for a scheduled `reportContext`. */
  private resolveWindow(reportContext: ReportContext): ReportWindow {
    if (reportContext === 'monthly') {
      const now = new Date();
      const from = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      const to = new Date(
        now.getFullYear(),
        now.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
      return {
        reportType: SUBSCRIPTION_REPORT_TYPE.MONTHLY,
        from,
        to,
        features: MONTHLY_BUSINESS_FEATURES,
      };
    }
    // daily — yesterday (default) or today
    const day = new Date();
    if (reportContext === 'yesterday') {
      day.setDate(day.getDate() - 1);
    }
    return {
      reportType: SUBSCRIPTION_REPORT_TYPE.DAILY,
      from: this.startOfDay(day),
      to: this.endOfDay(day),
      features: DAILY_BUSINESS_FEATURES,
    };
  }

  /** Parse a `YYYY-MM-DD` or `YYYY-MM-DD HH:mm:ss` bound to a Date (date-only → day edge). */
  private parsePeriodBound(raw: string, edge: 'start' | 'end'): Date {
    const trimmed = raw.trim();
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
    const normalized = dateOnly
      ? `${trimmed} ${edge === 'start' ? '00:00:00' : '23:59:59'}`
      : trimmed;
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) {
      // Fall back to today's edge rather than crash on a malformed bound.
      const now = new Date();
      return edge === 'start' ? this.startOfDay(now) : this.endOfDay(now);
    }
    return parsed;
  }

  /** 00:00:00.000 of `d` (local). */
  private startOfDay(d: Date): Date {
    const out = new Date(d);
    out.setHours(0, 0, 0, 0);
    return out;
  }

  /** 23:59:59.999 of `d` (local). */
  private endOfDay(d: Date): Date {
    const out = new Date(d);
    out.setHours(23, 59, 59, 999);
    return out;
  }

  /** Format a Date as `YYYY-MM-DD HH:mm:ss` (the legacy report date format). */
  private formatDateTime(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  }

  /** Prisma `Decimal | null` → plain number (0 when null). */
  private toNumber(value: Prisma.Decimal | null): number {
    return value ? value.toNumber() : 0;
  }
}
