import {
  AgeType,
  MedicalHistory,
  Patient,
  PatientFamilyLink,
  Relationship,
} from '@prisma/client';

/** Domain/response shape for a patient (the Prisma model is the DB source of truth). */
export type PatientEntity = Patient;

/** Domain/response shape for a medical-history record. */
export type MedicalHistoryEntity = MedicalHistory;

/** The mapped PT Category (id + name + owning branch) embedded on a patient. */
export interface PatientPtCategory {
  id: string;
  categoryName: string;
  branchId: string;
}

/**
 * A patient together with its active (non-deleted) medical-history records and
 * its (optional) mapped PT Category — the latter lets the Create Order / Create
 * Patient forms pre-select the category and check it belongs to the active branch.
 */
export type PatientWithHistory = Patient & {
  medicalHistories: MedicalHistory[];
  ptCategory?: PatientPtCategory | null;
};

/**
 * A family link flattened for API responses: the mapping row's id/relationship
 * plus a lightweight summary of the linked member patient. Used by
 * `GET /patients/:patientId/family-members` and the `includeFamily` list flag.
 */
export interface FamilyMemberSummary {
  linkId: string;
  relationship: Relationship;
  member: {
    id: string;
    firstName: string;
    lastName: string | null;
    age: number | null;
    ageType: AgeType | null;
    mobile: string | null;
    umId: string | null;
    /**
     * The member's own patient-portal username (e.g. `PTL-K7H4M2`), or `null` when
     * she has none. Present only on `GET /patients/:patientId/family-members` (the
     * family card), never on the search or list responses.
     */
    portalUsername?: string | null;
  };
}

/**
 * The family member's own portal login created together with her (decided
 * 2026-11-26). Only the username is returned; she signs in with it and the shared
 * temporary password, and is made to change that at first login.
 */
export interface FamilyMemberPortalLogin {
  username: string;
}

/**
 * The created family link together with the newly created member patient and her
 * own portal login. `portalLogin` is `null` when the login could not be created
 * (the member and link are saved anyway; staff can enable it again).
 */
export interface FamilyMemberResult {
  link: PatientFamilyLink;
  member: Patient;
  portalLogin: FamilyMemberPortalLogin | null;
}

/** A patient list row optionally carrying its active family members. */
export type PatientWithFamily = Patient & {
  familyMembers?: FamilyMemberSummary[];
  /**
   * Family-aware search only: ids of the matched patients that resolved to this
   * main patient (excludes the main patient itself), so the UI can highlight
   * which member actually matched the search.
   */
  matchedMemberIds?: string[];
  /**
   * Family-aware search only: matched members that are NOT direct links of this
   * main patient (deeper in a family chain), so they are still selectable.
   */
  indirectMatches?: FamilyMemberSummary['member'][];
};

/**
 * The shared platform identity + owning business surfaced by
 * `GET /patients/cross-tenant-lookup` when a mobile number belongs to a patient
 * in another tenant. Full patient details are exposed by design so the operator
 * can confirm the match before reusing the identity.
 */
export interface CrossTenantPatientMatch {
  /** The shared platform-level identity (globally-unique phone). */
  person: {
    id: string;
    platformMrn: string;
    salutation: string | null;
    firstName: string;
    middleName: string | null;
    lastName: string | null;
    gender: string | null;
    bloodGroup: string | null;
    dateOfBirth: Date | null;
    phone: string | null;
    email: string | null;
    address: unknown;
    emergencyContactName: string | null;
    emergencyContactNumber: string | null;
  };
  /** The business that first registered this person (owns their basic details). */
  ownerTenant: {
    id: string;
    name: string;
    shortName: string | null;
    email: string | null;
    phone: string | null;
    logoUrl: string | null;
  } | null;
  /**
   * True when the caller's tenant already has an active patient linked to this
   * identity — the operator should just select that existing patient instead of
   * importing (no confirmation/import needed).
   */
  existsInCurrentTenant: boolean;
}

/** Result of `GET /patients/cross-tenant-lookup`: a match, or `null` when none. */
/**
 * Why a patient's login number did NOT follow an edit of her mobile (the edit itself was saved).
 * - `STAFF_ACCOUNT`: on an edit, the account belongs to a staff member; on registration, her
 *   typed mobile belongs to a staff member, so her new account does not carry it.
 * - `ACCOUNT_NOT_IN_SYNC`: her account does not hold her old number (it is already different).
 * - `ANOTHER_RECORD_IN_THIS_LAB`: another record of this lab shares her account.
 * - `NUMBER_IN_USE`: only for a FAMILY member (households may share one number): another account
 *   holds the new number, so her login stays. For anyone else a held number, even one taken in
 *   the very same instant, is refused with 409 and nothing is saved (see
 *   `PatientMobileHeldByAnotherAccountException`).
 * - `SYNC_FAILED`: it could not be done (see the server log).
 * (A different first name on her other records is NOT a reason: decided 2026-11-30, the shared
 * login moves and everyone on it signs in with the new number.)
 */
export type LoginNumberBlockReason =
  | 'STAFF_ACCOUNT'
  | 'ACCOUNT_NOT_IN_SYNC'
  | 'ANOTHER_RECORD_IN_THIS_LAB'
  | 'NUMBER_IN_USE'
  | 'SYNC_FAILED';

/**
 * What happened to the patient's portal login number when her record was edited:
 * `moved` (it now follows her new mobile), `not_applicable` (the mobile did not change, is not a
 * valid mobile, she has no platform account, or her account already holds the new number), or
 * `blocked` (see `reason`).
 */
export interface LoginNumberOutcome {
  status: 'moved' | 'not_applicable' | 'blocked';
  reason?: LoginNumberBlockReason;
}

/** The result of editing a patient: the saved patient plus what happened to her login number. */
export type PatientUpdateResult = Patient & { loginNumber: LoginNumberOutcome };

/** What kind of handle the patient signs in to the portal with. */
export type PatientPortalLoginType = 'MOBILE' | 'EMAIL' | 'USERNAME';

/**
 * How a patient signs in to the portal, shown to staff on the patient overview ("Portal Login",
 * decided 2026-12-02): the first of her login mobile, email or generated `PTL-` username (the same
 * order the login uses). Never the password.
 */
export interface PatientPortalLogin {
  identifier: string;
  type: PatientPortalLoginType;
}

/** `GET /patients/:id`: the patient with her medical history plus how she signs in (or `null`). */
export type PatientDetailResult = PatientWithHistory & {
  portalLogin: PatientPortalLogin | null;
};

/**
 * The result of registering a patient: the new patient, plus `loginNumber` ONLY when her typed
 * mobile could not become her portal login number because a staff member holds it
 * (`{ status: 'blocked', reason: 'STAFF_ACCOUNT' }`), so staff can be told why.
 */
export type PatientCreateResult = PatientWithHistory & {
  loginNumber?: LoginNumberOutcome;
};
export interface CrossTenantLookupResult {
  match: CrossTenantPatientMatch | null;
}
