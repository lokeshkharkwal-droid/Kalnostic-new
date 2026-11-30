/**
 * Shapes for the SiteAdmin per-business **usage report** (a clone of the legacy
 * EzHealthTrack `reporting/admin/business` dashboard). Composed by
 * `TenantBusinessReportService` from TWO sources, flagged per field:
 *  - **live**     — computed now from Kalnostics' own tables (the summary cards,
 *                   Branches + Personnel tables; current snapshot).
 *  - **stored**   — read from the local monthly snapshot store
 *                   (`business_subscription_report`, the EzHealthTrack-equivalent),
 *                   populated by the daily snapshot cron + backfill — the single
 *                   source for every month-wise column.
 *  - **null/gap** — no data source exists (surfaced to the UI as "—").
 */

/** The 4 top summary cards (all live, current snapshot). */
export interface BusinessReportSummary {
  activeBranches: number;
  activeProfileTypes: number;
  registeredPatients: number;
  activePatients: number;
  totalOrders: number;
}

/** One row of the live Branches table. */
export interface BusinessReportBranch {
  name: string;
  code: string;
  branchType: string;
  city: string | null;
  status: string;
}

/** One row of the live Personnel table (per role, current snapshot). */
export interface BusinessReportPersonnel {
  roleKey: string;
  roleName: string;
  totalPersons: number;
  active: number;
  inactive: number;
}

/** Point-in-time branch-type counts for a month (from the local snapshot store). */
export interface MonthlyBranchByType {
  total: number;
  opd: number | null;
  ipd: number | null;
  diagnostic: number | null;
  radiology: number | null;
  collectionCenter: number | null;
  inventory: number | null;
}

/** Point-in-time user-by-role counts for a month (from the local snapshot store). */
export interface MonthlyUserByRole {
  total: number;
  web: number | null;
  webB2b: number | null;
  sales: number | null;
  phlebo: number | null;
  doctor: number | null;
  assistant: number | null;
}

/** One month row across the month-wise tables. */
export interface BusinessReportMonth {
  period: string; // "YYYY-MM"
  label: string; // "Oct 2026"
  /** `stored` when a monthly snapshot exists for this month; `empty` otherwise. */
  source: 'stored' | 'empty';

  // Business Insight (stored period metrics)
  orderCount: number;
  orderAmount: number;
  discountAmount: number;
  billedAmount: number;

  // Notification (stored period metrics)
  sms: number;
  email: number;
  whatsapp: number;

  // Adapter — adapters (point-in-time) + resultsFilled, both from the snapshot store
  adapters: number | null;
  resultsFilled: number;

  // Branch Detail / User Detail — point-in-time from the snapshot store; null for un-snapshotted months
  branchByType: MonthlyBranchByType | null;
  userByRole: MonthlyUserByRole | null;
}

/**
 * The full business usage report. `gaps` lists human-readable notes about metrics
 * that have no real source (e.g. month-wise active/suspended, non-plan point-in-time
 * features, online payment) so the UI can surface them honestly.
 */
export interface BusinessReport {
  tenantId: string;
  businessId: number | null;
  generatedAt: string;
  summary: BusinessReportSummary;
  branches: BusinessReportBranch[];
  personnel: BusinessReportPersonnel[];
  monthly: BusinessReportMonth[];
  gaps: string[];
}
