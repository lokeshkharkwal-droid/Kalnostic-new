import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { SubscriptionReportType } from './business-feature.constants';
import type { FeatureCountMap } from './subscription-usage.service';

/** A trailing-month window. */
interface MonthWindow {
  monthStart: Date;
  from: Date;
  to: Date;
}

/** One feature's stored value for a month. */
export interface StoredFeature {
  count: number | null;
  value: number | null;
}
/** `YYYY-MM` → `{ featureCode → StoredFeature }`. */
export type MonthlyReportMap = Map<string, Record<string, StoredFeature>>;

/**
 * Persists and reads the per-tenant subscription **usage report store**
 * (`business_subscription_report`) — the Kalnostics equivalent of EzHealthTrack's
 * `BusinessSubscriptionReport::generateReport()` / `getReportFeatureCount()`.
 *
 * The store is populated **exclusively by the inbound
 * `generateBusinessFeatureReport` API** that the external Subscription service
 * calls (daily + monthly) — there is no independent Kalnostics cron. For each
 * call, {@link SubscriptionUsageService} computes the period's feature metrics and
 * hands them to {@link persistReport}, which replaces that exact
 * `(reportType, date_transaction, date_from, date_to)` window atomically
 * (deactivate the prior active rows → insert the fresh set) so a duplicate report
 * request never creates duplicate rows or corrupts an existing report.
 *
 * {@link getReportFeatureCount} is the read side for the SiteAdmin month-wise
 * dashboard: it **sums** `feature_count` / `feature_value` grouped by calendar
 * month across the active rows (so EzHealthTrack-style daily rows accrue to a
 * monthly total, while a single monthly row is a point-in-time value). All
 * writes/reads run under `prisma.withTenant` so RLS is satisfied without a JWT.
 */
@Injectable()
export class SubscriptionReportSnapshotService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Persist one report window for a tenant — the storage half of
   * `generateBusinessFeatureReport` (ports `BusinessSubscriptionReport::generateReport`).
   * Idempotent: re-running the same `(tenantId, reportType, from, to)` deactivates
   * the prior active rows for that exact window and inserts the freshly computed
   * set, so duplicate Subscription-service calls never duplicate or corrupt rows.
   * `date_transaction` is the period start (the day for a daily report, the first
   * of the month for a monthly one), matching the legacy grouping key.
   * @param tenantId the tenant uuid
   * @param reportType `daily` | `monthly`
   * @param from inclusive period start (also the `date_transaction`)
   * @param to inclusive period end
   * @param features the computed `{ code → { count | value } }` metric map
   */
  async persistReport(
    tenantId: string,
    reportType: SubscriptionReportType,
    from: Date,
    to: Date,
    features: FeatureCountMap,
  ): Promise<void> {
    const dateTransaction = from;
    const rows: Prisma.BusinessSubscriptionReportCreateManyInput[] = [];
    for (const [code, metric] of Object.entries(features)) {
      const isMoney = metric.value != null;
      rows.push({
        tenantId,
        reportType,
        featureCode: code,
        featureCount: isMoney ? null : (metric.count ?? 0),
        featureValue: isMoney ? new Prisma.Decimal(metric.value ?? 0) : null,
        dateTransaction,
        dateFrom: from,
        dateTo: to,
        status: 1,
      });
    }
    if (rows.length === 0) return;

    await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        // Supersede any prior active rows for this exact window (whatever feature
        // set they held) so a re-run — or a stale wider feature set from an older
        // report — is cleanly replaced rather than summed on top.
        await tx.businessSubscriptionReport.updateMany({
          where: {
            tenantId,
            reportType,
            dateTransaction,
            dateFrom: from,
            dateTo: to,
            status: 1,
            deletedAt: null,
          },
          data: { status: 0 },
        });
        await tx.businessSubscriptionReport.createMany({ data: rows });
      },
      { maxWait: 10000, timeout: 30000 },
    );
  }

  /**
   * Read the stored usage report for the trailing `months` months, **summing**
   * `feature_count` / `feature_value` per calendar month across the active rows
   * (ports `BusinessSubscriptionReport::getReportFeatureCount`). Daily rows accrue
   * to the month's total; a point-in-time monthly row is its single value.
   * @param tenantId the tenant uuid
   * @param months trailing month count
   * @returns a `YYYY-MM → { featureCode → { count, value } }` map
   */
  async getReportFeatureCount(
    tenantId: string,
    months: number,
  ): Promise<MonthlyReportMap> {
    const windows = this.monthWindows(months);
    const earliest = windows[windows.length - 1]?.monthStart ?? new Date();
    const rows = await this.prisma.withTenant(tenantId, (tx) =>
      tx.businessSubscriptionReport.findMany({
        where: {
          tenantId,
          status: 1,
          deletedAt: null,
          dateTransaction: { gte: earliest },
        },
        select: {
          featureCode: true,
          featureCount: true,
          featureValue: true,
          dateTransaction: true,
        },
      }),
    );

    const map: MonthlyReportMap = new Map();
    for (const r of rows) {
      const key = this.periodKey(r.dateTransaction);
      let bucket = map.get(key);
      if (!bucket) {
        bucket = {};
        map.set(key, bucket);
      }
      const prev = bucket[r.featureCode];
      // Sum across the month's rows (daily reports accrue; a monthly row is alone).
      const count =
        r.featureCount != null
          ? (prev?.count ?? 0) + r.featureCount
          : (prev?.count ?? null);
      const value =
        r.featureValue != null
          ? (prev?.value ?? 0) + Number(r.featureValue)
          : (prev?.value ?? null);
      bucket[r.featureCode] = { count, value };
    }
    return map;
  }

  /** `YYYY-MM` for a month-start Date. */
  private periodKey(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  /** The last `months` trailing month windows, newest first. */
  private monthWindows(months: number): MonthWindow[] {
    const out: MonthWindow[] = [];
    const now = new Date();
    for (let i = 0; i < months; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const from = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
      const to = new Date(
        d.getFullYear(),
        d.getMonth() + 1,
        0,
        23,
        59,
        59,
        999,
      );
      out.push({ monthStart: from, from, to });
    }
    return out;
  }
}
