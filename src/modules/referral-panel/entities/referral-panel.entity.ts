import { ReferralPanel } from '@prisma/client';
import { LabListRef } from '../../referral-list/entities/referral-list.entity';

/**
 * One slab-based commission row as stored in `ReferralPanel.commissionSlabs`
 * (JSON). Declared as a `type` (not an interface) so it carries an implicit index
 * signature and is assignable to Prisma's `InputJsonValue` on writes.
 */
export type CommissionSlab = {
  monthlyBusinessFrom: number;
  monthlyBusinessTo: number;
  commissionPct: number;
};

/** One incentive-bonus row as stored in `ReferralPanel.bonusSlabs` (JSON). */
export type BonusSlab = {
  monthlyBusinessFrom: number;
  monthlyBusinessTo: number;
  bonusPct: number;
};

/**
 * Domain/response shape for a referral panel. (The Prisma model is the DB source
 * of truth; `commissionSlabs`/`bonusSlabs` are JSON columns holding
 * `CommissionSlab[]` / `BonusSlab[]`.) The `branchLabTestListId` /
 * `branchLabPanelListId` are attached from the active branch's
 * `ReferralListAssignment` (not columns on the panel row) — null when no list is
 * assigned or no branch context was supplied.
 */
export type ReferralPanelEntity = ReferralPanel & {
  branchLabTestListId?: string | null;
  branchLabPanelListId?: string | null;
  branchRadiologyTestListId?: string | null;
  branchRadiologyPanelListId?: string | null;
};

/**
 * The list endpoint response shape for a referral panel: the plain panel row plus
 * the active branch's assigned Lab Test List / Lab Panel List, bulk-resolved by
 * `ReferralListAssignmentService.getAssignmentsWithListNames` (never per-row). The
 * raw `branchLabTestListId`/`branchLabPanelListId` ids are still only on the
 * single-item GET (`ReferralPanelEntity`).
 */
export type ReferralPanelListItem = ReferralPanel & {
  labTestList: LabListRef | null;
  labPanelList: LabListRef | null;
  radiologyTestList: LabListRef | null;
  radiologyPanelList: LabListRef | null;
  /**
   * `true` when at least one active-workflow order references this panel, so the
   * client disables its Delete action (it may still be deactivated). Resolved in
   * bulk by `ReferralUsageService.findActiveReferralIds` (never per-row).
   */
  hasActiveOrder: boolean;
  /**
   * When the most recent order using this panel was created (the order's
   * `createdAt`), or `null` when none exists. Drafts, quotations and
   * soft-deleted orders do not count. Resolved in bulk by
   * `ReferralUsageService.findLastOrderCreatedAt` (never per-row).
   */
  lastOrderCreatedAt: Date | null;
  /**
   * `true` when the panel has a dedicated B2B login whose user can sign in
   * (profile live, person active, tenant membership not INACTIVE). Resolved in
   * bulk by `ReferralPanelUserService.findPanelIdsWithEnabledLogin`.
   */
  isB2bLoginEnabled: boolean;
};

/**
 * One row that the bulk Excel import could not create — carries the 1-based
 * worksheet row number and whatever identifying values were parseable (so the
 * user can find the offending row), plus a human-readable `reason`.
 */
export type ReferralPanelImportSkippedRow = {
  rowNumber: number;
  name: string | null;
  panelCode: string | null;
  reason: string;
};

/**
 * Result of the referral-panel bulk Excel import: how many data rows were seen,
 * how many panels were created, and the per-row skip reasons (create-only,
 * skip-and-report — a bad/duplicate row is skipped, valid rows still import).
 */
export type ReferralPanelImportResult = {
  total: number;
  created: number;
  skipped: ReferralPanelImportSkippedRow[];
};
