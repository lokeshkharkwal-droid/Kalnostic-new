import { Injectable, Logger } from '@nestjs/common';
import { BloodGroup, Gender, Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { UsernameGeneratorService } from '../security/username-generator.service';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { isValidPhone, normalizePhone } from '../../common/utils/phone.util';
import { PatientLoginIdentityConflictException } from './exceptions/patient-auth.exceptions';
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

/** Max attempts when a generated username is taken at the very same moment. */
const MAX_USERNAME_ATTEMPTS = 3;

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
   * moment is retried with a fresh one.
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
        if (!this.isUniqueViolation(e)) {
          throw e;
        }
        // A taken generated username: retry the whole (rolled-back) transaction.
        if (
          this.violationTargets(e, 'system_username') &&
          attempt < MAX_USERNAME_ATTEMPTS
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
   * the new identity only when no other identity holds it (both are unique), and
   * never for a family member (her identity has no phone or email). The date of
   * birth is not copied (it is often an estimate).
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

    const useContact = !patient.isFamilyMember;
    const phone = useContact ? await this.freePhone(tx, patient.mobile) : null;
    const email = useContact ? await this.freeEmail(tx, patient.email) : null;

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
    await tx.patient.update({
      where: { id: patient.id },
      data: { personId: created.id },
    });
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
    const [person, login] = await Promise.all([
      tx.person.findFirst({
        where: { email: trimmed },
        select: { id: true },
      }),
      tx.personCredentials.findFirst({
        where: { email: trimmed },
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
