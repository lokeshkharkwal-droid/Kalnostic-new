import { AuditService } from '../audit/audit.service';
import { OrderAuditTrailService } from '../order-audit-trail/order-audit-trail.service';
import { summarizeChanges } from '../order-audit-trail/utils/order-audit-diff';
import type { RequestAuditActor } from '../../common/utils/audit-actor.util';
import { patientAuditChanges } from './utils/patient-audit.util';
import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AuditAction,
  AuditModule,
  AccountKind,
  AgeType,
  ExternalIdFormat,
  ExternalIdPurpose,
  Gender,
  MedicalHistory,
  MessagingChannel,
  Patient,
  PatientDocument,
  PatientDocumentCategory,
  PatientFamilyLink,
  PatientStatus,
  Prisma,
  Relationship,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { CreatePatientDto } from './dto/create-patient.dto';
import { UpdatePatientDto } from './dto/update-patient.dto';
import { UpdatePatientNotificationPreferencesDto } from './dto/update-patient-notification-preferences.dto';
import { FEATURE_TYPE_VALUES } from '../template/constants/feature-types';
import {
  MedicalHistoryDto,
  RichMedicalHistoryDto,
} from './dto/medical-history.dto';
import { UpdateMedicalHistoryDto } from './dto/update-medical-history.dto';
import { CreateFamilyMemberDto } from './dto/create-family-member.dto';
import { CreatePatientDocumentDto } from './dto/create-patient-document.dto';
import { UpdatePatientDocumentDto } from './dto/update-patient-document.dto';
import {
  CrossTenantLookupResult,
  LoginNumberBlockReason,
  LoginNumberOutcome,
  PatientCreateResult,
  PatientDetailResult,
  PatientPortalLogin,
  PatientUpdateResult,
  FamilyMemberPortalLogin,
  FamilyMemberResult,
  FamilyMemberSummary,
  PatientWithFamily,
  PatientWithHistory,
} from './entities/patient.entity';
import {
  FamilyLinkNotFoundException,
  MedicalHistoryNotFoundException,
  PatientDocumentNotFoundException,
  PatientDocumentSourceException,
  PatientDocumentKindChangeException,
  PatientDocumentConsentFieldsException,
  PatientConsentContentEmptyException,
  PatientCannotBecomeDraftException,
  PatientEmailConflictException,
  PatientMobileConflictException,
  PatientMobileHeldByAnotherAccountException,
  PatientNotFoundException,
  PatientOtherBranchException,
  PatientUmIdConflictException,
  PatientUmIdRequiredException,
  PatientWriteConflictException,
  PersonNotFoundException,
  UmIdGenerationConflictException,
} from './exceptions/patient.exceptions';
import { isValidPhone, normalizePhone } from '../../common/utils/phone.util';
import { patientSidePersons } from '../../common/utils/account-kind.util';
import { calendarDayIn, dobFromAge } from '../../common/utils/age-dob.util';
import { hasVisibleRichText } from '../../common/utils/sanitize-rich-text.util';
import { fromBranchLocalInstant } from '../../common/utils/tat-working-time.util';
import { ConsentFormTemplateNotFoundException } from '../consent-form-template/exceptions/consent-form-template.exceptions';

/**
 * How the created `Patient` should connect to the shared platform `Person`:
 * link to an existing one, create a fresh one from the patient's own fields, or
 * skip identity backing entirely (family members / migrated / non-phone rows).
 */
type PersonLink =
  | { mode: 'existing'; personId: string }
  | {
      mode: 'create';
      phone: string | null;
      /** Set when her typed mobile was NOT given to her new account because a staff member holds it. */
      phoneHeldBy?: 'STAFF_ACCOUNT';
    }
  | { mode: 'none' };

/** Max attempts to allocate a unique UMID before giving up (collision retry). */
const MAX_UMID_ATTEMPTS = 5;

/**
 * The same Add Family Member request (same head, name, relationship and mobile)
 * repeated within this many milliseconds is a double submit, not a second person.
 */
const FAMILY_MEMBER_DUPLICATE_WINDOW_MS = 30_000;

/**
 * Server-controlled creation options — never derived from client input. Only
 * trusted call sites (e.g. the quotation patient-creation route) may set
 * `allowAutoUmId`; the generic `POST /patients` route never does, so the
 * manual-UMID requirement can't be bypassed by a client-supplied flag.
 */
interface CreatePatientOptions {
  /**
   * When true, a branch configured for manual (NONE) UMIDs gets a
   * system-generated fallback UMID (`PAT-QT-<hex>`) instead of requiring one
   * from the caller. Used for patients created as a precursor to a quotation,
   * where a permanent UMID isn't required yet.
   */
  allowAutoUmId?: boolean;
}

/** A patient's notification opt-out preferences, as returned by the API. */
export interface PatientNotificationPreferencesView {
  patientId: string;
  /** Channels opted out of across all features. */
  optOutChannels: MessagingChannel[];
  /** Per-feature opt-out: `{ [FEATURE_TYPES key]: MessagingChannel[] }`. */
  optOutFeatures: Record<string, MessagingChannel[]>;
}

/**
 * Prisma `select` for the lightweight member summary embedded in family
 * responses (kept identical between the list endpoint and the family endpoint).
 */
const FAMILY_MEMBER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  age: true,
  ageType: true,
  mobile: true,
  umId: true,
} as const;

/**
 * Person fields selected for a family link. Extends {@link FAMILY_MEMBER_SELECT}
 * with `gender` so the reverse (member-side) relationship can be computed;
 * `gender` is used internally only and is stripped from the API response by
 * {@link summarizeFamilyPerson}.
 */
const FAMILY_LINK_PERSON_SELECT = {
  ...FAMILY_MEMBER_SELECT,
  gender: true,
  /** Internal: used to look up the member's own portal username, never returned as is. */
  personId: true,
} as const;

/**
 * `include` that loads a patient's active family in BOTH directions:
 * `familyLinks` (patient is the anchor) and `familyMemberOf` (patient is the
 * member). Links are stored once (anchor → member), see findFamilyMembers.
 * Links whose other side is soft-deleted are skipped — deleting a patient must
 * not leave an unloadable relative in the list.
 */
const FAMILY_INCLUDE = {
  familyLinks: {
    where: { deletedAt: null, member: { deletedAt: null } },
    orderBy: { createdAt: 'desc' },
    include: { member: { select: FAMILY_LINK_PERSON_SELECT } },
  },
  familyMemberOf: {
    where: { deletedAt: null, patient: { deletedAt: null } },
    orderBy: { createdAt: 'desc' },
    include: { patient: { select: FAMILY_LINK_PERSON_SELECT } },
  },
} satisfies Prisma.PatientInclude;

/** A patient row loaded with {@link FAMILY_INCLUDE}. */
type PatientWithFamilyLinks = Prisma.PatientGetPayload<{
  include: typeof FAMILY_INCLUDE;
}>;

/**
 * Family-aware search: max matched patients considered before grouping them
 * under their main patients (the Create Order dropdown shows 10 groups).
 */
const FAMILY_SEARCH_MATCH_CAP = 200;

/** Family-aware search: max link levels walked up from a match to its main patient. */
const FAMILY_ROOT_MAX_DEPTH = 5;

/** A related person as loaded for a family link (member summary + `gender`). */
type FamilyLinkPerson = FamilyMemberSummary['member'] & {
  gender: Gender | null;
};

/**
 * Invert a member→anchor relationship into how the ANCHOR relates to the MEMBER,
 * so a family link can be shown from the member's (reverse) side. E.g. a link
 * stored as the member being the anchor's `SON` is shown to that member as the
 * anchor being their `FATHER`. Where the inverse is gender-specific
 * (parent/child/sibling) the anchor's gender disambiguates; when the gender is
 * unknown the gender-neutral form (or `OTHER`) is used.
 * @param relationship the stored member→anchor relationship
 * @param anchorGender the anchor patient's gender (the person being displayed)
 * @returns the relationship of the anchor to the member
 */
function inverseRelationship(
  relationship: Relationship,
  anchorGender: Gender | null,
): Relationship {
  const isMale = anchorGender === Gender.MALE;
  const isFemale = anchorGender === Gender.FEMALE;
  switch (relationship) {
    case Relationship.SON:
    case Relationship.DAUGHTER:
      // member is the anchor's child → the anchor is the member's parent
      return isMale
        ? Relationship.FATHER
        : isFemale
          ? Relationship.MOTHER
          : Relationship.OTHER;
    case Relationship.FATHER:
    case Relationship.MOTHER:
      // member is the anchor's parent → the anchor is the member's child
      return isMale
        ? Relationship.SON
        : isFemale
          ? Relationship.DAUGHTER
          : Relationship.OTHER;
    case Relationship.BROTHER:
    case Relationship.SISTER:
    case Relationship.SIBLING:
      return isMale
        ? Relationship.BROTHER
        : isFemale
          ? Relationship.SISTER
          : Relationship.SIBLING;
    case Relationship.SPOUSE:
      return Relationship.SPOUSE;
    case Relationship.SELF:
      return Relationship.SELF;
    case Relationship.FRIEND:
      return Relationship.FRIEND;
    case Relationship.GUARDIAN:
    case Relationship.OTHER:
    default:
      // GUARDIAN has no reciprocal enum member (a "ward"); fall back to OTHER.
      return Relationship.OTHER;
  }
}

/**
 * Flatten a family link into the API summary shape, dropping the internal-only
 * `gender` field carried on the related person for relationship inversion.
 * @param linkId the `PatientFamilyLink` id
 * @param relationship the relationship to display (already inverted if needed)
 * @param person the related person (the "other" side of the link)
 */
function summarizeFamilyPerson(
  linkId: string,
  relationship: Relationship,
  person: FamilyLinkPerson,
  portalUsername?: string | null,
): FamilyMemberSummary {
  return {
    linkId,
    relationship,
    member: {
      id: person.id,
      firstName: person.firstName,
      lastName: person.lastName,
      age: person.age,
      ageType: person.ageType,
      mobile: person.mobile,
      umId: person.umId,
      // Only the family-card endpoint passes it, so other responses keep their shape.
      ...(portalUsername !== undefined ? { portalUsername } : {}),
    },
  };
}

/** Context set from the JWT for a write: registration branch + acting person. */
/** Who edited a patient, and from which order (for the audit log / order Audit Trail). */
export interface PatientEditAudit {
  actor: RequestAuditActor;
  /** The order being updated when the edit was saved from Update Order. */
  orderId?: string | null;
}

export interface PatientWriteContext {
  branchId: string | null;
  actorId?: string;
  /**
   * Source PATIENT_ID from the legacy EzHealthTrack MySQL database. Stored for
   * idempotent data migration + traceability. Migration tooling only — normal
   * request contexts leave this undefined.
   */
  legacyPatientId?: number | null;
  /**
   * Marks the row as a family member, which EXCLUDES it from the per-tenant
   * active-mobile unique index (see the `patients` model). Migration tooling
   * uses this to still import a legacy patient whose mobile already belongs to
   * another active patient in the tenant; normal registrations leave it unset
   * (the dedicated family-members endpoint is the usual path).
   */
  isFamilyMember?: boolean;
}

/**
 * A patient document / consent record enriched with the owning patient's
 * display name, so the UI can show a human-readable name instead of the UUID.
 */
export type PatientDocumentWithPatientName = PatientDocument & {
  patientName: string;
};

/**
 * A lab attachment (technician upload or analyzer/LIS histogram) surfaced on the
 * patient page's read-only Lab panel. Aggregated from `LabReportAttachment`
 * across the patient's orders — see `PatientService.findPatientLabDocuments`.
 */
export type PatientLabDocument = {
  id: string;
  kind: string;
  fileUrl: string;
  fileName: string;
  notes: string | null;
  orderCode: string;
  testName: string | null;
  source: 'LIS' | 'Technician';
  uploadedAt: Date;
};

/**
 * Patient management. Tenant-scoped: every query carries `tenantId` (defence in
 * depth on top of RLS — CLAUDE.md §4.3) and filters soft-deleted rows. Patients
 * are branch-level (`branchId` records the registration branch) but remain
 * visible tenant-wide. Medical-history records hang off a patient one-to-many.
 */
@Injectable()
export class PatientService {
  private readonly logger = new Logger(PatientService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ptCategoryService: PtCategoryService,
    private readonly externalIdService: ExternalIdService,
    private readonly eventEmitter: EventEmitter2,
    private readonly patientCredentialService: PatientCredentialService,
    // Audit of patient edits (the PATCH /patients/:id row, old → new) and, for an
    // edit saved from an order's Update Order, that order's Audit Trail. Optional so
    // positional unit specs need no change (then nothing is recorded).
    private readonly auditService?: AuditService,
    private readonly orderAuditTrail?: OrderAuditTrailService,
  ) {}

  /**
   * Include the patient's mapped PT Category (id + name + owning branch) so the
   * Create Order / Create Patient forms can pre-select it and confirm it belongs
   * to the active branch.
   */
  private static readonly PT_CATEGORY_INCLUDE = {
    ptCategory: { select: { id: true, categoryName: true, branchId: true } },
  } as const;

  /**
   * Validate that a PT category id belongs to the caller's active branch (throws
   * if not). Skipped when no id is given, or when there's no active branch to
   * scope against (defence in depth — the FK already guarantees tenant validity).
   * @throws PtCategoryNotFoundException if the id isn't an active category in the branch
   */
  private async validatePtCategory(
    tenantId: string,
    branchId: string | null,
    ptCategoryId?: string | null,
  ): Promise<void> {
    if (!ptCategoryId || !branchId) {
      return;
    }
    await this.ptCategoryService.findById(ptCategoryId, tenantId, branchId);
  }

  /**
   * Patients are tenant-wide (listed, searchable and editable from every
   * branch), but a patient may only be **deleted** from the branch they are
   * registered at, so one branch can't remove another's record. Tenant-level
   * profiles (no active branch) and patients with no registration branch may be
   * deleted from anywhere. (Edits are allowed cross-branch — only the per-branch
   * PT category is protected there; see `update`.)
   * @param patient the patient as currently stored
   * @param activeBranchId the caller's active branch
   * @throws PatientOtherBranchException if registered at a different branch
   */
  private assertEditableFromBranch(
    patient: Patient,
    activeBranchId: string | null,
  ): void {
    if (
      activeBranchId &&
      patient.branchId &&
      patient.branchId !== activeBranchId
    ) {
      throw new PatientOtherBranchException(
        patient.id,
        patient.branchId,
        activeBranchId,
      );
    }
  }

  /**
   * Create a patient in the caller's tenant, optionally with one or more medical
   * -history records created atomically in the same transaction. `tenantId` and
   * the registration `branchId` come from the request context, never the body.
   * The patient's UMID follows the branch's `Patients` auto-increment format
   * (Registration Settings): when a format is set it is auto-generated as
   * `PAT`+format (globally unique, with collision auto-retry); when the format is
   * NONE — or there is no active branch — the operator must supply a `umId`
   * manually and it is stored as-is. UMID is required either way.
   * @param tenantId tenant scope (from the JWT)
   * @param dto validated patient payload (+ optional `medicalHistories`)
   * @param ctx registration branch + acting person from the JWT
   * @returns the created patient with its (newly created) medical histories; plus
   *   `loginNumber` only when her mobile belongs to a staff member and so is not her login number
   * @throws PatientMobileConflictException if the mobile is already used by an
   *   active patient in this tenant
   * @throws PatientUmIdRequiredException if a manual UMID is required but absent
   * @throws PatientUmIdConflictException if a manual UMID is already in use
   * @throws UmIdGenerationConflictException if a unique UMID can't be allocated
   */
  async create(
    tenantId: string,
    dto: CreatePatientDto,
    ctx: PatientWriteContext,
    options?: CreatePatientOptions,
  ): Promise<PatientCreateResult> {
    await this.validatePtCategory(tenantId, ctx.branchId, dto.ptCategoryId);
    const personLink = await this.resolvePersonLinkForCreate(
      tenantId,
      dto,
      ctx,
    );
    const patient = await this.createWithAllocatedUmId(
      tenantId,
      dto,
      ctx,
      personLink,
      options,
    );
    // Fire-and-forget: auto-provision the patient's portal login and email the
    // temporary credentials. Handled by PatientOnboardingService
    // (patient.created). Emitted post-commit and decoupled on purpose, so a
    // login/email failure can never roll back (or duplicate) the registration.
    // A DRAFT gets NO login and NO lab enrolment yet (decided 2026-12-02): she keeps her account
    // (identity) but the login is created when she is completed (see `completeDraft`).
    if (dto.status !== PatientStatus.DRAFT) {
      this.emitPatientCreated(tenantId, patient.id, ctx);
    }
    // Her typed mobile is kept on her record, but a staff member holds that number, so her new
    // account does not carry it: say so, so staff can tell her how she will sign in.
    if (personLink.mode === 'create' && personLink.phoneHeldBy) {
      return {
        ...patient,
        loginNumber: { status: 'blocked', reason: personLink.phoneHeldBy },
      };
    }
    return patient;
  }

  /**
   * Look up a patient's mobile number across ALL tenants via the globally-unique
   * `Person.phone` (the shared cross-tenant identity). The number is normalized
   * and matched exactly. When a match is found, the full identity + owning
   * business are returned so an operator can confirm reusing it during order
   * creation (`existsInCurrentTenant` flags the case where the caller's tenant
   * already has this patient and should just select it). Reads only the
   * non-RLS `persons`/`tenants` tables plus a scoped `patients` existence check,
   * so no tenant isolation is bypassed.
   * @param tenantId caller's tenant (for the `existsInCurrentTenant` check)
   * @param phone the raw mobile number to look up
   * @returns `{ match }` — the cross-tenant identity, or `null` when none
   */
  async crossTenantLookup(
    tenantId: string,
    phone: string,
  ): Promise<CrossTenantLookupResult> {
    const normalized = normalizePhone(phone);
    if (!isValidPhone(normalized)) {
      return { match: null };
    }
    // A staff member's account is never offered as a patient identity (F3): only the
    // patient side is searched, and a legacy both-flags account is left out.
    const person = await this.prisma.person.findFirst({
      where: patientSidePersons({
        phone: normalized,
        deletedAt: null,
        isStaff: false,
      }),
    });
    if (!person) {
      return { match: null };
    }
    const local = await this.prisma.patient.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        OR: [{ personId: person.id }, { mobile: normalized }],
      },
      select: { id: true },
    });
    const ownerTenant = person.ownerTenantId
      ? await this.prisma.tenant.findFirst({
          where: { id: person.ownerTenantId },
          select: {
            id: true,
            name: true,
            shortName: true,
            email: true,
            phone: true,
            logoUrl: true,
          },
        })
      : null;
    return {
      match: {
        person: {
          id: person.id,
          platformMrn: person.platformMrn,
          salutation: person.salutation,
          firstName: person.firstName,
          middleName: person.middleName,
          lastName: person.lastName,
          gender: person.gender,
          bloodGroup: person.bloodGroup,
          dateOfBirth: person.dateOfBirth,
          phone: person.phone,
          email: person.email,
          address: person.address,
          // Aadhaar and PAN are NOT returned: this lookup is open to every lab's staff (decided
          // 2026-11-30). Reusing the identity (importFromPerson) still copies them on the server.
          emergencyContactName: person.emergencyContactName,
          emergencyContactNumber: person.emergencyContactNumber,
        },
        ownerTenant,
        existsInCurrentTenant: !!local,
      },
    };
  }

  /**
   * Reuse an existing cross-tenant identity in the caller's tenant. Given the
   * shared `Person` (surfaced by {@link crossTenantLookup}), create the caller
   * tenant's own `Patient` projection linked to it — copying identity fields from
   * the `Person`, allocating a fresh UMID like a normal registration, and marking
   * the person as a patient. Idempotent: if the tenant already has an active
   * patient for this identity it is returned unchanged (never duplicated).
   * @param tenantId caller's tenant (from the JWT)
   * @param personId the shared platform identity to reuse
   * @param ctx registration branch + acting person from the JWT
   * @returns the caller-tenant patient projection (with medical histories)
   * @throws PersonNotFoundException if no such person (or it has no phone)
   */
  async importFromPerson(
    tenantId: string,
    personId: string,
    ctx: PatientWriteContext,
  ): Promise<PatientWithHistory> {
    const person = await this.prisma.person.findFirst({
      where: { id: personId, deletedAt: null, isStaff: false },
    });
    if (!person || !person.phone) {
      throw new PersonNotFoundException(personId);
    }
    const existing = await this.prisma.patient.findFirst({
      where: { tenantId, personId, deletedAt: null },
      include: {
        medicalHistories: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
        },
        ...PatientService.PT_CATEGORY_INCLUDE,
      },
    });
    if (existing) {
      return existing;
    }
    const dto: CreatePatientDto = {
      firstName: person.firstName,
      ...(person.middleName ? { middleName: person.middleName } : {}),
      ...(person.lastName ? { lastName: person.lastName } : {}),
      ...(person.gender ? { gender: person.gender } : {}),
      ...(person.bloodGroup ? { bloodGroup: person.bloodGroup } : {}),
      ...(person.dateOfBirth
        ? { dateOfBirth: person.dateOfBirth.toISOString() }
        : {}),
      mobile: person.phone,
      ...(person.email ? { email: person.email } : {}),
      ...(person.aadhaarNumber ? { aadhaarNumber: person.aadhaarNumber } : {}),
      ...(person.panNumber ? { panNumber: person.panNumber } : {}),
      ...(person.emergencyContactName
        ? { emergencyContactName: person.emergencyContactName }
        : {}),
      ...(person.emergencyContactNumber
        ? { emergencyContactMobileNumber: person.emergencyContactNumber }
        : {}),
      // Fallback UMID for branches with a manual (NONE) id format — a reused
      // identity has no operator-entered UMID. Ignored when the branch
      // auto-generates PAT ids (that path allocates its own).
      umId: `PAT-IMP-${randomBytes(4).toString('hex').toUpperCase()}`,
    };
    return this.createWithAllocatedUmId(tenantId, dto, ctx, {
      mode: 'existing',
      personId,
    });
  }

  /**
   * Decide how a new patient connects to the shared `Person` identity. Family
   * members and migrated rows are never identity-backed. A patient with no valid
   * mobile but a free email gets a new `Person` with just that email (no phone).
   * Otherwise: if a `Person` already owns this mobile and the caller's tenant
   * already has it → a normal same-tenant mobile conflict; if it exists only in
   * OTHER tenants → transparently link to that shared identity (no cross-tenant
   * prompt; the owning tenant's basic details are left untouched, only
   * `isPatient` is flagged); if it's brand new → back it with a freshly-created
   * `Person`.
   * @throws PatientMobileConflictException if the mobile is already in this tenant
   */
  private async resolvePersonLinkForCreate(
    tenantId: string,
    dto: CreatePatientDto,
    ctx: PatientWriteContext,
  ): Promise<PersonLink> {
    const normalized = normalizePhone(dto.mobile);
    const identityBacked =
      !ctx.isFamilyMember &&
      ctx.legacyPatientId == null &&
      isValidPhone(normalized);

    // Email is a Person-level de-dup key among PATIENT accounts (like phone): a given
    // email may belong to exactly one patient person. Resolve who (if anyone) owns it
    // so we can reject two DIFFERENT patients sharing an email, while still allowing
    // the SAME person to reuse their own email across tenants. A staff account with the
    // same email is no clash (unique per account type). Family members / migrated rows
    // are exempt (they legitimately share contact details).
    const emailGuarded = !ctx.isFamilyMember && ctx.legacyPatientId == null;
    const email = dto.email?.trim() || null;
    const personByEmail =
      emailGuarded && email
        ? await this.prisma.person.findFirst({
            // Letter case never makes an email "different" (G2): `Riya@x.com` is `riya@x.com`.
            where: patientSidePersons({
              email: { equals: email, mode: 'insensitive' },
              deletedAt: null,
            }),
            select: { id: true },
          })
        : null;

    if (!identityBacked) {
      // No phone identity (e.g. B2B patient without a mobile): the email still
      // can't already belong to someone else.
      if (personByEmail) {
        throw new PatientEmailConflictException(email ?? '');
      }
      // A normal patient with a usable email but no valid phone gets her own identity
      // now, with the email as her login: the automatic login step only works on a
      // patient that already has one and never looks a person up by email. The check
      // above guarantees the email is free, so nothing is ever attached. Family and
      // migrated rows (`emailGuarded` false) stay identity-less on purpose.
      if (email && emailGuarded) {
        return { mode: 'create', phone: null };
      }
      return { mode: 'none' };
    }
    // Only PATIENT-side people are looked at: a staff member holding the same number is no
    // clash and no link (phone is unique per account type, decided 2026-12-03).
    const existing = await this.prisma.person.findFirst({
      where: patientSidePersons({ phone: normalized, deletedAt: null }),
      select: { id: true, isStaff: true },
    });
    if (!existing) {
      // Brand-new phone → a new identity. Its email must be free, or it would be
      // a second patient sharing another person's email.
      if (personByEmail) {
        throw new PatientEmailConflictException(email ?? '');
      }
      // No live patient identity holds the number, but a deleted legacy staff-AND-patient
      // identity may still hold it (the unique index counts it on the patient side too). She
      // gets her own account WITHOUT that number, never a clash (F3, 2026-11-30).
      if (await this.isNumberHeldByStaffPatientAccount(normalized)) {
        return { mode: 'create', phone: null, phoneHeldBy: 'STAFF_ACCOUNT' };
      }
      return { mode: 'create', phone: normalized };
    }
    const localActive = await this.prisma.patient.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        isFamilyMember: false,
        OR: [
          { personId: existing.id },
          { mobile: dto.mobile },
          { mobile: normalized },
        ],
      },
      select: { id: true },
    });
    if (localActive) {
      throw new PatientMobileConflictException(dto.mobile ?? '');
    }
    // The number belongs to a legacy account that is BOTH staff and patient. Never attach a
    // patient to it (decided 2026-11-30, F3): the staff login would open the patient's records
    // in the portal. That account counts on the patient side too, so the number cannot be given
    // to a second patient account: she gets her OWN separate account without that phone and
    // signs in by her email or a generated PTL- name, as unify and enable already do. (A
    // staff-ONLY account with the number never reaches here: it is not on the patient side.)
    if (existing.isStaff) {
      if (personByEmail) {
        throw new PatientEmailConflictException(email ?? '');
      }
      return { mode: 'create', phone: null, phoneHeldBy: 'STAFF_ACCOUNT' };
    }
    // The email, when supplied, must not belong to a DIFFERENT person than the one
    // this phone resolves to (an inconsistent "person X's phone + person Y's email").
    if (personByEmail && personByEmail.id !== existing.id) {
      throw new PatientEmailConflictException(email ?? '');
    }
    // The mobile belongs to a Person registered only at OTHER tenants. Rather
    // than blocking registration / Create Order with a cross-tenant prompt,
    // link this new patient to the shared platform identity. `resolvePersonId`
    // only flags `isPatient` (and reserves the email if the person had none) — the
    // owning tenant's basic details are never overwritten (CLAUDE.md §4.4) — so
    // isolation is preserved.
    return { mode: 'existing', personId: existing.id };
  }

  /**
   * Raise `patient.created` (post-commit, fire-and-forget): the automatic onboarding then gives
   * her a portal login and a lab enrolment, reusing her account if she already has one (a second
   * account is never created). Used for a normal registration and when a DRAFT is completed.
   */
  private emitPatientCreated(
    tenantId: string,
    patientId: string,
    ctx: { branchId?: string | null; actorId?: string | null },
  ): void {
    void this.eventEmitter.emitAsync('patient.created', {
      tenantId,
      branchId: ctx.branchId ?? null,
      patientId,
      actorId: ctx.actorId ?? null,
    });
  }

  /**
   * When a DRAFT is completed: does her mobile belong to a STAFF member, so that her own account
   * carries no phone and her number cannot be her portal login? Answers the same
   * `STAFF_ACCOUNT` result a registration gives, so staff are told when she is completed (the
   * draft save could not give her a login yet). Never throws; `null` when there is nothing to say.
   * @param existing the patient row as it was before the edit
   * @param newMobile the mobile in the edit payload, or `undefined` when not sent
   */
  private async staffNumberNoticeOnCompletion(
    existing: Patient,
    newMobile: string | undefined,
  ): Promise<LoginNumberOutcome | null> {
    try {
      const phone = normalizePhone(newMobile ?? existing.mobile);
      if (
        !existing.personId ||
        existing.isFamilyMember ||
        !isValidPhone(phone)
      ) {
        return null;
      }
      const person = await this.prisma.person.findUnique({
        where: { id: existing.personId },
        select: { phone: true, isStaff: true },
      });
      if (!person || person.isStaff || person.phone) {
        return null; // she has her own phone on her account: nothing to explain
      }
      return (await this.isNumberHeldByStaffPatientAccount(phone))
        ? { status: 'blocked', reason: 'STAFF_ACCOUNT' }
        : null;
    } catch (e) {
      this.logger.warn(
        `Could not check the staff number for the completed draft ${existing.id}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /**
   * Complete a DRAFT patient when her first real order is made (decided 2026-12-02): flips her to
   * `CREATED` and raises `patient.created`, so she now gets her portal login (an existing account
   * is reused). Does nothing for a patient who is not a draft. Never throws: a failure here must
   * never block the order (it is logged, and the Register Patient button still completes her).
   * Safe against two orders at once: only the request that really flips the status raises the event.
   * @param tenantId tenant scope
   * @param patientId the patient the order was made for
   * @param ctx registration branch + acting staff person
   * @returns \`true\` when she was a draft and is now completed
   */
  async completeDraft(
    tenantId: string,
    patientId: string,
    ctx: { branchId?: string | null; actorId?: string | null },
  ): Promise<boolean> {
    try {
      const flipped = await this.prisma.patient.updateMany({
        where: {
          id: patientId,
          tenantId,
          deletedAt: null,
          status: PatientStatus.DRAFT,
        },
        data: { status: PatientStatus.CREATED, updatedBy: ctx.actorId ?? null },
      });
      if (flipped.count === 0) {
        return false;
      }
      this.emitPatientCreated(tenantId, patientId, ctx);
      return true;
    } catch (e) {
      this.logger.warn(
        `Draft patient ${patientId} was not completed after her order: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
  }

  /**
   * Does a legacy account that is BOTH staff and patient hold this number as its identity
   * phone (a deleted one included)? Such an account counts on the patient side of the unique
   * rule too, so the number cannot be handed to a patient's new identity. A staff-ONLY account
   * is not a holder: phone is unique per account type, so a patient may share its number.
   * Used at registration when no live patient identity holds the number.
   * @param normalized the 10-digit number
   * @returns `true` when a staff-and-patient identity holds it
   */
  private async isNumberHeldByStaffPatientAccount(
    normalized: string,
  ): Promise<boolean> {
    const holder = await this.prisma.person.findFirst({
      where: { phone: normalized, isStaff: true, isPatient: true },
      select: { id: true },
    });
    return !!holder;
  }

  /**
   * Resolve the branch's UMID format and insert the patient with a valid UMID,
   * retrying auto-generated ids on collision. Shared by normal registration and
   * cross-tenant import; the `personLink` controls identity backing.
   */
  private async createWithAllocatedUmId(
    tenantId: string,
    dto: CreatePatientDto,
    ctx: PatientWriteContext,
    personLink: PersonLink,
    options?: CreatePatientOptions,
  ): Promise<PatientWithHistory> {
    const manualUmId = dto.umId?.trim() || null;

    // Resolve the branch's configured patient-id format. No branch → manual.
    const format = ctx.branchId
      ? await this.externalIdService.getConfiguredFormat(
          tenantId,
          ctx.branchId,
          ExternalIdPurpose.PATIENT,
        )
      : ExternalIdFormat.NONE;

    // Manual (NONE) — UMID is required and stored exactly as entered, unless a
    // trusted caller opted into an auto-generated fallback (see
    // `CreatePatientOptions.allowAutoUmId`).
    if (format === ExternalIdFormat.NONE) {
      if (manualUmId) {
        try {
          return await this.createPatientRow(
            tenantId,
            dto,
            ctx,
            manualUmId,
            personLink,
          );
        } catch (e) {
          this.rethrowPatientWriteConflict(
            e,
            dto.mobile ?? '',
            manualUmId,
            dto.email ?? null,
          );
        }
      }
      if (!options?.allowAutoUmId) {
        throw new PatientUmIdRequiredException();
      }
      return this.createWithGeneratedUmId(
        tenantId,
        dto,
        ctx,
        personLink,
        () => `PAT-QT-${randomBytes(4).toString('hex').toUpperCase()}`,
      );
    }

    // Auto (PAT+format) — allocate a committed, globally-unique UMID and retry
    // on collision, drawing a fresh sequence each attempt (see ExternalIdService).
    const branchId = ctx.branchId!;
    return this.createWithGeneratedUmId(tenantId, dto, ctx, personLink, () =>
      this.externalIdService
        .generateCommittedForBranch(
          tenantId,
          branchId,
          ExternalIdPurpose.PATIENT,
        )
        .then(({ value }) => value),
    );
  }

  /**
   * Shared retry loop for a system-generated UMID: draw a fresh id via
   * `nextUmId` and attempt the insert, retrying with a new id on a UMID
   * collision (up to `MAX_UMID_ATTEMPTS`). Used both for branch-auto-format ids
   * (`ExternalIdService`) and for the manual-format fallback id.
   */
  private async createWithGeneratedUmId(
    tenantId: string,
    dto: CreatePatientDto,
    ctx: PatientWriteContext,
    personLink: PersonLink,
    nextUmId: () => string | null | Promise<string | null>,
  ): Promise<PatientWithHistory> {
    for (let attempt = 0; attempt < MAX_UMID_ATTEMPTS; attempt++) {
      const value = await nextUmId();
      try {
        return await this.createPatientRow(
          tenantId,
          dto,
          ctx,
          value,
          personLink,
        );
      } catch (e) {
        if (this.isUmIdConflict(e)) {
          continue; // collision → next allocated/generated id
        }
        if (this.isMobileConflict(e)) {
          throw new PatientMobileConflictException(dto.mobile ?? '');
        }
        if (this.isEmailConflict(e)) {
          throw new PatientEmailConflictException(dto.email ?? '');
        }
        throw e;
      }
    }
    throw new UmIdGenerationConflictException(MAX_UMID_ATTEMPTS);
  }

  /**
   * Insert a patient (+ optional medical histories) with the resolved UMID, in
   * one `withTenant` transaction. Also resolves the shared `Person` identity per
   * `personLink` (link existing / create new / none) inside the same transaction
   * so the patient and its platform identity commit atomically. Throws raw Prisma
   * errors — the caller maps unique-violation P2002s to typed conflicts.
   */
  private async createPatientRow(
    tenantId: string,
    dto: CreatePatientDto,
    ctx: PatientWriteContext,
    umId: string | null,
    personLink: PersonLink = { mode: 'none' },
  ): Promise<PatientWithHistory> {
    const { medicalHistories, dateOfBirth, ...patientFields } = dto;
    // A typed age with no date of birth is turned into one (today minus the age).
    const birthDate = dateOfBirth
      ? new Date(dateOfBirth)
      : await this.dobFromTypedAge(tenantId, dto.age, dto.ageType);
    return this.prisma.withTenant(tenantId, async (tx) => {
      // The shared platform identity only ever gets a date of birth the user really entered —
      // never one estimated from an age (other labs reuse it as if it were exact).
      const personId = await this.resolvePersonId(
        tx,
        tenantId,
        dto,
        dateOfBirth ? new Date(dateOfBirth) : null,
        personLink,
      );
      const patient = await tx.patient.create({
        data: {
          ...patientFields,
          umId,
          dateOfBirth: birthDate,
          tenantId,
          branchId: ctx.branchId,
          personId,
          ...(ctx.isFamilyMember !== undefined
            ? { isFamilyMember: ctx.isFamilyMember }
            : {}),
          legacyPatientId: ctx.legacyPatientId ?? null,
          createdBy: ctx.actorId ?? null,
          updatedBy: ctx.actorId ?? null,
        },
        include: PatientService.PT_CATEGORY_INCLUDE,
      });

      if (medicalHistories && medicalHistories.length > 0) {
        await tx.medicalHistory.createMany({
          data: medicalHistories.map((h) => ({
            ...this.buildMedicalWriteData(h),
            tenantId,
            branchId: ctx.branchId,
            patientId: patient.id,
            createdBy: ctx.actorId ?? null,
            updatedBy: ctx.actorId ?? null,
          })),
        });
      }

      const histories = await tx.medicalHistory.findMany({
        where: { patientId: patient.id, deletedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      return { ...patient, medicalHistories: histories };
    });
  }

  /**
   * Resolve the shared `Person` id for a patient being inserted, within the
   * caller transaction (`persons` is a platform-level, non-RLS table). Links to
   * an existing person (marking it a patient), creates a fresh person from the
   * patient's own identity fields (the phone may be `null` for an email-only
   * patient), or returns `null` when identity backing is skipped (family members,
   * migrated rows, or a patient with neither a valid phone nor an email).
   */
  private async resolvePersonId(
    tx: Prisma.TransactionClient,
    tenantId: string,
    dto: CreatePatientDto,
    dateOfBirth: Date | null,
    personLink: PersonLink,
  ): Promise<string | null> {
    if (personLink.mode === 'none') {
      return null;
    }
    if (personLink.mode === 'existing') {
      // Reserve the email on the shared identity when it has none yet, so email
      // stays a global uniqueness key across patients even on the reuse path.
      // Never overwrite an existing email (CLAUDE.md §4.4 — don't edit the owning
      // tenant's basic details); the conflict pre-check already guaranteed the
      // email isn't another person's.
      const current = await tx.person.findUnique({
        where: { id: personLink.personId },
        select: { email: true },
      });
      await tx.person.update({
        where: { id: personLink.personId },
        data: {
          isPatient: true,
          ...(dto.email && !current?.email ? { email: dto.email } : {}),
        },
      });
      return personLink.personId;
    }
    const person = await tx.person.create({
      data: {
        platformMrn: this.generatePlatformMrn(),
        salutation: dto.salutation ?? null,
        firstName: dto.firstName,
        middleName: dto.middleName ?? null,
        lastName: dto.lastName ?? null,
        gender: dto.gender ?? null,
        bloodGroup: dto.bloodGroup ?? null,
        dateOfBirth,
        phone: personLink.phone,
        email: dto.email ?? null,
        aadhaarNumber: dto.aadhaarNumber ?? null,
        panNumber: dto.panNumber ?? null,
        emergencyContactName: dto.emergencyContactName ?? null,
        emergencyContactNumber: dto.emergencyContactMobileNumber ?? null,
        ownerTenantId: tenantId,
        isPatient: true,
      },
    });
    return person.id;
  }

  /** Generate a globally-unique platform MRN: `KAL-YYYYMMDD-XXXXXXXX`. */
  private generatePlatformMrn(): string {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    return `KAL-${ymd}-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  /**
   * List patients in the tenant (paginated). Visible tenant-wide with optional
   * `search` (name/mobile), `patientCategory`, `status`, `isActive`, `gender`,
   * `bloodGroup`, a registration-date range (on `createdAt`), and `branchId`.
   * @param tenantId tenant scope
   * @param page 1-based page number
   * @param limit page size
   * @param filters optional search + category/status/isActive/gender/bloodGroup
   *   + registration-date range + branch filters. With `includeFamily`, each
   *   result carries its `familyMembers`, and a `search` is family-aware (see
   *   {@link findFamilyGroupedForTenant}): matches are grouped under their main
   *   patient instead of listing every household member as its own row.
   */
  async findAllForTenant(
    tenantId: string,
    page = 1,
    limit = 20,
    filters: {
      search?: string;
      patientCategory?: Patient['patientCategory'];
      status?: Patient['status'];
      isActive?: boolean;
      gender?: Patient['gender'];
      bloodGroup?: Patient['bloodGroup'];
      dateFrom?: string;
      dateTo?: string;
      branchId?: string;
      includeFamily?: boolean;
    } = {},
  ): Promise<PaginatedResult<PatientWithFamily>> {
    const where: Prisma.PatientWhereInput = { tenantId, deletedAt: null };
    if (filters.patientCategory) {
      where.patientCategory = filters.patientCategory;
    }
    if (filters.status) {
      where.status = filters.status;
    }
    if (filters.isActive !== undefined) {
      where.isActive = filters.isActive;
    }
    if (filters.gender) {
      where.gender = filters.gender;
    }
    if (filters.bloodGroup) {
      where.bloodGroup = filters.bloodGroup;
    }
    if (filters.branchId) {
      where.branchId = filters.branchId;
    }
    if (filters.dateFrom || filters.dateTo) {
      // `createdAt` is a UTC instant but the Reg. Date Range filter sends
      // business-local calendar days (`yyyy-MM-dd`). Turn each day into its
      // local 00:00 … 23:59:59.999 bound in the tenant zone; a bare
      // `new Date("2026-12-20")` is UTC midnight at the START of the day, which
      // made `dateTo` exclude everything registered on that day.
      const timeZone = await this.tenantTimeZone(tenantId);
      where.createdAt = {};
      if (filters.dateFrom) {
        where.createdAt.gte = localDayBound(
          filters.dateFrom,
          'start',
          timeZone,
        );
      }
      if (filters.dateTo) {
        where.createdAt.lte = localDayBound(filters.dateTo, 'end', timeZone);
      }
    }
    const search = filters.search?.trim();
    if (search) {
      // Split into whitespace tokens and require EACH to match some name part
      // or the mobile — so "Rajesh Dega" matches first name "Rajesh" + last
      // name "Dega" (in any order), while a single token behaves as before.
      // Matching the whole string against each field alone never matched a
      // full name, since no single field contains "rajesh dega".
      where.AND = search.split(/\s+/).map((token) => ({
        OR: [
          { firstName: { contains: token, mode: 'insensitive' } },
          { middleName: { contains: token, mode: 'insensitive' } },
          { lastName: { contains: token, mode: 'insensitive' } },
          { mobile: { contains: token, mode: 'insensitive' } },
        ],
      }));
      if (filters.includeFamily) {
        return this.findFamilyGroupedForTenant(tenantId, page, limit, where);
      }
    }
    if (!filters.includeFamily) {
      const data = await this.prisma.patient.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      });
      const total = await this.prisma.patient.count({ where });
      return { data, total, page, limit };
    }
    const data = await this.prisma.patient.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: FAMILY_INCLUDE,
    });
    const total = await this.prisma.patient.count({ where });
    return {
      data: data.map((p) => this.toPatientWithFamily(p)),
      total,
      page,
      limit,
    };
  }

  /**
   * Family-aware patient search (Create Order). Household members are
   * independent patients that share the anchor's mobile, so a plain match lists
   * the anchor AND every member as separate rows. Instead:
   *   1. find the matching patients (capped at {@link FAMILY_SEARCH_MATCH_CAP});
   *   2. walk each match up its ACTIVE family links (anchor not soft-deleted)
   *      to its main patient(s) — a patient with no active anchor. The walk is
   *      cycle-safe and bounded by {@link FAMILY_ROOT_MAX_DEPTH}; if every
   *      reachable patient sits in a link cycle, one is chosen deterministically
   *      (not flagged as a family member first, then oldest);
   *   3. return each main patient ONCE (ordered by its first match), with its
   *      family nested plus which members matched (`matchedMemberIds`) and any
   *      matched members deeper than a direct link (`indirectMatches`).
   * `total` counts the main patients found among the capped matches.
   * @param tenantId tenant scope
   * @param page 1-based page number (over main patients)
   * @param limit page size (main patients per page)
   * @param where the plain match filter (tenant, filters and search `OR`)
   * @returns a page of main patients with their family and match info
   */
  private async findFamilyGroupedForTenant(
    tenantId: string,
    page: number,
    limit: number,
    where: Prisma.PatientWhereInput,
  ): Promise<PaginatedResult<PatientWithFamily>> {
    const matches = await this.prisma.patient.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: FAMILY_SEARCH_MATCH_CAP,
      select: { id: true },
    });
    const matchIds = matches.map((m) => m.id);

    // Walk up active anchor links level by level (batched per level).
    const parents = new Map<string, string[]>();
    const expanded = new Set<string>();
    const visited = new Set<string>(matchIds);
    let frontier = [...matchIds];
    for (
      let depth = 0;
      depth < FAMILY_ROOT_MAX_DEPTH && frontier.length > 0;
      depth++
    ) {
      const links = await this.prisma.patientFamilyLink.findMany({
        where: {
          tenantId,
          deletedAt: null,
          memberId: { in: frontier },
          patient: { deletedAt: null },
        },
        select: { patientId: true, memberId: true },
      });
      frontier.forEach((id) => expanded.add(id));
      const next: string[] = [];
      for (const l of links) {
        if (l.patientId === l.memberId) continue; // self-link: not an anchor
        parents.set(l.memberId, [
          ...(parents.get(l.memberId) ?? []),
          l.patientId,
        ]);
        if (!visited.has(l.patientId)) {
          visited.add(l.patientId);
          next.push(l.patientId);
        }
      }
      frontier = next;
    }

    // Each match → the main patients reachable above it (or itself).
    const reachableFrom = (id: string): string[] => {
      const seen = new Set<string>([id]);
      const stack = [id];
      while (stack.length > 0) {
        const cur = stack.pop() as string;
        for (const p of parents.get(cur) ?? []) {
          if (!seen.has(p)) {
            seen.add(p);
            stack.push(p);
          }
        }
      }
      return [...seen];
    };
    // A patient is a main patient when it has no active anchor — or when the
    // depth cap stopped the walk before its anchors were loaded.
    const isRoot = (id: string): boolean =>
      !expanded.has(id) || (parents.get(id)?.length ?? 0) === 0;

    const rootsByMatch = new Map<string, string[]>();
    const cyclic = new Map<string, string[]>();
    for (const id of matchIds) {
      const reachable = reachableFrom(id);
      const roots = reachable.filter(isRoot);
      if (roots.length > 0) rootsByMatch.set(id, roots.sort());
      else cyclic.set(id, reachable);
    }
    if (cyclic.size > 0) {
      const candidates = await this.prisma.patient.findMany({
        where: {
          tenantId,
          deletedAt: null,
          id: { in: [...new Set([...cyclic.values()].flat())] },
        },
        select: { id: true, isFamilyMember: true, createdAt: true },
      });
      const rank = (a: (typeof candidates)[number], b: typeof a): number =>
        Number(a.isFamilyMember) - Number(b.isFamilyMember) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id);
      for (const [id, reachable] of cyclic) {
        const [pick] = candidates
          .filter((c) => reachable.includes(c.id))
          .sort(rank);
        rootsByMatch.set(id, [pick?.id ?? id]);
      }
    }

    // Main patients in first-match order, with the members that matched.
    const rootOrder: string[] = [];
    const matchedBy = new Map<string, Set<string>>();
    for (const id of matchIds) {
      for (const root of rootsByMatch.get(id) ?? [id]) {
        if (!matchedBy.has(root)) {
          matchedBy.set(root, new Set());
          rootOrder.push(root);
        }
        if (root !== id) matchedBy.get(root)?.add(id);
      }
    }
    const pageIds = rootOrder.slice((page - 1) * limit, page * limit);
    if (pageIds.length === 0) {
      return { data: [], total: rootOrder.length, page, limit };
    }

    const rows = await this.prisma.patient.findMany({
      where: { tenantId, deletedAt: null, id: { in: pageIds } },
      include: FAMILY_INCLUDE,
    });
    const groups = pageIds
      .map((id) => rows.find((r) => r.id === id))
      .filter((r): r is PatientWithFamilyLinks => r !== undefined)
      .map((r) => this.toPatientWithFamily(r));

    // Matched members not directly linked to their main patient (deep chains).
    const indirectIds = new Map<string, string[]>();
    for (const g of groups) {
      const direct = new Set((g.familyMembers ?? []).map((f) => f.member.id));
      indirectIds.set(
        g.id,
        [...(matchedBy.get(g.id) ?? [])].filter((m) => !direct.has(m)),
      );
    }
    const allIndirect = [...new Set([...indirectIds.values()].flat())];
    const indirectPeople =
      allIndirect.length > 0
        ? await this.prisma.patient.findMany({
            where: { tenantId, deletedAt: null, id: { in: allIndirect } },
            select: FAMILY_MEMBER_SELECT,
          })
        : [];

    const data: PatientWithFamily[] = groups.map((g) => ({
      ...g,
      matchedMemberIds: [...(matchedBy.get(g.id) ?? [])],
      indirectMatches: indirectPeople.filter((p) =>
        (indirectIds.get(g.id) ?? []).includes(p.id),
      ),
    }));
    return { data, total: rootOrder.length, page, limit };
  }

  /**
   * Flatten a patient loaded with {@link FAMILY_INCLUDE} into the list shape:
   * `familyMembers` from both link directions — anchor side with the stored
   * relationship, member side inverted using the anchor's gender (see
   * inverseRelationship). A relative linked in both directions is listed once.
   * @param row the patient with its `familyLinks` / `familyMemberOf`
   * @returns the patient with `familyMembers` (relations stripped)
   */
  private toPatientWithFamily(row: PatientWithFamilyLinks): PatientWithFamily {
    const { familyLinks, familyMemberOf, ...patient } = row;
    const familyMembers: FamilyMemberSummary[] = [
      ...familyLinks.map((l) =>
        summarizeFamilyPerson(l.id, l.relationship, l.member),
      ),
      ...familyMemberOf.map((l) =>
        summarizeFamilyPerson(
          l.id,
          inverseRelationship(l.relationship, l.patient.gender),
          l.patient,
        ),
      ),
    ].filter(
      (f, i, all) =>
        f.member.id !== patient.id &&
        all.findIndex((o) => o.member.id === f.member.id) === i,
    );
    return { ...patient, familyMembers };
  }

  /**
   * Aggregate patient counts for the dashboard summary cards. Scoped to the
   * caller's tenant (RLS + explicit `tenantId`) — tenant-wide like the patient
   * list; excludes soft-deleted rows. "Active" means `isActive = true`.
   * @param tenantId tenant scope (from the JWT)
   * @returns totals: all / active / male / female patients
   */
  async getStats(tenantId: string): Promise<{
    totalPatients: number;
    totalActivePatients: number;
    totalMalePatients: number;
    totalFemalePatients: number;
  }> {
    const base: Prisma.PatientWhereInput = { tenantId, deletedAt: null };

    const [
      totalPatients,
      totalActivePatients,
      totalMalePatients,
      totalFemalePatients,
    ] = await Promise.all([
      this.prisma.patient.count({ where: base }),
      this.prisma.patient.count({ where: { ...base, isActive: true } }),
      this.prisma.patient.count({ where: { ...base, gender: Gender.MALE } }),
      this.prisma.patient.count({
        where: { ...base, gender: Gender.FEMALE },
      }),
    ]);
    return {
      totalPatients,
      totalActivePatients,
      totalMalePatients,
      totalFemalePatients,
    };
  }

  /**
   * Fetch one active patient scoped to its tenant, including its active
   * (non-deleted) medical-history records.
   * @param id patient id
   * @param tenantId tenant scope
   * @throws PatientNotFoundException if missing or soft-deleted
   */
  async findById(id: string, tenantId: string): Promise<PatientWithHistory> {
    const patient = await this.prisma.patient.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: {
        medicalHistories: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
        },
        ...PatientService.PT_CATEGORY_INCLUDE,
      },
    });
    if (!patient) {
      throw new PatientNotFoundException(id);
    }
    return patient;
  }

  /**
   * The patient for the staff overview screen: everything {@link findById} returns plus how she
   * signs in to the portal (`portalLogin`, decided 2026-12-02), so staff can tell her. Kept apart
   * from `findById` so the many internal callers of that method are unchanged.
   * @param id patient id
   * @param tenantId tenant scope
   * @throws PatientNotFoundException if missing or soft-deleted
   */
  async findDetail(id: string, tenantId: string): Promise<PatientDetailResult> {
    const patient = await this.findById(id, tenantId);
    return {
      ...patient,
      portalLogin: await this.portalLoginOf(patient.personId),
    };
  }

  /**
   * How an account signs in: her login mobile, else email, else generated `PTL-` username (the same
   * order the portal login uses), or `null` when she has no account or no login yet. A STAFF
   * member's account is never described (an old patient link to a staff account must not show the
   * staff member's login). Reads platform tables only; never the password. Never throws.
   * @param personId her platform account, or `null`
   */
  private async portalLoginOf(
    personId: string | null,
  ): Promise<PatientPortalLogin | null> {
    if (!personId) {
      return null;
    }
    try {
      const [person, login] = await Promise.all([
        this.prisma.person.findUnique({
          where: { id: personId },
          select: { isStaff: true },
        }),
        this.prisma.personCredentials.findFirst({
          where: { personId, deletedAt: null },
          select: { phone: true, email: true, systemUsername: true },
        }),
      ]);
      if (!person || person.isStaff || !login) {
        return null;
      }
      if (login.phone) {
        return { identifier: login.phone, type: 'MOBILE' };
      }
      if (login.email) {
        return { identifier: login.email, type: 'EMAIL' };
      }
      if (login.systemUsername) {
        return { identifier: login.systemUsername, type: 'USERNAME' };
      }
      return null;
    } catch (e) {
      this.logger.warn(
        `Could not read the portal login of account ${personId}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /**
   * Update a patient's details. Only the provided fields are changed;
   * medical-history records are managed via their own endpoints.
   * @param id patient id
   * @param tenantId tenant scope
   * @param dto validated partial patient payload
   * @param ctx registration branch (for PT-category scoping) + acting person
   * @throws PatientNotFoundException if missing
   * @throws PatientCannotBecomeDraftException if a registered patient is sent back to `DRAFT`
   * @throws PatientMobileConflictException on a duplicate active mobile
   * @throws PatientMobileHeldByAnotherAccountException if the new mobile already belongs to
   *   another person's account (nothing is saved)
   * @throws PtCategoryNotFoundException if `ptCategoryId` isn't valid for the branch
   * @remarks A changed mobile also moves the patient's login number (identity and login together
   *   with the record, see {@link saveWithLoginNumber}) when the number is free or already
   *   belongs to her own account, and the edit is REFUSED when another person's account holds
   *   it (decided 2026-12-01); a changed email moves her login email the same way (see
   *   {@link syncIdentityEmail}) and never fails the edit.
   * @throws PatientEmailConflictException if the new email belongs to another person
   * @remarks Details are editable from any branch in the tenant, but the
   *   per-branch PT Category is owned by the patient's registration branch — a
   *   cross-branch caller's `ptCategoryId` is ignored so one branch can't
   *   overwrite another's category.
   */
  async update(
    id: string,
    tenantId: string,
    dto: UpdatePatientDto,
    ctx: PatientWriteContext = { branchId: null },
    audit?: PatientEditAudit,
  ): Promise<PatientUpdateResult> {
    const existing = await this.ensurePatient(id, tenantId);
    // A registered patient never goes back to a draft (a draft is hidden in the portal, so she would
    // lose her portal login). Refused before anything else is checked or written.
    if (
      dto.status === PatientStatus.DRAFT &&
      existing.status === PatientStatus.CREATED
    ) {
      throw new PatientCannotBecomeDraftException(id);
    }
    const patch: UpdatePatientDto = { ...dto };
    // Patient details are editable tenant-wide, but PT Category is a per-branch
    // field owned by the registration branch — never let another branch change
    // it. Same branch: the saved category sent back unchanged is kept as-is
    // without re-validation (it may since have been soft-deleted); any change is
    // validated against the active branch.
    const isOtherBranch =
      !!ctx.branchId &&
      !!existing.branchId &&
      existing.branchId !== ctx.branchId;
    if (isOtherBranch) {
      delete patch.ptCategoryId;
    } else if (
      dto.ptCategoryId !== undefined &&
      dto.ptCategoryId === existing.ptCategoryId
    ) {
      delete patch.ptCategoryId;
    } else {
      await this.validatePtCategory(tenantId, ctx.branchId, dto.ptCategoryId);
    }
    await this.assertMobileNotTakenInLab(tenantId, existing, dto.mobile);
    await this.assertEmailNotTakenByAnother(tenantId, existing, dto.email);
    const { dateOfBirth, ...rest } = patch;
    const actorId = ctx.actorId;
    // An age that is NEW or CHANGED, with no date of birth sent along, was just told:
    // turn it into a date of birth. The same age sent back unchanged (Create Order re-saves
    // the patient on every order) must NOT be converted again, or the age would restart today.
    const ageType = dto.ageType ?? existing.ageType;
    const ageJustTold =
      dto.age !== undefined &&
      dto.age !== null &&
      (dto.age !== existing.age ||
        (ageType ?? AgeType.YEARS) !== (existing.ageType ?? AgeType.YEARS));
    const birthDate: Date | null | undefined = dateOfBirth
      ? new Date(dateOfBirth)
      : ageJustTold
        ? await this.dobFromTypedAge(tenantId, dto.age, ageType)
        : dateOfBirth === undefined
          ? undefined
          : null;
    try {
      // A changed mobile also moves her login number, but only when that is safe; the result
      // says whether it moved and, if not, why. It never blocks the edit itself.
      const { updated, loginNumber } = await this.saveWithLoginNumber(
        tenantId,
        id,
        {
          ...rest,
          ...(birthDate !== undefined ? { dateOfBirth: birthDate } : {}),
          updatedBy: actorId ?? null,
        },
        existing,
        dto.mobile,
      );
      await this.syncIdentityEmail(tenantId, existing, dto.email);
      // A DRAFT completed by this edit (Register Patient): she now gets her portal login and lab
      // enrolment (decided 2026-12-02), on her existing account, never a second one. And if her
      // mobile belongs to a staff member, say so (the draft save could not give her a login yet).
      const completing =
        existing.status === PatientStatus.DRAFT &&
        dto.status === PatientStatus.CREATED;
      let loginResult = loginNumber;
      if (completing) {
        this.emitPatientCreated(tenantId, id, { ...ctx, actorId });
        const staffNotice = await this.staffNumberNoticeOnCompletion(
          existing,
          dto.mobile,
        );
        if (staffNotice) {
          loginResult = staffNotice;
        }
      }
      // Audit row of this edit (old → new); on the order's Audit Trail when it was
      // saved from that order. Fire-and-forget: never fails the edit.
      if (audit) {
        void this.recordEditAudit(tenantId, existing, updated, audit);
      }
      // Fire-and-forget: confirm the profile change to the patient. Handled by
      // ClinicalEventListener (patient_profile_update).
      void this.eventEmitter.emitAsync('patient.updated', {
        tenantId,
        branchId: ctx.branchId ?? null,
        patientId: id,
        actorId: actorId ?? null, // `{updated_by}`
      });
      return { ...updated, loginNumber: loginResult };
    } catch (e) {
      this.rethrowPatientWriteConflict(
        e,
        dto.mobile ?? '',
        dto.umId ?? null,
        dto.email ?? null,
      );
    }
  }

  /**
   * Refuse a mobile edit to a number another active (non-family) patient of this lab already
   * has, however it is written (`98765 43210`, `98765-43210`, `+9198765…`). The database
   * unique index compares the raw text, so on its own it lets those through (G4); this is the
   * same rule registration applies: the number's identity (`Person.phone`, which holds the
   * normalised number) is compared, plus the raw text as typed.
   * Does nothing when the mobile is not in the edit, did not really change, is not a valid
   * mobile, or the patient is a family member (households legitimately share a number).
   * @param tenantId tenant scope
   * @param existing the patient row as it is before the edit
   * @param newMobile the mobile in the edit payload, or `undefined` when not sent
   * @throws PatientMobileConflictException when another active patient of the lab has it
   */
  private async assertMobileNotTakenInLab(
    tenantId: string,
    existing: Patient,
    newMobile: string | undefined,
  ): Promise<void> {
    if (newMobile === undefined || existing.isFamilyMember) {
      return;
    }
    const newPhone = normalizePhone(newMobile);
    if (
      !isValidPhone(newPhone) ||
      newPhone === normalizePhone(existing.mobile)
    ) {
      return;
    }
    const holder = await this.prisma.person.findFirst({
      where: patientSidePersons({ phone: newPhone, deletedAt: null }),
      select: { id: true },
    });
    const other = await this.prisma.patient.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        isFamilyMember: false,
        id: { not: existing.id },
        OR: [
          ...(holder ? [{ personId: holder.id }] : []),
          { mobile: newMobile },
          { mobile: newPhone },
        ],
      },
      select: { id: true },
    });
    if (other) {
      throw new PatientMobileConflictException(newMobile);
    }
  }

  /**
   * Refuse an email edit to an address that belongs to ANOTHER person, however its letters
   * are cased (G7). Registration already refuses this; without the same rule on edit two
   * patients can show one email, and mail meant for one reaches the other. The check is on
   * the platform identity (`Person.email`), like registration. Does nothing when the email
   * is not in the edit, is unchanged (or only its letter case changed), or the patient is a
   * family member (a household may share an email).
   * @param tenantId tenant scope
   * @param existing the patient row as it is before the edit
   * @param newEmail the email in the edit payload, or `undefined` when not sent
   * @throws PatientEmailConflictException when another person holds the email
   */
  private async assertEmailNotTakenByAnother(
    tenantId: string,
    existing: Patient,
    newEmail: string | undefined,
  ): Promise<void> {
    void tenantId; // `persons` is platform-level: the check is global on purpose
    const email = newEmail?.trim();
    if (!email || existing.isFamilyMember) {
      return;
    }
    if (existing.email?.trim().toLowerCase() === email.toLowerCase()) {
      return;
    }
    const holder = await this.prisma.person.findFirst({
      where: patientSidePersons({
        email: { equals: email, mode: 'insensitive' },
        deletedAt: null,
      }),
      select: { id: true },
    });
    if (holder && holder.id !== existing.personId) {
      throw new PatientEmailConflictException(email);
    }
  }

  /**
   * After a patient's email is edited, carry the new address to her platform identity
   * (`Person.email`) and login (`PersonCredentials.email`), so she logs in with the email
   * she now has (G7). Same safety rules as the mobile number ({@link syncIdentityPhone});
   * otherwise only the patient row keeps the new email and nothing else changes (no error):
   * - the email really changed (not just its letter case) and she HAD an email before;
   * - the identity's email is her old email (an identity with no email is left alone);
   * - the identity is not a staff member's, and not owned by another lab;
   * - she is the only one on the identity: no other active row in this lab, no enrolment in
   *   another lab;
   * - no other identity or login holds the new address (any letter case).
   * The identity write is conditional on its current email, so two simultaneous edits
   * cannot split the identity and the login. Never throws.
   * @param tenantId tenant scope
   * @param existing the patient row as it was before the edit
   * @param newEmail the email in the edit payload, or `undefined` when not sent
   */
  private async syncIdentityEmail(
    tenantId: string,
    existing: Patient,
    newEmail: string | undefined,
  ): Promise<void> {
    const email = newEmail?.trim();
    const oldEmail = existing.email?.trim();
    if (!email || !oldEmail || !existing.personId) {
      return;
    }
    if (oldEmail.toLowerCase() === email.toLowerCase()) {
      return;
    }
    const personId = existing.personId;
    try {
      const synced = await this.prisma.withTenant(tenantId, async (tx) => {
        const person = await tx.person.findUnique({
          where: { id: personId },
          select: { email: true, ownerTenantId: true, isStaff: true },
        });
        if (
          !person ||
          person.isStaff ||
          !person.email ||
          person.email.toLowerCase() !== oldEmail.toLowerCase()
        ) {
          return false;
        }
        if (person.ownerTenantId && person.ownerTenantId !== tenantId) {
          return false;
        }
        const sameEmail = { equals: email, mode: 'insensitive' as const };
        const [otherLabs, otherRows, heldByPerson, heldByLogin] =
          await Promise.all([
            tx.personTenantEnrollment.count({
              where: { personId, tenantId: { not: tenantId }, deletedAt: null },
            }),
            tx.patient.count({
              where: {
                personId,
                tenantId,
                deletedAt: null,
                id: { not: existing.id },
              },
            }),
            tx.person.findFirst({
              where: patientSidePersons({
                email: sameEmail,
                id: { not: personId },
              }),
              select: { id: true },
            }),
            tx.personCredentials.findFirst({
              where: {
                email: sameEmail,
                personId: { not: personId },
                accountKind: AccountKind.PATIENT,
              },
              select: { id: true },
            }),
          ]);
        if (otherLabs > 0 || otherRows > 0 || heldByPerson || heldByLogin) {
          return false;
        }
        const stored = person.email;
        const moved = await tx.person.updateMany({
          where: { id: personId, email: stored },
          data: { email },
        });
        if (moved.count === 0) {
          return false;
        }
        await tx.personCredentials.updateMany({
          where: { personId, email: stored },
          data: { email },
        });
        return true;
      });
      if (synced) {
        this.logger.log(
          `Patient ${existing.id}: login email moved to the new email (person ${personId})`,
        );
      }
    } catch (e) {
      this.logger.warn(
        `Patient ${existing.id} email saved, but her login email was not updated: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * Save a patient edit and, when her mobile changed, carry the new number to her platform
   * identity (`Person.phone`) and her login (`PersonCredentials.phone`), so she signs in with the
   * number she now has.
   *
   * The record, the identity and the login are written in ONE transaction while her account is
   * locked, and her record is re-read INSIDE the lock. So two edits at the same moment cannot
   * interleave: the second waits, then moves the number from what the first one saved. (Before,
   * the record and the identity were separate steps and could end up on different numbers.)
   *
   * FIRST, before anything is written, the edit is REFUSED (409, nothing saved) when another
   * person's account (identity or login, deleted ones included) already holds the new number; a
   * number her OWN account holds is fine (decided 2026-12-01). Then the login number follows the
   * edit only when ALL of these hold; otherwise only her patient record keeps the new number,
   * nothing else changes, and the result says why:
   * - the mobile really changed (Create Order re-saves the patient on every order, so an unchanged
   *   number is ignored), the new number is a valid mobile, and she has a platform identity;
   * - the identity is not a staff member's and still holds her old number;
   * - no other record of THIS lab shares the identity;
   * - no other identity or login holds the new number (only a FAMILY member can get this far with a
   *   held number; for anyone else the edit was refused above) and nobody took it in the very
   *   same instant (the unique columns decide).
   * Being registered in several labs does not block it (decided 2026-11-30), and neither does a
   * different first name on her other records (decided 2026-11-30): if two people share one
   * account, the first edit moves the shared login and the other person signs in with the new
   * number too. Each lab's own record changes only when that lab edits it.
   * The identity step never blocks the edit: if it cannot be done the edit is still saved.
   * @param tenantId tenant scope
   * @param id the patient being edited
   * @param data the validated fields to save
   * @param existing the patient row as it was before the edit
   * @param newMobile the mobile in the edit payload, or `undefined` when not sent
   * @returns the saved patient and what happened to her login number
   */
  private async saveWithLoginNumber(
    tenantId: string,
    id: string,
    data: Prisma.PatientUncheckedUpdateInput,
    existing: Patient,
    newMobile: string | undefined,
  ): Promise<{ updated: Patient; loginNumber: LoginNumberOutcome }> {
    const personId = existing.personId;
    const newPhone = normalizePhone(newMobile);
    const applies =
      newMobile !== undefined &&
      !!personId &&
      newPhone !== normalizePhone(existing.mobile) &&
      isValidPhone(newPhone);
    if (!applies || !personId) {
      const updated = await this.prisma.patient.update({ where: { id }, data });
      return { updated, loginNumber: { status: 'not_applicable' } };
    }

    return this.prisma.withTenant(tenantId, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "persons" WHERE "id" = ${personId} FOR UPDATE`;
      const fresh = await tx.patient.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { mobile: true },
      });
      const freshOld = normalizePhone(fresh?.mobile ?? existing.mobile);
      const numberHeld =
        newPhone !== freshOld &&
        (await this.isNumberHeldByAnotherAccount(tx, personId, newPhone));
      if (numberHeld && !existing.isFamilyMember) {
        // Refuse BEFORE anything is written: another person's number never lands on this record.
        // (A family member is exempt: a household may share one number; her login just stays.)
        throw new PatientMobileHeldByAnotherAccountException(
          newMobile ?? newPhone,
        );
      }
      const updated = await tx.patient.update({ where: { id }, data });
      if (newPhone === freshOld) {
        // another edit saved this very number a moment ago: nothing to move
        return { updated, loginNumber: { status: 'not_applicable' } };
      }
      const loginNumber = await this.moveLoginNumber(tx, {
        tenantId,
        patientId: id,
        personId,
        oldPhone: freshOld,
        newPhone,
        numberHeld,
        isFamilyMember: existing.isFamilyMember,
      });
      return { updated, loginNumber };
    });
  }

  /**
   * Does ANOTHER PATIENT account already hold this number? Checked inside the transaction of
   * {@link saveWithLoginNumber} (her account is already locked): the identity phone (`persons`,
   * deleted ones included) and the login phone (`person_credentials`) of every PATIENT-side
   * account EXCEPT her own. So another lab's patient's number and a deleted patient account's
   * number count, while a number her own account already holds does not (decided 2026-12-01).
   * A staff member holding the same number is no holder: phone is unique per account type
   * (decided 2026-12-03). A holder is found in ANY spelling that ends with the 10 digits
   * (`+91…`, `91…`, `0…`): older rows were stored that way (F2).
   * @param tx the open tenant transaction
   * @param personId her platform identity (her own account is never a holder)
   * @param newPhone the new number, normalised to 10 digits
   * @returns `true` when another account holds it
   */
  private async isNumberHeldByAnotherAccount(
    tx: Prisma.TransactionClient,
    personId: string,
    newPhone: string,
  ): Promise<boolean> {
    // `endsWith`, not equality: older rows hold the number with a country code or a leading zero
    // (`+91XXXXXXXXXX`, `91XXXXXXXXXX`, `0XXXXXXXXXX`), and those are the same number (F2).
    const [heldByPerson, heldByLogin] = await Promise.all([
      tx.person.findFirst({
        where: patientSidePersons({
          phone: { endsWith: newPhone },
          id: { not: personId },
        }),
        select: { id: true },
      }),
      tx.personCredentials.findFirst({
        where: {
          phone: { endsWith: newPhone },
          personId: { not: personId },
          accountKind: AccountKind.PATIENT,
        },
        select: { id: true },
      }),
    ]);
    return !!heldByPerson || !!heldByLogin;
  }

  /**
   * The identity + login half of {@link saveWithLoginNumber}, inside its transaction (her account
   * is already locked). Checks every condition; on any failure the identity and login are left
   * exactly as they were and the reason is returned. The two writes sit behind a savepoint, so a
   * failure there (a number taken at the very same instant) cannot lose the patient edit. For a
   * normal patient a number held by another account was already refused before the save (see
   * {@link isNumberHeldByAnotherAccount}); if another account takes it in the very same instant
   * (a unique-column failure here) the whole transaction is rolled back with the same refusal.
   * Only a FAMILY member reaches here with a held number (`numberHeld`, or taken in that
   * instant): she keeps her record's number and her login stays (`NUMBER_IN_USE`).
   */
  private async moveLoginNumber(
    tx: Prisma.TransactionClient,
    a: {
      tenantId: string;
      patientId: string;
      personId: string;
      oldPhone: string;
      newPhone: string;
      numberHeld: boolean;
      isFamilyMember: boolean;
    },
  ): Promise<LoginNumberOutcome> {
    const blocked = (reason: LoginNumberBlockReason): LoginNumberOutcome => ({
      status: 'blocked',
      reason,
    });
    const person = await tx.person.findUnique({
      where: { id: a.personId },
      select: { phone: true, isStaff: true },
    });
    if (!person) {
      return blocked('ACCOUNT_NOT_IN_SYNC');
    }
    if (person.isStaff) {
      return blocked('STAFF_ACCOUNT');
    }
    if (person.phone === a.newPhone) {
      // Her own account already holds the new number (the record had drifted away from it and
      // staff put it back): nothing to move, and saying "login not changed" would be wrong.
      return { status: 'not_applicable' };
    }
    if (person.phone !== a.oldPhone) {
      return blocked('ACCOUNT_NOT_IN_SYNC');
    }
    const otherRows = await tx.patient.count({
      where: {
        personId: a.personId,
        tenantId: a.tenantId,
        deletedAt: null,
        id: { not: a.patientId },
      },
    });
    if (otherRows > 0) {
      return blocked('ANOTHER_RECORD_IN_THIS_LAB');
    }
    if (a.numberHeld) {
      return blocked('NUMBER_IN_USE');
    }
    await tx.$executeRawUnsafe('SAVEPOINT login_number_move');
    try {
      // Only if the identity STILL holds the old number: a simultaneous change that got here
      // first already moved it, and overwriting that would leave the identity and the login on
      // different numbers.
      const moved = await tx.person.updateMany({
        where: { id: a.personId, phone: a.oldPhone },
        data: { phone: a.newPhone },
      });
      if (moved.count === 0) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT login_number_move');
        return blocked('ACCOUNT_NOT_IN_SYNC');
      }
      await tx.personCredentials.updateMany({
        where: { personId: a.personId, phone: a.oldPhone },
        data: { phone: a.newPhone },
      });
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT login_number_move');
      this.logger.log(
        `Patient ${a.patientId}: her login number moved to the new mobile (person ${a.personId})`,
      );
      return { status: 'moved' };
    } catch (e) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT login_number_move');
      if (this.isUniqueViolation(e) && !a.isFamilyMember) {
        // Another person's account took this number in the very same instant (it passed the
        // check just before and committed first). The rule is the same as the up-front refusal:
        // throw, so the WHOLE transaction (the patient record too) rolls back and nothing of this
        // edit is saved. (A family member may share a number, so she keeps the old behaviour.)
        this.logger.warn(
          `Patient ${a.patientId} mobile edit refused: another account took the number at the same moment`,
        );
        throw new PatientMobileHeldByAnotherAccountException(a.newPhone);
      }
      this.logger.warn(
        `Patient ${a.patientId} mobile saved, but her login number was not updated: ${e instanceof Error ? e.message : String(e)}`,
      );
      return blocked(
        this.isUniqueViolation(e) ? 'NUMBER_IN_USE' : 'SYNC_FAILED',
      );
    }
  }

  /**
   * Read a patient's notification opt-out preferences (the channels they've opted
   * out of globally and per-feature). Absent = opted into everything.
   * @throws PatientNotFoundException if missing
   */
  async getNotificationPreferences(
    id: string,
    tenantId: string,
  ): Promise<PatientNotificationPreferencesView> {
    const patient = await this.ensurePatient(id, tenantId);
    return {
      patientId: id,
      ...this.normalizeOptOut(patient.notificationOptOut),
    };
  }

  /**
   * Replace a patient's notification opt-out preferences. Unknown feature keys and
   * non-deliverable channels are sanitised out; empty results clear the field
   * (NULL = opted into everything). Read by `NotificationEnablementService` to gate
   * automatic notifications.
   * @throws PatientNotFoundException if missing
   */
  async updateNotificationPreferences(
    id: string,
    tenantId: string,
    dto: UpdatePatientNotificationPreferencesDto,
    actorId?: string,
  ): Promise<PatientNotificationPreferencesView> {
    await this.ensurePatient(id, tenantId);
    const channels = this.sanitizeChannels(dto.optOutChannels);
    const features = this.sanitizeFeatureMap(dto.optOutFeatures);
    const hasAny = channels.length > 0 || Object.keys(features).length > 0;
    const optOut: Prisma.InputJsonValue = {
      ...(channels.length > 0 && { channels }),
      ...(Object.keys(features).length > 0 && { features }),
    };
    await this.prisma.patient.update({
      where: { id },
      data: {
        notificationOptOut: hasAny ? optOut : Prisma.JsonNull,
        updatedBy: actorId ?? null,
      },
    });
    return {
      patientId: id,
      optOutChannels: channels,
      optOutFeatures: features,
    };
  }

  /** Normalise a stored opt-out JSON value into the API view shape. */
  private normalizeOptOut(
    raw: Prisma.JsonValue | null,
  ): Omit<PatientNotificationPreferencesView, 'patientId'> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { optOutChannels: [], optOutFeatures: {} };
    }
    const obj = raw as {
      channels?: unknown;
      features?: Record<string, unknown>;
    };
    return {
      optOutChannels: this.sanitizeChannels(obj.channels),
      optOutFeatures: this.sanitizeFeatureMap(obj.features),
    };
  }

  /** Keep only valid deliverable channels (Email/SMS/WhatsApp), de-duplicated. */
  private sanitizeChannels(candidates: unknown): MessagingChannel[] {
    const deliverable: MessagingChannel[] = [
      MessagingChannel.EMAIL,
      MessagingChannel.SMS,
      MessagingChannel.WHATSAPP,
    ];
    if (!Array.isArray(candidates)) return [];
    const out = new Set<MessagingChannel>();
    for (const c of candidates) {
      if (typeof c === 'string' && (deliverable as string[]).includes(c)) {
        out.add(c as MessagingChannel);
      }
    }
    return [...out];
  }

  /** Keep only known FEATURE_TYPES keys mapped to valid deliverable channels. */
  private sanitizeFeatureMap(raw: unknown): Record<string, MessagingChannel[]> {
    const out: Record<string, MessagingChannel[]> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [feature, channels] of Object.entries(
      raw as Record<string, unknown>,
    )) {
      if (!FEATURE_TYPE_VALUES.includes(feature)) continue;
      const clean = this.sanitizeChannels(channels);
      if (clean.length > 0) out[feature] = clean;
    }
    return out;
  }

  /**
   * Soft-delete a patient and cascade the soft-delete to its medical-history
   * records, atomically.
   * @param id patient id
   * @param tenantId tenant scope
   * @param activeBranchId the caller's active branch (`null` = tenant-level)
   * @throws PatientNotFoundException if missing
   * @throws PatientOtherBranchException if registered at a different branch
   */
  async remove(
    id: string,
    tenantId: string,
    activeBranchId: string | null = null,
  ): Promise<Patient> {
    const existing = await this.ensurePatient(id, tenantId);
    this.assertEditableFromBranch(existing, activeBranchId);
    const now = new Date();
    return this.prisma.withTenant(tenantId, async (tx) => {
      await tx.medicalHistory.updateMany({
        where: { patientId: id, tenantId, deletedAt: null },
        data: { deletedAt: now },
      });
      // Unlink the patient's family on both sides: an active link to a deleted
      // anchor would otherwise keep its members out of family-aware search.
      await tx.patientFamilyLink.updateMany({
        where: {
          tenantId,
          deletedAt: null,
          OR: [{ patientId: id }, { memberId: id }],
        },
        data: { deletedAt: now },
      });
      return tx.patient.update({
        where: { id },
        data: { deletedAt: now },
      });
    });
  }

  // ── Medical history ─────────────────────────────────────────────────────────

  /**
   * Add a medical-history record to a patient. The medical history inherits the
   * patient's registration branch.
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @param dto validated medical-history payload
   * @param actorId acting person id (from the JWT)
   * @throws PatientNotFoundException if the patient is missing
   */
  async addMedicalHistory(
    tenantId: string,
    patientId: string,
    dto: MedicalHistoryDto,
    actorId?: string,
  ): Promise<MedicalHistory> {
    const patient = await this.ensurePatient(patientId, tenantId);
    return this.prisma.medicalHistory.create({
      data: {
        ...this.buildMedicalWriteData(dto),
        tenantId,
        branchId: patient.branchId,
        patientId,
        createdBy: actorId ?? null,
        updatedBy: actorId ?? null,
      },
    });
  }

  /**
   * Normalise a medical-history DTO into Prisma write data: cast `richHistory`
   * to a JSON input value and, when it is present, derive the flat
   * boolean/symptom summary columns from it (see {@link deriveFlatFlags}) so any
   * legacy consumer of the flat fields stays in sync. `richHistory` is the
   * source of truth for display; the flat columns are a compatibility layer.
   * @param dto the (partial) medical-history payload
   * @returns Prisma write data without tenant/branch/patient/actor context
   */
  private buildMedicalWriteData(dto: MedicalHistoryDto) {
    const { richHistory, ...flat } = dto;
    if (richHistory === undefined) {
      return flat;
    }
    return {
      ...flat,
      ...this.deriveFlatFlags(richHistory),
      richHistory: richHistory as unknown as Prisma.InputJsonValue,
    };
  }

  /**
   * Derive the flat boolean/symptom summary columns from the rich history so the
   * legacy flat fields remain a faithful (best-effort) summary. Condition,
   * allergy and smoking/alcohol matches are fuzzy (substring) because the rich
   * UI offers more options than the flat booleans capture; unmatched rich
   * entries simply live only in `richHistory`.
   * @param rich the rich, display-oriented history
   * @returns a partial of the flat boolean columns
   */
  private deriveFlatFlags(rich: RichMedicalHistoryDto) {
    const entries = rich.entries ?? {};
    const values = (cat: string, field: string): string[] =>
      (entries[cat] ?? []).map((e) => (e[field] ?? '').toLowerCase());
    const conditions = values('medical', 'condition');
    const allergies = values('allergy', 'type');
    const smoking = values('smoking', 'status');
    const alcohol = values('alcohol', 'status');
    return {
      hasDiabetes: conditions.some((c) => c.includes('diabet')),
      hasHypertension: conditions.some((c) => c.includes('hypertension')),
      hasCardiacDisease: conditions.some(
        (c) => c.includes('heart') || c.includes('cardiac'),
      ),
      hasThyroidDisease: conditions.some((c) => c.includes('thyroid')),
      hasKidneyDisease: conditions.some(
        (c) => c.includes('kidney') || c.includes('ckd'),
      ),
      hasLatexAllergy: allergies.some((a) => a.includes('latex')),
      hasFoodAllergy: allergies.some((a) => a.includes('food')),
      hasDrugAllergy: allergies.some((a) => a.includes('drug')),
      isCurrentSmoker: smoking.some((s) => s.includes('current')),
      isFormerSmoker: smoking.some((s) => s.includes('former')),
      isCurrentAlcoholic: alcohol.some((s) => s.includes('current')),
      isFormerAlcoholic: alcohol.some((s) => s.includes('former')),
      ...this.deriveSymptomFlags(rich.symptoms),
    };
  }

  /**
   * Derive the flat symptom columns from the rich symptoms checklist. When
   * `symptoms` is omitted (the Registration Create pages never send it —
   * symptoms there are per-visit, not patient history) no symptom column is
   * returned, so an update leaves the stored values untouched and a create
   * falls back to the column defaults (`false`).
   * @param list the selected symptom labels, or undefined when not provided
   * @returns a partial of the flat symptom columns (empty when omitted)
   */
  private deriveSymptomFlags(list: string[] | undefined) {
    if (list === undefined) return {};
    const symptoms = new Set(list);
    return {
      hasCough: symptoms.has('Cough'),
      hasFever: symptoms.has('Fever'),
      hasShortnessOfBreath: symptoms.has('Shortness of Breath'),
      hasChestPain: symptoms.has('Chest Pain'),
      hasAbdominalPain: symptoms.has('Abdominal Pain'),
      hasHeadache: symptoms.has('Headache'),
      hasVomiting: symptoms.has('Vomiting'),
      hasDiarrhea: symptoms.has('Diarrhea'),
      hasFatigue: symptoms.has('Fatigue'),
      hasWeightLoss: symptoms.has('Weight Loss'),
      hasBodyPains: symptoms.has('Body Pains'),
      hasDizziness: symptoms.has('Dizziness'),
    };
  }

  /**
   * List a patient's active medical-history records (most recent first).
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @throws PatientNotFoundException if the patient is missing
   */
  async findMedicalHistories(
    tenantId: string,
    patientId: string,
  ): Promise<MedicalHistory[]> {
    await this.ensurePatient(patientId, tenantId);
    return this.prisma.medicalHistory.findMany({
      where: { patientId, tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Fetch one active medical-history record for a patient.
   * @param id medical-history id
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @throws MedicalHistoryNotFoundException if missing
   */
  async findMedicalHistoryById(
    id: string,
    tenantId: string,
    patientId: string,
  ): Promise<MedicalHistory> {
    const record = await this.prisma.medicalHistory.findFirst({
      where: { id, patientId, tenantId, deletedAt: null },
    });
    if (!record) {
      throw new MedicalHistoryNotFoundException(id);
    }
    return record;
  }

  /**
   * Update a patient's medical-history record. Only provided fields change.
   * @param id medical-history id
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @param dto validated partial payload
   * @param actorId acting person id (from the JWT)
   * @throws MedicalHistoryNotFoundException if missing
   */
  async updateMedicalHistory(
    id: string,
    tenantId: string,
    patientId: string,
    dto: UpdateMedicalHistoryDto,
    actorId?: string,
  ): Promise<MedicalHistory> {
    const existing = await this.findMedicalHistoryById(id, tenantId, patientId);
    /* `richHistory` replaces the stored JSON wholesale. When the caller omits
       `symptoms` (the Registration Create pages), carry the stored symptoms
       forward so they are not wiped; an explicit array (even `[]`, from the
       Patient Details editor) still replaces them. */
    let data: MedicalHistoryDto = dto;
    if (dto.richHistory && dto.richHistory.symptoms === undefined) {
      const stored = this.storedSymptoms(existing.richHistory);
      if (stored) {
        data = {
          ...dto,
          richHistory: { ...dto.richHistory, symptoms: stored },
        };
      }
    }
    return this.prisma.medicalHistory.update({
      where: { id },
      data: { ...this.buildMedicalWriteData(data), updatedBy: actorId ?? null },
    });
  }

  /**
   * Read the symptoms checklist out of a stored `richHistory` JSON value.
   * @param rich the persisted `richHistory` column
   * @returns the stored symptom labels, or undefined when none are stored
   */
  private storedSymptoms(rich: Prisma.JsonValue | null): string[] | undefined {
    if (!rich || typeof rich !== 'object' || Array.isArray(rich)) {
      return undefined;
    }
    const symptoms = rich.symptoms;
    return Array.isArray(symptoms) &&
      symptoms.every((x): x is string => typeof x === 'string')
      ? symptoms
      : undefined;
  }

  /**
   * Soft-delete a patient's medical-history record.
   * @param id medical-history id
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @throws MedicalHistoryNotFoundException if missing
   */
  async removeMedicalHistory(
    id: string,
    tenantId: string,
    patientId: string,
  ): Promise<MedicalHistory> {
    await this.findMedicalHistoryById(id, tenantId, patientId);
    return this.prisma.medicalHistory.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  // ── Documents & consent ───────────────────────────────────────────────────────

  /**
   * Add a document / consent record to a patient. An UPLOADED row stores only
   * the `documentUrl` (e.g. an AWS S3 link) — never the file bytes; a consent
   * form CREATED in the app (Consent tab › "Add Form") stores its sanitized
   * `contentHtml` instead (+ optional `validUpto` / source template). The record
   * inherits the patient's registration branch; tenant/patient come from the
   * request context.
   * @param tenantId tenant scope (from the JWT)
   * @param patientId owning patient
   * @param dto validated payload
   * @param actorId acting person id (from the JWT)
   * @returns the created PatientDocument record
   * @throws PatientNotFoundException if the patient doesn't belong to the tenant
   * @throws PatientDocumentSourceException unless exactly one of
   *   `documentUrl` / `contentHtml` is sent
   * @throws PatientDocumentConsentFieldsException for consent-only fields on a
   *   non-CONSENT row
   * @throws PatientConsentContentEmptyException if `contentHtml` shows no text
   * @throws ConsentFormTemplateNotFoundException for an unknown template id
   */
  async addPatientDocument(
    tenantId: string,
    patientId: string,
    dto: CreatePatientDocumentDto,
    actorId?: string,
  ): Promise<PatientDocumentWithPatientName> {
    const patient = await this.ensurePatient(patientId, tenantId);
    this.assertNewDocumentSource(dto);
    if (dto.consentFormTemplateId) {
      await this.assertConsentFormTemplate(tenantId, dto.consentFormTemplateId);
    }
    const created = await this.prisma.patientDocument.create({
      data: {
        category: dto.category,
        name: dto.name,
        type: dto.type,
        documentDate: new Date(dto.documentDate),
        documentUrl: dto.documentUrl ?? null,
        contentHtml: dto.contentHtml ?? null,
        validUpto: dto.validUpto ? new Date(dto.validUpto) : null,
        consentFormTemplateId: dto.consentFormTemplateId ?? null,
        tenantId,
        branchId: patient.branchId,
        patientId,
        createdBy: actorId ?? null,
        updatedBy: actorId ?? null,
      },
    });
    return this.withPatientName(created, patient);
  }

  /**
   * List a patient's active document / consent records (most recent first),
   * optionally filtered to a single category.
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @param category optional category filter (DOCUMENT / CONSENT)
   * @throws PatientNotFoundException if the patient is missing
   */
  async findPatientDocuments(
    tenantId: string,
    patientId: string,
    category?: PatientDocumentCategory,
  ): Promise<PatientDocumentWithPatientName[]> {
    const patient = await this.ensurePatient(patientId, tenantId);
    const records = await this.prisma.patientDocument.findMany({
      where: { patientId, tenantId, deletedAt: null, category },
      orderBy: { documentDate: 'desc' },
    });
    return records.map((record) => this.withPatientName(record, patient));
  }

  /**
   * Fetch one active document / consent record for a patient.
   * @param id document id
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @throws PatientDocumentNotFoundException if missing
   */
  async findPatientDocumentById(
    id: string,
    tenantId: string,
    patientId: string,
  ): Promise<PatientDocumentWithPatientName> {
    const record = await this.prisma.patientDocument.findFirst({
      where: { id, patientId, tenantId, deletedAt: null },
      include: { patient: true },
    });
    if (!record) {
      throw new PatientDocumentNotFoundException(id);
    }
    const { patient, ...document } = record;
    return this.withPatientName(document, patient);
  }

  /**
   * Update a patient's document / consent record. Only provided fields change.
   * @param id document id
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @param dto validated partial payload
   * @param actorId acting person id (from the JWT)
   * @throws PatientDocumentNotFoundException if missing
   * @throws PatientDocumentKindChangeException if the update would switch the
   *   row between an uploaded file and a created consent form
   * @throws PatientDocumentConsentFieldsException / PatientConsentContentEmptyException
   */
  async updatePatientDocument(
    id: string,
    tenantId: string,
    patientId: string,
    dto: UpdatePatientDocumentDto,
    actorId?: string,
  ): Promise<PatientDocumentWithPatientName> {
    const existing = await this.findPatientDocumentById(
      id,
      tenantId,
      patientId,
    );
    this.assertDocumentUpdateKeepsKind(existing, dto);
    if (dto.consentFormTemplateId) {
      await this.assertConsentFormTemplate(tenantId, dto.consentFormTemplateId);
    }
    const updated = await this.prisma.patientDocument.update({
      where: { id },
      data: {
        category: dto.category,
        name: dto.name,
        type: dto.type,
        documentDate: dto.documentDate ? new Date(dto.documentDate) : undefined,
        documentUrl: dto.documentUrl,
        contentHtml: dto.contentHtml,
        // undefined = leave as is; null = clear.
        validUpto:
          dto.validUpto === undefined
            ? undefined
            : dto.validUpto
              ? new Date(dto.validUpto)
              : null,
        consentFormTemplateId: dto.consentFormTemplateId,
        updatedBy: actorId ?? null,
      },
    });
    return { ...updated, patientName: existing.patientName };
  }

  /**
   * A new document row carries exactly one source — an uploaded file URL or
   * consent content written in the app — and the consent-only fields only on a
   * CONSENT row. Created content must show some text.
   */
  private assertNewDocumentSource(dto: CreatePatientDocumentDto): void {
    const hasUrl = dto.documentUrl != null;
    const hasContent = dto.contentHtml != null;
    if (hasUrl && hasContent) throw new PatientDocumentSourceException('both');
    if (!hasUrl && !hasContent) {
      throw new PatientDocumentSourceException('missing');
    }
    if (
      dto.category !== PatientDocumentCategory.CONSENT &&
      (hasContent || dto.validUpto || dto.consentFormTemplateId)
    ) {
      throw new PatientDocumentConsentFieldsException();
    }
    if (hasContent && !hasVisibleRichText(dto.contentHtml)) {
      throw new PatientConsentContentEmptyException();
    }
  }

  /**
   * An update keeps the row's kind: a created consent form (it has
   * `contentHtml`) stays a CONSENT row and takes no file URL; an uploaded row
   * takes no content. Consent-only fields need the (resulting) CONSENT category.
   */
  private assertDocumentUpdateKeepsKind(
    existing: PatientDocument,
    dto: UpdatePatientDocumentDto,
  ): void {
    const isCreated = existing.contentHtml !== null;
    if (isCreated && dto.documentUrl !== undefined) {
      throw new PatientDocumentKindChangeException(existing.id, 'CREATED');
    }
    if (!isCreated && dto.contentHtml !== undefined) {
      throw new PatientDocumentKindChangeException(existing.id, 'UPLOADED');
    }
    const category = dto.category ?? existing.category;
    if (
      category !== PatientDocumentCategory.CONSENT &&
      (isCreated || dto.validUpto || dto.consentFormTemplateId)
    ) {
      throw new PatientDocumentConsentFieldsException();
    }
    if (dto.contentHtml !== undefined && !hasVisibleRichText(dto.contentHtml)) {
      throw new PatientConsentContentEmptyException();
    }
  }

  /**
   * Assert a consent form template exists (not deleted) in the tenant — the
   * optional "started from" link on a created consent form.
   * @throws ConsentFormTemplateNotFoundException
   */
  private async assertConsentFormTemplate(
    tenantId: string,
    templateId: string,
  ): Promise<void> {
    const template = await this.prisma.consentFormTemplate.findFirst({
      where: { id: templateId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!template) throw new ConsentFormTemplateNotFoundException(templateId);
  }

  /**
   * Soft-delete a patient's document / consent record.
   * @param id document id
   * @param tenantId tenant scope
   * @param patientId owning patient
   * @throws PatientDocumentNotFoundException if missing
   */
  async removePatientDocument(
    id: string,
    tenantId: string,
    patientId: string,
  ): Promise<PatientDocument> {
    await this.findPatientDocumentById(id, tenantId, patientId);
    return this.prisma.patientDocument.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /**
   * Bulk-create patient document rows using a caller-supplied transaction
   * client, so the write commits atomically with whatever the caller is doing
   * (e.g. `OrderService.create` persisting prescription uploads against the
   * order's patient — CLAUDE.md rule #3, `*InTx` cross-module convention). The
   * caller owns the `withTenant` scope; this method must not open its own.
   * @param tx active tenant-scoped transaction client (from `withTenant`)
   * @param params tenant/branch/patient context + the documents to create
   */
  async createPatientDocumentsInTx(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      branchId: string | null;
      patientId: string;
      actorId?: string | null;
      docs: Array<{
        name: string;
        documentUrl: string;
        category?: PatientDocumentCategory;
        type?: string;
        documentDate?: Date;
      }>;
    },
  ): Promise<void> {
    const { tenantId, branchId, patientId, actorId, docs } = params;
    if (docs.length === 0) {
      return;
    }
    await tx.patientDocument.createMany({
      data: docs.map((doc) => ({
        category: doc.category ?? PatientDocumentCategory.DOCUMENT,
        name: doc.name,
        type: doc.type ?? 'Prescription',
        documentDate: doc.documentDate ?? new Date(),
        documentUrl: doc.documentUrl,
        tenantId,
        branchId,
        patientId,
        createdBy: actorId ?? null,
        updatedBy: actorId ?? null,
      })),
    });
  }

  // ── Lab documents (aggregated, read-only) ─────────────────────────────────────

  /**
   * List every lab attachment (technician-uploaded files and analyzer/LIS
   * histogram images) belonging to a patient, gathered across all of the
   * patient's orders. Read-only aggregation over `LabReportAttachment` — the
   * source of truth stays in the Technician Reporting / EMI flows; nothing is
   * copied. Tenant-scoped (defence in depth on top of RLS).
   * @param tenantId tenant scope (from the JWT)
   * @param patientId owning patient
   * @returns flat rows for the patient page's Lab panel (newest first)
   * @throws PatientNotFoundException if the patient doesn't belong to the tenant
   */
  async findPatientLabDocuments(
    tenantId: string,
    patientId: string,
  ): Promise<PatientLabDocument[]> {
    await this.ensurePatient(patientId, tenantId);
    const rows = await this.prisma.labReportAttachment.findMany({
      where: {
        tenantId,
        deletedAt: null,
        labReport: {
          deletedAt: null,
          orderItem: { order: { patientId, tenantId } },
        },
      },
      include: {
        labReport: {
          select: {
            orderItem: {
              select: {
                direct: true,
                order: { select: { orderCode: true } },
                branchLabTest: {
                  select: { testDisplayName: true, testName: true },
                },
                branchLabPanel: { select: { panelName: true } },
              },
            },
          },
        },
      },
      orderBy: { uploadedAt: 'desc' },
    });
    return rows.map((row) => {
      const orderItem = row.labReport.orderItem;
      const testName =
        orderItem.branchLabTest?.testDisplayName ??
        orderItem.branchLabTest?.testName ??
        orderItem.branchLabPanel?.panelName ??
        orderItem.direct ??
        null;
      return {
        id: row.id,
        kind: row.kind,
        fileUrl: row.fileUrl,
        fileName: row.fileName,
        notes: row.notes,
        orderCode: orderItem.order.orderCode,
        testName,
        source: this.deriveLabDocumentSource(row.notes),
        uploadedAt: row.uploadedAt,
      };
    });
  }

  /**
   * Best-effort label for where a lab attachment came from. EMI/LIS histogram
   * rows are written with a `"… histogram"` note (see `EmiService.saveHistograms`);
   * everything else is a human technician upload.
   */
  private deriveLabDocumentSource(notes: string | null): 'LIS' | 'Technician' {
    return notes?.toLowerCase().includes('histogram') ? 'LIS' : 'Technician';
  }

  // ── Family members ──────────────────────────────────────────────────────────

  /**
   * Add a family member to an anchor patient. Creates a new, independent
   * `Patient` (only name/age/mobile/relationship/umId — the anchor's data is
   * never copied) and links it to the anchor via a `PatientFamilyLink`, both in
   * one transaction. The new member inherits the anchor's registration branch.
   * @param tenantId tenant scope (from the JWT)
   * @param patientId anchor patient the member is linked to
   * @param dto validated family-member payload (FE-supplied UMID)
   * @param ctx registration branch + acting person from the JWT
   * @returns the created link together with the new member patient. The same request
   *   repeated within 30 seconds (a double submit) returns the member it already
   *   created instead of adding a second one.
   * @throws PatientNotFoundException if the anchor patient is missing
   * @throws PatientMobileConflictException if the member's mobile is already used
   *   by an active patient in this tenant
   */
  async addFamilyMember(
    tenantId: string,
    patientId: string,
    dto: CreateFamilyMemberDto,
    ctx: PatientWriteContext,
  ): Promise<FamilyMemberResult> {
    const anchor = await this.ensurePatient(patientId, tenantId);
    // The member's age is in years; save the date of birth it implies (today minus the age).
    const birthDate = await this.dobFromTypedAge(tenantId, dto.age, null);
    let created: {
      link: PatientFamilyLink;
      member: Patient;
      repeated?: boolean;
    };
    try {
      created = await this.prisma.withTenant(tenantId, async (tx) => {
        // Serialise Add Family Member for this head: updating her row holds its row
        // lock until this transaction ends, so a second identical request waits here
        // and then sees the member the first one saved.
        await tx.patient.updateMany({
          where: { id: patientId, tenantId },
          data: { updatedAt: new Date() },
        });
        const repeat = await tx.patientFamilyLink.findFirst({
          where: {
            tenantId,
            patientId,
            deletedAt: null,
            relationship: dto.relationship,
            createdAt: {
              gte: new Date(Date.now() - FAMILY_MEMBER_DUPLICATE_WINDOW_MS),
            },
            member: {
              deletedAt: null,
              mobile: dto.mobile,
              firstName: { equals: dto.name, mode: 'insensitive' },
            },
          },
          include: { member: true },
        });
        if (repeat) {
          const { member: existingMember, ...existingLink } = repeat;
          return { link: existingLink, member: existingMember, repeated: true };
        }
        const member = await tx.patient.create({
          data: {
            firstName: dto.name,
            age: dto.age ?? null,
            dateOfBirth: birthDate,
            mobile: dto.mobile,
            relationship: dto.relationship,
            umId: dto.umId ?? null,
            tenantId,
            branchId: anchor.branchId,
            // Flags this patient as a family member so it's exempt from the
            // per-tenant active-mobile unique index — households share a mobile,
            // so reusing the anchor's number must not raise a P2002.
            isFamilyMember: true,
            createdBy: ctx.actorId ?? null,
            updatedBy: ctx.actorId ?? null,
          },
        });
        const link = await tx.patientFamilyLink.create({
          data: {
            tenantId,
            branchId: anchor.branchId,
            patientId,
            memberId: member.id,
            relationship: dto.relationship,
            createdBy: ctx.actorId ?? null,
            updatedBy: ctx.actorId ?? null,
          },
        });
        return { link, member };
      });
    } catch (e) {
      // Family members are exempt from the email de-dup guard (they may share a
      // household email), so no email is classified here.
      this.rethrowPatientWriteConflict(
        e,
        dto.mobile ?? '',
        dto.umId ?? null,
        null,
      );
    }
    if (created.repeated) {
      this.logger.warn(
        `Add Family Member repeated for patient ${patientId} within ${FAMILY_MEMBER_DUPLICATE_WINDOW_MS / 1000}s; returned the existing member ${created.member.id} instead of creating a second one`,
      );
    }
    // Idempotent: for a repeated request this returns the member's existing login.
    const portalLogin = await this.createFamilyMemberLogin(
      tenantId,
      created.member.id,
      ctx.actorId ?? null,
    );
    return { link: created.link, member: created.member, portalLogin };
  }

  /**
   * Give a freshly added family member her OWN portal login (decided 2026-11-26): a
   * new platform identity (no email; her phone only when it is clearly her OWN number:
   * valid, different from the head's, and held by no one else), a generated `PTL-`
   * username when she has no phone of her own, the shared temporary password, and the
   * lab enrolment. Runs after the member and link are committed, through the
   * credential service's explicit path, which never attaches her to the head's
   * identity (her row usually carries the head's phone). Never throws: if it fails the
   * member and link stay saved and `null` is returned so the caller can tell staff to
   * enable the login again.
   * @param tenantId tenant scope
   * @param memberId the new family member's patient id
   * @param actorId the acting staff person, or `null`
   * @returns the member's username, or `null` when the login could not be created
   */
  private async createFamilyMemberLogin(
    tenantId: string,
    memberId: string,
    actorId: string | null,
  ): Promise<FamilyMemberPortalLogin | null> {
    try {
      const result = await this.patientCredentialService.ensureLoginCredentials(
        tenantId,
        memberId,
        actorId ?? 'family-member-add',
        { reset: false },
      );
      return { username: result.loginIdentifier };
    } catch (e) {
      this.logger.warn(
        `Family member ${memberId} saved without a portal login: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /**
   * Link two ALREADY-EXISTING patients as anchor ↔ family member (idempotent).
   * Unlike {@link addFamilyMember} (which creates a brand-new member patient),
   * this joins patients that both already exist — the case for data migration,
   * where the anchor and the member were each imported as independent patients
   * from their own source records. Creates the `PatientFamilyLink` if none is
   * active for this (anchor, member) pair, and marks the member as a family
   * member (exempting it from the per-tenant active-mobile unique index), in one
   * transaction. Re-running is safe: an existing active link is returned as-is.
   * @param tenantId tenant scope
   * @param patientId anchor patient id
   * @param memberId member (family) patient id
   * @param relationship the member's relationship to the anchor
   * @param ctx acting person (the branch is inherited from the anchor)
   * @returns the existing or newly created link
   * @throws PatientNotFoundException if either patient is missing in this tenant
   */
  async linkExistingFamilyMember(
    tenantId: string,
    patientId: string,
    memberId: string,
    relationship: Relationship,
    ctx: { actorId?: string },
  ): Promise<PatientFamilyLink> {
    const anchor = await this.ensurePatient(patientId, tenantId);
    await this.ensurePatient(memberId, tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const existing = await tx.patientFamilyLink.findFirst({
        where: { tenantId, patientId, memberId, deletedAt: null },
      });
      if (existing) {
        return existing;
      }
      const link = await tx.patientFamilyLink.create({
        data: {
          tenantId,
          branchId: anchor.branchId,
          patientId,
          memberId,
          relationship,
          createdBy: ctx.actorId ?? null,
          updatedBy: ctx.actorId ?? null,
        },
      });
      await tx.patient.update({
        where: { id: memberId },
        data: { isFamilyMember: true },
      });
      return link;
    });
  }

  /**
   * List a patient's active family members (newest first) in BOTH directions.
   * A `PatientFamilyLink` is stored once (anchor → member), so this returns
   * links where the patient is the anchor AND links where the patient is the
   * member. For the anchor side the stored relationship is shown as-is; for the
   * member side it is inverted (see {@link inverseRelationship}) so, e.g., the
   * son of a father who added him sees the father as `FATHER`. Each entry carries
   * the link id + relationship and a lightweight summary of the related patient.
   * @param tenantId tenant scope
   * @param patientId the patient whose family is listed (either side of a link)
   * @throws PatientNotFoundException if the patient is missing
   */
  async findFamilyMembers(
    tenantId: string,
    patientId: string,
  ): Promise<FamilyMemberSummary[]> {
    await this.ensurePatient(patientId, tenantId);
    const links = await this.prisma.patientFamilyLink.findMany({
      where: {
        tenantId,
        deletedAt: null,
        OR: [{ patientId }, { memberId: patientId }],
        // Skip links whose other side was soft-deleted (not loadable).
        patient: { deletedAt: null },
        member: { deletedAt: null },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        patient: { select: FAMILY_LINK_PERSON_SELECT },
        member: { select: FAMILY_LINK_PERSON_SELECT },
      },
    });
    // The related people's own portal usernames, for the family card (generated
    // `PTL-` usernames only; a person who logs in with a phone or email has none).
    // `person_credentials` is a platform table, so no tenant context is needed.
    const relatedPersonIds = [
      ...new Set(
        links
          .map(
            (l) => (l.patientId === patientId ? l.member : l.patient).personId,
          )
          .filter((id): id is string => !!id),
      ),
    ];
    const logins = relatedPersonIds.length
      ? await this.prisma.personCredentials.findMany({
          where: {
            personId: { in: relatedPersonIds },
            isSystemGeneratedUsername: true,
            deletedAt: null,
          },
          select: { personId: true, systemUsername: true },
        })
      : [];
    const usernameByPerson = new Map(
      logins.map((c) => [c.personId, c.systemUsername]),
    );
    const usernameOf = (personId: string | null): string | null =>
      (personId ? usernameByPerson.get(personId) : null) ?? null;

    return links.map((l) =>
      l.patientId === patientId
        ? // this patient is the anchor → the member is the related person
          summarizeFamilyPerson(
            l.id,
            l.relationship,
            l.member,
            usernameOf(l.member.personId),
          )
        : // this patient is the member → the anchor is the related person, shown
          // with the inverse relationship (using the anchor's gender)
          summarizeFamilyPerson(
            l.id,
            inverseRelationship(l.relationship, l.patient.gender),
            l.patient,
            usernameOf(l.patient.personId),
          ),
    );
  }

  /**
   * Unlink a family member: soft-delete the mapping row only. The member's
   * `Patient` record is left untouched (it may have its own orders / links).
   * The link may be removed from EITHER side — the patient may be its anchor or
   * its member — mirroring the two-way listing in {@link findFamilyMembers}.
   * @param tenantId tenant scope
   * @param patientId a patient the link must belong to (anchor or member side)
   * @param linkId the family-link id to remove
   * @throws FamilyLinkNotFoundException if the link is missing for this patient
   */
  async removeFamilyMember(
    tenantId: string,
    patientId: string,
    linkId: string,
  ): Promise<{ id: string }> {
    const link = await this.prisma.patientFamilyLink.findFirst({
      where: {
        id: linkId,
        tenantId,
        deletedAt: null,
        OR: [{ patientId }, { memberId: patientId }],
      },
    });
    if (!link) {
      throw new FamilyLinkNotFoundException(linkId);
    }
    await this.prisma.patientFamilyLink.update({
      where: { id: linkId },
      data: { deletedAt: new Date() },
    });
    return { id: linkId };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /**
   * Build a patient's human-readable display name from its identity fields
   * (salutation → first → middle → last), collapsing whitespace. Mirrors the
   * frontend's name assembly so the two never disagree.
   * @param patient the patient's identity fields
   * @returns the trimmed display name (may be empty if only blanks are set)
   */
  private buildPatientName(
    patient: Pick<
      Patient,
      'salutation' | 'firstName' | 'middleName' | 'lastName'
    >,
  ): string {
    return [
      patient.salutation,
      patient.firstName,
      patient.middleName,
      patient.lastName,
    ]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Enrich a raw document record with the owning patient's display name.
   * @param document the persisted document / consent record
   * @param patient the owning patient (for the name)
   * @returns the document with a `patientName` field appended
   */
  private withPatientName(
    document: PatientDocument,
    patient: Pick<
      Patient,
      'salutation' | 'firstName' | 'middleName' | 'lastName'
    >,
  ): PatientDocumentWithPatientName {
    return { ...document, patientName: this.buildPatientName(patient) };
  }

  /**
   * Assert a patient exists (active) in the tenant and return it. Used to guard
   * updates/deletes and medical-history operations.
   */
  /**
   * The date of birth that makes an age typed today exact: today (on the tenant's
   * clock) minus the age. A patient whose age arrives without a date of birth would
   * otherwise keep a frozen number that goes stale; saving the date of birth lets the
   * age be worked out afresh whenever it is needed.
   * @returns `null` when there is no age to convert (or it is not a believable age)
   */
  private async dobFromTypedAge(
    tenantId: string,
    age: number | null | undefined,
    ageType: AgeType | null | undefined,
  ): Promise<Date | null> {
    if (age === null || age === undefined) return null;
    const timeZone = await this.tenantTimeZone(tenantId);
    return dobFromAge(age, ageType, calendarDayIn(new Date(), timeZone));
  }

  /**
   * The tenant's IANA time zone (its locale setting), falling back to the
   * platform default `Asia/Kolkata`. Only decides which calendar day an instant
   * belongs to, so a lookup failure safely keeps the default.
   */
  private async tenantTimeZone(tenantId: string): Promise<string> {
    let timeZone = 'Asia/Kolkata'; // platform default (same fallback as the tenant locale)
    try {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { settings: true },
      });
      const stored = (tenant?.settings as { timezone?: string } | null)
        ?.timezone;
      if (stored) timeZone = stored;
    } catch {
      // Keep the platform default: the time zone only decides which calendar day "today" is.
    }
    return timeZone;
  }

  /**
   * Record one patient edit in the audit log, with the changed fields (old → new).
   * When `audit.orderId` names an order OF THIS PATIENT (the edit was saved from
   * that order's Update Order) and something changed, the row goes on that order's
   * Audit Trail (`resource_id` = order id, kept forever). Otherwise it is the
   * ordinary "Updated a patient" row (`resource_id` = patient id). Never throws.
   */
  private async recordEditAudit(
    tenantId: string,
    before: Patient,
    after: Patient,
    audit: PatientEditAudit,
  ): Promise<void> {
    try {
      const ptIds = [before.ptCategoryId, after.ptCategoryId].filter(
        (v): v is string => !!v && before.ptCategoryId !== after.ptCategoryId,
      );
      const ptRows = ptIds.length
        ? await this.prisma.ptCategory.findMany({
            where: { id: { in: ptIds }, tenantId },
            select: { id: true, categoryName: true },
          })
        : [];
      const changes = patientAuditChanges(
        before,
        after,
        new Map(ptRows.map((r) => [r.id, r.categoryName])),
      );
      const order = audit.orderId
        ? await this.prisma.order.findFirst({
            where: {
              id: audit.orderId,
              tenantId,
              patientId: before.id,
              deletedAt: null,
            },
            select: { id: true, orderCode: true },
          })
        : null;
      if (order && changes.length > 0 && this.orderAuditTrail) {
        this.orderAuditTrail.record({
          tenantId,
          actor: audit.actor,
          orderId: order.id,
          orderCode: order.orderCode,
          event: 'PATIENT_UPDATED',
          module: AuditModule.PATIENT,
          action: AuditAction.UPDATE,
          changes,
        });
        return;
      }
      const summary = summarizeChanges(changes);
      this.auditService?.record({
        tenantId,
        branchId: audit.actor.branchId,
        module: AuditModule.PATIENT,
        action: AuditAction.UPDATE,
        description: 'Updated a patient',
        actorPersonId: audit.actor.personId,
        actorRoleKey: audit.actor.roleKey,
        actorRoleLabel: audit.actor.roleLabel,
        ipAddress: audit.actor.ipAddress,
        resourceId: before.id,
        metadata: { changes, ...summary } as unknown as Prisma.InputJsonValue,
      });
    } catch (err) {
      this.logger.error(
        `Patient edit audit failed for ${before.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async ensurePatient(id: string, tenantId: string): Promise<Patient> {
    const patient = await this.prisma.patient.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!patient) {
      throw new PatientNotFoundException(id);
    }
    return patient;
  }

  /** True when the error is a Prisma unique-constraint violation (P2002). */
  private isUniqueViolation(
    e: unknown,
  ): e is Prisma.PrismaClientKnownRequestError {
    return (
      e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
    );
  }

  /** Whether a P2002's `meta.target` names an index/column containing `needle`. */
  private violationTargets(e: unknown, needle: string): boolean {
    if (!this.isUniqueViolation(e)) return false;
    const target = e.meta?.target;
    if (Array.isArray(target)) {
      return target.some((t) => typeof t === 'string' && t.includes(needle));
    }
    return typeof target === 'string' && target.includes(needle);
  }

  /** True when a P2002 comes from the globally-unique patient UMID index. */
  private isUmIdConflict(e: unknown): boolean {
    return this.violationTargets(e, 'um_id');
  }

  /**
   * True when a P2002 is a mobile-number clash: the per-tenant active-mobile unique
   * index (`mobile`), or the globally-unique `Person.phone` index (`phone`), which is
   * what a second registration of the same new number hits when two requests race.
   */
  private isMobileConflict(e: unknown): boolean {
    return (
      this.violationTargets(e, 'mobile') || this.violationTargets(e, 'phone')
    );
  }

  /** True when a P2002 comes from the globally-unique `Person.email` index. */
  private isEmailConflict(e: unknown): boolean {
    return this.violationTargets(e, 'email');
  }

  /**
   * Map a patient write's unique-violation (P2002) to a typed conflict — UMID vs
   * mobile — or rethrow anything else unchanged. Never returns.
   */
  private rethrowPatientWriteConflict(
    e: unknown,
    mobile: string,
    umId: string | null,
    email: string | null = null,
  ): never {
    if (this.isUmIdConflict(e)) {
      throw new PatientUmIdConflictException(umId ?? '');
    }
    if (this.isMobileConflict(e)) {
      throw new PatientMobileConflictException(mobile);
    }
    if (this.isEmailConflict(e)) {
      throw new PatientEmailConflictException(email ?? '');
    }
    // Any OTHER unique violation (P2002) — e.g. a DB-level partial index whose
    // error carries no recognizable `meta.target` — must not escape as a raw
    // 500. Surface a typed 409 conflict instead.
    if (this.isUniqueViolation(e)) {
      throw new PatientWriteConflictException({
        target: e.meta?.target ?? null,
      });
    }
    throw e;
  }
}

/**
 * A list-filter date bound as a UTC instant. A bare calendar day (`yyyy-MM-dd`)
 * is read as a business-local day in `timeZone`: `start` → local 00:00:00.000,
 * `end` → local 23:59:59.999 (inclusive). Any value carrying a time is an exact
 * instant and passes through unchanged.
 */
export function localDayBound(
  value: string,
  edge: 'start' | 'end',
  timeZone: string,
): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(value);
  const clock = edge === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z';
  return fromBranchLocalInstant(new Date(`${value}${clock}`), timeZone);
}
