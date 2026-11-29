import { Injectable, Logger } from '@nestjs/common';
import { BloodGroup, Gender, Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { UsernameGeneratorService } from '../security/username-generator.service';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { isValidPhone, normalizePhone } from '../../common/utils/phone.util';
import {
  PatientIdentityRaceException,
  PatientLoginIdentityConflictException,
} from './exceptions/patient-auth.exceptions';
import { PATIENT_TEMP_PASSWORD } from './constants/patient-auth.constant';

/** Outcome of enabling / resetting a patient's portal login. */
export interface PatientCredentialResult {
  patientId: string;
  personId: string;
  /**
   * The identifier the patient logs in with: mobile first, else email, else the
   * generated `PTL-` username (shown to staff so they can tell the patient).
   */
  loginIdentifier: string;
  /** The temp password set now, or null when existing credentials were kept. */
  tempPassword: string | null;
  /** True when the person already had login credentials (left untouched on issue). */
  credentialsAlreadyExisted: boolean;
}

/** The patient columns the credential flow needs. */
interface PatientForLogin {
  id: string;
  personId: string | null;
  branchId: string | null;
  isFamilyMember: boolean;
  salutation: string | null;
  firstName: string;
  middleName: string | null;
  lastName: string | null;
  gender: Gender | null;
  bloodGroup: BloodGroup | null;
  mobile: string | null;
  email: string | null;
}

/**
 * Max attempts when a generated username is taken at the very same moment, or when
 * another request gave the same patient its first identity a moment earlier.
 */
const MAX_ATTEMPTS = 3;

/**
 * Staff-facing management of patient-portal login credentials. Enables a patient
 * to log in by making sure the Patient has a platform `Person`, creating a
 * `PersonCredentials` row with the fixed temp password (bcrypt-hashed,
 * `isTempPassword`), and recording a `PersonTenantEnrollment` — the platform
 * index patient login reads to list the patient's businesses. Reuses the shared
 * `PasswordService`; no new credential storage (CLAUDE.md §4.2, §5).
 *
 * **Identity rule (decided 2026-11-26): this service never attaches a patient to
 * an existing `Person` because a phone or email matches.** A patient that already
 * has a `Person` keeps it. A patient with none (old, migrated or family rows) gets a
 * NEW, separate `Person`, and only through this explicit staff action. The login
 * handle is the first free of: phone, email, a generated `PTL-` username.
 */
@Injectable()
export class PatientCredentialService {
  private readonly logger = new Logger(PatientCredentialService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly usernameGenerator: UsernameGeneratorService,
  ) {}

  /**
   * Enable or reset a patient's portal login. On `reset`, an existing password is
   * overwritten with the temp password; otherwise existing credentials are kept
   * (so a staff+patient hybrid's password is never clobbered). Runs in one
   * tenant transaction so the RLS-scoped `patients` read and the platform-table
   * writes commit together. A generated username that is taken at the very same
   * moment is retried with a fresh one, and so is an attempt that lost a race with
   * another request giving the same patient its first identity.
   * @param tenantId caller's tenant (from the JWT)
   * @param patientId the patient to enable
   * @param actorId the staff person performing this (enrolment audit trail)
   * @param options `reset: true` to force the password back to the temp password
   * @throws NotFoundException when the patient doesn't exist in the tenant
   * @throws PatientLoginIdentityConflictException when a phone, email or username
   *   was taken by another identity at the same moment (nothing is written)
   */
  async ensureLoginCredentials(
    tenantId: string,
    patientId: string,
    actorId: string,
    options: { reset: boolean },
  ): Promise<PatientCredentialResult> {
    const passwordHash = await this.passwordService.hash(PATIENT_TEMP_PASSWORD);

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.runEnsure(
          tenantId,
          patientId,
          actorId,
          options,
          passwordHash,
        );
      } catch (e) {
        // Another request linked this patient to an identity first and this attempt
        // was rolled back (no orphan identity is left): retry, the patient now has
        // one and is reused.
        if (
          e instanceof PatientIdentityRaceException &&
          attempt < MAX_ATTEMPTS
        ) {
          continue;
        }
        if (!this.isUniqueViolation(e)) {
          throw e;
        }
        // A taken generated username: retry the whole (rolled-back) transaction.
        if (
          this.violationTargets(e, 'system_username') &&
          attempt < MAX_ATTEMPTS
        ) {
          continue;
        }
        throw new PatientLoginIdentityConflictException(patientId);
      }
    }
  }

  /** One transactional attempt of {@link ensureLoginCredentials}. */
  private runEnsure(
    tenantId: string,
    patientId: string,
    actorId: string,
    options: { reset: boolean },
    passwordHash: string,
  ): Promise<PatientCredentialResult> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const patient = await tx.patient.findFirst({
        where: { id: patientId, tenantId, deletedAt: null },
        select: {
          id: true,
          personId: true,
          branchId: true,
          isFamilyMember: true,
          salutation: true,
          firstName: true,
          middleName: true,
          lastName: true,
          gender: true,
          bloodGroup: true,
          mobile: true,
          email: true,
        },
      });
      if (!patient) {
        throw new NotFoundException('Patient', patientId);
      }

      const personId = await this.resolveIdentity(tx, tenantId, patient);
      const person = await tx.person.findUniqueOrThrow({
        where: { id: personId },
        select: { id: true, phone: true, email: true },
      });

      const existing = await tx.personCredentials.findUnique({
        where: { personId },
        select: { id: true, phone: true, email: true, systemUsername: true },
      });

      let credentials = existing;
      let tempPasswordSet = false;
      if (!existing) {
        credentials = await this.createCredentials(tx, person, passwordHash);
        tempPasswordSet = true;
      } else if (options.reset) {
        await tx.personCredentials.update({
          where: { personId },
          data: {
            passwordHash,
            isTempPassword: true,
            failedAttempts: 0,
            lockedUntil: null,
          },
        });
        tempPasswordSet = true;
      }

      // Platform-level (RLS-exempt) enrolment index used by patient login to list
      // the patient's businesses without reading the RLS-scoped `patients` table.
      await tx.personTenantEnrollment.upsert({
        where: { personId_tenantId: { personId, tenantId } },
        create: {
          personId,
          tenantId,
          branchId: patient.branchId,
          enrolledBy: actorId,
        },
        update: {},
      });

      const loginIdentifier =
        credentials?.phone ??
        credentials?.email ??
        credentials?.systemUsername ??
        person.phone ??
        person.email ??
        '';
      this.logger.log(
        `Patient login ${options.reset ? 'reset' : 'enabled'}: patient ${patientId} (person ${personId}) in tenant ${tenantId} by ${actorId}`,
      );
      return {
        patientId,
        personId,
        loginIdentifier,
        tempPassword: tempPasswordSet ? PATIENT_TEMP_PASSWORD : null,
        credentialsAlreadyExisted: !!existing,
      };
    });
  }

  /**
   * The patient's platform identity: the one already linked, or — for a patient
   * with none — a NEW identity created from the patient's own fields. **Never
   * looks for an existing person to attach to.** A phone or email is copied onto
   * the new identity only when no other identity holds it (both are unique). A
   * family member never gets an email, and gets a phone only when it is clearly HER
   * OWN number (see {@link familyOwnPhone}); otherwise her identity has no phone or
   * email and she logs in with a generated username. The date of birth is not
   * copied (it is often an estimate).
   */
  private async resolveIdentity(
    tx: Prisma.TransactionClient,
    tenantId: string,
    patient: PatientForLogin,
  ): Promise<string> {
    if (patient.personId) {
      await tx.person.update({
        where: { id: patient.personId },
        data: { isPatient: true },
      });
      return patient.personId;
    }

    const phone = patient.isFamilyMember
      ? await this.familyOwnPhone(tx, patient)
      : await this.freePhone(tx, patient.mobile);
    const email = patient.isFamilyMember
      ? null
      : await this.freeEmail(tx, patient.email);

    const created = await tx.person.create({
      data: {
        platformMrn: this.generatePlatformMrn(),
        salutation: patient.salutation,
        firstName: patient.firstName,
        middleName: patient.middleName,
        lastName: patient.lastName,
        gender: patient.gender,
        bloodGroup: patient.bloodGroup,
        phone,
        email,
        ownerTenantId: tenantId,
        isPatient: true,
      },
      select: { id: true },
    });
    // Link only if the patient STILL has no identity. A second request for the same
    // patient waits here for the first to commit, then matches no row: it rolls back
    // (taking its new person with it) instead of leaving an orphan login behind.
    const linked = await tx.patient.updateMany({
      where: { id: patient.id, personId: null },
      data: { personId: created.id },
    });
    if (linked.count === 0) {
      throw new PatientIdentityRaceException(patient.id);
    }
    return created.id;
  }

  /**
   * Create the login: the identity's phone and email when it has them, otherwise a
   * generated `PTL-` username (flagged system-generated). Fixed temp password.
   */
  private async createCredentials(
    tx: Prisma.TransactionClient,
    person: { id: string; phone: string | null; email: string | null },
    passwordHash: string,
  ): Promise<{
    id: string;
    phone: string | null;
    email: string | null;
    systemUsername: string | null;
  }> {
    const needsUsername = !person.phone && !person.email;
    const systemUsername = needsUsername
      ? await this.usernameGenerator.generatePatientUsername()
      : null;
    return tx.personCredentials.create({
      data: {
        personId: person.id,
        phone: person.phone,
        email: person.email,
        systemUsername,
        isSystemGeneratedUsername: needsUsername,
        passwordHash,
        isTempPassword: true,
      },
      select: { id: true, phone: true, email: true, systemUsername: true },
    });
  }

  /**
   * A family member's own phone for her new identity, or null. A family row usually
   * carries the household number, so the number is used only when ALL hold:
   * - it is a valid mobile;
   * - she is linked to at least one head (otherwise her own number cannot be told
   *   from the household's) and it DIFFERS from every linked head's number;
   * - no identity or login anywhere on the platform holds it ({@link freePhone}).
   * Otherwise null: she keeps a phone-less identity and a generated username.
   */
  private async familyOwnPhone(
    tx: Prisma.TransactionClient,
    patient: PatientForLogin,
  ): Promise<string | null> {
    const own = normalizePhone(patient.mobile);
    if (!isValidPhone(own)) {
      return null;
    }
    const heads = await tx.patientFamilyLink.findMany({
      where: { memberId: patient.id, deletedAt: null },
      select: { patient: { select: { mobile: true } } },
    });
    if (heads.length === 0) {
      return null;
    }
    if (heads.some((h) => normalizePhone(h.patient.mobile) === own)) {
      return null;
    }
    return this.freePhone(tx, patient.mobile);
  }

  /** The normalised phone when it is valid and no identity or login holds it, else null. */
  private async freePhone(
    tx: Prisma.TransactionClient,
    mobile: string | null,
  ): Promise<string | null> {
    const normalized = normalizePhone(mobile);
    if (!isValidPhone(normalized)) {
      return null;
    }
    const [person, login] = await Promise.all([
      tx.person.findFirst({
        where: { phone: normalized },
        select: { id: true },
      }),
      tx.personCredentials.findFirst({
        where: { phone: normalized },
        select: { id: true },
      }),
    ]);
    return person || login ? null : normalized;
  }

  /** The email when no identity or login holds it, else null. */
  private async freeEmail(
    tx: Prisma.TransactionClient,
    email: string | null,
  ): Promise<string | null> {
    const trimmed = email?.trim();
    if (!trimmed) {
      return null;
    }
    // Letter case never makes an email "different" (G2).
    const sameEmail = { equals: trimmed, mode: 'insensitive' as const };
    const [person, login] = await Promise.all([
      tx.person.findFirst({
        where: { email: sameEmail },
        select: { id: true },
      }),
      tx.personCredentials.findFirst({
        where: { email: sameEmail },
        select: { id: true },
      }),
    ]);
    return person || login ? null : trimmed;
  }

  /** True when the error is a Prisma unique-constraint violation (P2002). */
  private isUniqueViolation(
    e: unknown,
  ): e is Prisma.PrismaClientKnownRequestError {
    return (
      e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
    );
  }

  /** Whether a P2002's `meta.target` names an index or column containing `needle`. */
  private violationTargets(e: unknown, needle: string): boolean {
    if (!this.isUniqueViolation(e)) return false;
    const target = e.meta?.target;
    if (Array.isArray(target)) {
      return target.some((t) => typeof t === 'string' && t.includes(needle));
    }
    return typeof target === 'string' && target.includes(needle);
  }

  /** Generate a globally-unique platform MRN: `KAL-YYYYMMDD-XXXXXXXX`. */
  private generatePlatformMrn(): string {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    return `KAL-${ymd}-${randomBytes(4).toString('hex').toUpperCase()}`;
  }
}
