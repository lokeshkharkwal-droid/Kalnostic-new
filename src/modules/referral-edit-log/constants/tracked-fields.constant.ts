import { ReferralType } from '@prisma/client';
import type { TrackedField } from '../referral-edit-log.diff';

/** One tracked field per column, keyed by the column's Prisma field name. */
function columns(...names: string[]): TrackedField[] {
  return names.map((name) => ({ key: name, columns: [name] }));
}

/** The attachment is stored as name + URL but edited as one "Attach File" field. */
const ATTACHMENT: TrackedField = {
  key: 'attachment',
  columns: ['fileName', 'fileUrl'],
};

/** Commission & TDS block shared by all four referral kinds. */
const COMMISSION_FIELDS = columns(
  'isCommissionApplicable',
  'commissionType',
  'commissionPctLabTest',
  'commissionPctLabPanel',
  'fixedCommissionCycle',
  'fixedAmount',
  'commissionSlabs',
  'isTdsApplicable',
  'tds',
);

/** Incentive-bonus block shared by all four referral kinds. */
const BONUS_FIELDS = columns('isIncentiveBonusApplicable', 'bonusSlabs');

/** Editable props of a referral doctor's qualification rows. */
export const QUALIFICATION_PROPS = [
  'qualificationType',
  'degreeName',
  'institutionName',
  'yearOfCompletion',
  'percentageGrade',
] as const;

/** Editable props of a referral doctor's experience rows. */
export const EXPERIENCE_PROPS = [
  'position',
  'organisation',
  'fromDate',
  'toDate',
] as const;

/**
 * The user-editable fields compared on every referral update, per referral kind,
 * in form order. Ids, tenant, timestamps, derived columns (e.g. an internal
 * referral's `fullName`) and `branchId` (stamped from the saver's active branch,
 * not a form field) are deliberately excluded so they never show up as "edited".
 * The per-branch Lab Test / Lab Panel List changes are detected from the
 * list-assignment upsert (`labTestList` / `labPanelList`), not from here.
 */
export const REFERRAL_EDIT_TRACKED_FIELDS: Record<
  ReferralType,
  readonly TrackedField[]
> = {
  [ReferralType.PANEL]: [
    ...columns(
      'name',
      'shortName',
      'panelCode',
      'clientType',
      'referralPanelSettingsId',
      'isActive',
      'addressLine1',
      'addressLine2',
      'country',
      'state',
      'city',
      'pincode',
      'gstNumber',
      'panNumber',
      'accountHolderName',
      'bankName',
      'accountNumber',
      'ifscCode',
      'directorName',
      'directorMobile',
      'directorEmail',
      'accessionPersonName',
      'accessionPersonMobile',
      'accessionPersonEmail',
      'registrationPersonName',
      'registrationPersonMobile',
      'registrationPersonEmail',
      'logisticsPersonName',
      'logisticsPersonMobile',
      'logisticsPersonEmail',
      'accountsPersonName',
      'accountsPersonMobile',
      'accountsPersonEmail',
    ),
    ...COMMISSION_FIELDS,
    ...columns('paymentCycle', 'paymentMode', 'monthlyTargetAmount'),
    ...BONUS_FIELDS,
    ATTACHMENT,
    ...columns('remarks'),
  ],
  [ReferralType.DOCTOR]: [
    ...columns(
      'firstName',
      'middleName',
      'lastName',
      'gender',
      'dateOfBirth',
      'mobileNumber',
      'email',
      'aadhaarNumber',
      'panNumber',
      'categoryId',
      'subCategoryId',
      'departmentId',
      'medicalLicenseNumber',
      'registrationCouncil',
      'registrationValidTill',
      'hospitalName',
      'country',
      'state',
      'city',
      'pincode',
      'qualifications',
      'experiences',
      'referralPanelSettingsId',
    ),
    ...COMMISSION_FIELDS,
    ...columns('paymentCycle', 'paymentMode', 'monthlyTargetAmount'),
    ...BONUS_FIELDS,
    ATTACHMENT,
    ...columns('remarks', 'status'),
  ],
  [ReferralType.EXTERNAL]: [
    ...columns(
      'name',
      'organisationName',
      'referralCode',
      'status',
      'mobileNumber',
      'email',
      'address',
      'country',
      'state',
      'city',
      'pinCode',
      'panNumber',
      'aadhaarNumber',
      'gstNumber',
      'accountHolderName',
      'bankName',
      'accountNumber',
      'ifscCode',
      'referralPanelSettingsId',
    ),
    ...COMMISSION_FIELDS,
    ...columns('paymentCycle', 'paymentMode', 'monthlyTargetAmount'),
    ...BONUS_FIELDS,
    ATTACHMENT,
    ...columns('remarks'),
  ],
  [ReferralType.INTERNAL]: [
    ...columns(
      'employeeId',
      'firstName',
      'lastName',
      'departmentId',
      'designation',
      'joiningDate',
      'mobileNumber',
      'email',
      'city',
      'state',
      'pincode',
      'referralPanelSettingsId',
    ),
    ...COMMISSION_FIELDS,
    ...columns(
      'isIncludedInPayroll',
      'paymentCycle',
      'paymentMode',
      'commissionMode',
      'monthlyTargetAmount',
    ),
    ...BONUS_FIELDS,
    ATTACHMENT,
    ...columns('remarks', 'status'),
  ],
};
