import {
  CommissionType,
  PaymentCycle,
  Prisma,
  ReferralDoctorStatus,
} from '@prisma/client';

/**
 * One slab-based commission row as stored in `ReferralDoctor.commissionSlabs`
 * (JSON). Declared as a `type` (not an interface) so it carries an implicit index
 * signature and is assignable to Prisma's `InputJsonValue` on writes.
 */
export type CommissionSlab = {
  monthlyBusinessFrom: number;
  monthlyBusinessTo: number;
  commissionPct: number;
};

/** One incentive-bonus row as stored in `ReferralDoctor.bonusSlabs` (JSON). */
export type BonusSlab = {
  monthlyBusinessFrom: number;
  monthlyBusinessTo: number;
  bonusPct: number;
};

/**
 * Relations eager-loaded by the GET-single endpoint: all active qualifications and
 * experiences, plus the linked department/category/sub-category (id + name only).
 * Ordered deterministically by creation time. The assigned Lab Test / Lab Panel
 * List is a per-branch `ReferralListAssignment`, attached separately by the service.
 */
export const REFERRAL_DOCTOR_DETAIL_INCLUDE = {
  qualifications: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } },
  experiences: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } },
  department: { select: { id: true, name: true } },
  category: { select: { id: true, name: true } },
  subCategory: { select: { id: true, name: true } },
} satisfies Prisma.ReferralDoctorInclude;

/** A referral doctor with all relations loaded (raw, before enrichment). */
export type ReferralDoctorWithRelations = Prisma.ReferralDoctorGetPayload<{
  include: typeof REFERRAL_DOCTOR_DETAIL_INCLUDE;
}>;

/** An experience row enriched with the derived, read-only `duration` label. */
export type ReferralDoctorExperienceView =
  ReferralDoctorWithRelations['experiences'][number] & {
    duration: string | null;
  };

/**
 * The GET-single response shape: the referral doctor with its children plus the
 * derived, read-only fields — `fullName` (first/middle/last joined), `age` (whole
 * years from `dateOfBirth`), and per-experience `duration`. The
 * `branchLabTestListId`/`branchLabPanelListId` are attached from the active
 * branch's `ReferralListAssignment` (null when no branch context or no assignment).
 */
export type ReferralDoctorDetail = Omit<
  ReferralDoctorWithRelations,
  'experiences'
> & {
  fullName: string;
  age: number | null;
  experiences: ReferralDoctorExperienceView[];
  branchLabTestListId?: string | null;
  branchLabPanelListId?: string | null;
  branchRadiologyTestListId?: string | null;
  branchRadiologyPanelListId?: string | null;
};

/** A reference to a linked department/category/sub-category (id + name). */
export interface ClassificationRef {
  id: string;
  name: string;
}

/**
 * Trimmed projection backing the list endpoint. Only the columns the listing
 * needs are selected; the service reshapes these into `ReferralDoctorListItem`.
 */
export const REFERRAL_DOCTOR_LIST_SELECT = {
  id: true,
  firstName: true,
  middleName: true,
  lastName: true,
  mobileNumber: true,
  email: true,
  isCommissionApplicable: true,
  commissionType: true,
  tds: true,
  paymentCycle: true,
  status: true,
  department: { select: { id: true, name: true } },
  category: { select: { id: true, name: true } },
  subCategory: { select: { id: true, name: true } },
} satisfies Prisma.ReferralDoctorSelect;

/** The raw row shape returned by `REFERRAL_DOCTOR_LIST_SELECT` before reshaping. */
export type ReferralDoctorListRow = Prisma.ReferralDoctorGetPayload<{
  select: typeof REFERRAL_DOCTOR_LIST_SELECT;
}>;

/**
 * The shape returned by the list endpoint. `fullName` is the composed full name;
 * `specialty` is the linked category; `superSpecialty` is the linked sub-category.
 */
export interface ReferralDoctorListItem {
  id: string;
  fullName: string;
  mobileNumber: string | null;
  email: string | null;
  department: ClassificationRef | null;
  specialty: ClassificationRef | null;
  superSpecialty: ClassificationRef | null;
  isCommissionApplicable: boolean;
  commissionType: CommissionType | null;
  tds: number | null;
  paymentCycle: PaymentCycle;
  status: ReferralDoctorStatus;
  /** Active branch's assigned Lab Test List, bulk-resolved (never per-row). */
  labTestList: ClassificationRef | null;
  /** Active branch's assigned Lab Panel List, bulk-resolved (never per-row). */
  labPanelList: ClassificationRef | null;
  /** Active branch's assigned Radiology Test List, bulk-resolved (never per-row). */
  radiologyTestList: ClassificationRef | null;
  /** Active branch's assigned Radiology Panel List, bulk-resolved (never per-row). */
  radiologyPanelList: ClassificationRef | null;
  /**
   * `true` when at least one active-workflow order references this doctor, so the
   * client disables its Delete action (it may still be deactivated). Resolved in
   * bulk by `ReferralUsageService.findActiveReferralIds` (never per-row).
   */
  hasActiveOrder: boolean;
  /**
   * When the most recent order using this doctor was created (the order's
   * `createdAt`), or `null` when none exists. Drafts, quotations and
   * soft-deleted orders do not count. Resolved in bulk by
   * `ReferralUsageService.findLastOrderCreatedAt` (never per-row).
   */
  lastOrderCreatedAt: Date | null;
  /**
   * Whether a B2B login is enabled for this doctor. Always `false` today: only
   * referral panels can have a B2B login (`b2b_referring_panel` profile). Sent
   * so all four referral listings share one row shape.
   */
  isB2bLoginEnabled: boolean;
}
