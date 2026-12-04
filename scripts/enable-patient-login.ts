/**
 * Enable Patient Login for existing registered patients — DRY RUN BY DEFAULT.
 *
 * The patient-portal login authenticates against the platform-level
 * `person_credentials` table (keyed to a platform `Person`) — NOT a password column
 * on `patients`. So "give a patient a password" means, per patient:
 *   1. make sure the patient has a platform `Person`: a patient that already has one
 *      keeps it; a patient with none gets a NEW, separate `Person` (this script never
 *      attaches a patient to an existing person by phone or email — decided 2026-11-26;
 *      run `unify-patient-persons` BEFORE this script to join the same person across labs);
 *   2. create a `PersonCredentials` row with the fixed temp password (bcrypt cost 12,
 *      `isTempPassword` → forced change on first login). The login handle is the first
 *      free of: the patient's phone, their email, a generated `PTL-` username. A phone or
 *      email that another PATIENT login already holds is left off (she signs in by her email or a
 *      `PTL-` name instead) — it is not an error (decided 2026-11-30). Phone and email are unique per
 *      account type (decided 2026-12-03): a STAFF login with the same number or email is no holder, so a
 *      patient whose number a staff member also uses still gets her phone as her login;
 *   3. record a `PersonTenantEnrollment` (person ↔ tenant) so login can list the
 *      patient's business(es).
 *
 * This reuses `PatientCredentialService.ensureLoginCredentials(..., { reset: false })`,
 * the same logic as the per-patient staff action.
 *
 * THE PREVIEW IS THE REAL RUN, ROLLED BACK. Without `--apply` every patient goes through
 * exactly the same steps and checks as a real run, inside a transaction that is then rolled
 * back, so the numbers match the real run, including the failures. One known difference: when
 * two patients compete for the same still-free phone, the preview cannot see the first one's
 * claim (it was rolled back), so which patient ends up with the phone may differ.
 *
 * A patient whose record is linked to a STAFF member's account is SKIPPED and reported (decided
 * 2026-12-02): she is not given a login, the staff account is not marked "patient" and not enrolled,
 * and its password is never touched. Nothing is changed for her; what to do about the existing
 * staff-linked patients is a separate decision.
 *
 * IDEMPOTENT: a patient that already has credentials keeps their current password.
 *
 * Scope: only active patients that are not saved as DRAFT (decided 2026-11-30; run again once a
 * draft is completed or a patient reactivated), and by default only primary (non-family)
 * patients. Family members are dependents added under a primary account; set
 * `INCLUDE_PATIENT_FAMILY_MEMBERS=true` (or `1`) to include them (each gets a separate identity,
 * never the head's: a generated username, or her own phone when it is valid, differs from her
 * head's and no one else holds it).
 *
 * Run (preview only, changes nothing):  pnpm backfill:enable-patient-login
 * Run (apply):                           pnpm backfill:enable-patient-login -- --apply
 *       INCLUDE_PATIENT_FAMILY_MEMBERS=true pnpm backfill:enable-patient-login -- --apply
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { PatientStatus } from '@prisma/client';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { PatientCredentialService } from '../src/modules/patient-auth/patient-credential.service';
import { PatientLinkedToStaffAccountException } from '../src/modules/patient-auth/exceptions/patient-auth.exceptions';

const logger = new Logger('EnablePatientLogin');

/** Default: primary patients only; opt IN to dependents with the env flag (`true` or `1`, any case). */
const INCLUDE_FAMILY = /^(true|1)$/i.test(
  process.env.INCLUDE_PATIENT_FAMILY_MEMBERS?.trim() ?? '',
);

/** Nothing is written unless `--apply` is passed. */
const APPLY = process.argv.includes('--apply');

/** Stored on the enrolment's `enrolledBy` (no FK; audit marker only). */
const BACKFILL_ACTOR = 'patient-login-backfill';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const credentials = app.get(PatientCredentialService);

  try {
    const tenants = await prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true },
    });
    logger.log(
      `${APPLY ? 'APPLYING' : 'PREVIEW (runs every step, then rolls back; nothing is saved; pass --apply)'}: ` +
        `patient login across ${tenants.length} tenants ` +
        `(family members ${INCLUDE_FAMILY ? 'INCLUDED' : 'EXCLUDED'})…`,
    );

    let scanned = 0;
    let leftOut = 0; // draft or inactive patients, skipped on purpose
    let staffLinked = 0; // linked to a STAFF member's account: left untouched on purpose (2026-12-02)
    let newIdentities = 0; // a new separate identity was (or would be) created
    let newLogins = 0; // a login was (or would be) created
    let sharedLogins = 0; // her account's login was created for another patient of hers in this run
    let alreadyHad = 0; // credentials already existed — password kept
    let enrolmentsAdded = 0; // a lab enrolment was (or would be) added
    let fallbackLogins = 0; // her login uses email / PTL- because the phone or email is held by another login
    let errors = 0;
    /** Accounts that got their login earlier in this run (a second patient of hers adds none). */
    const loginPersons = new Set<string>();

    for (const tenant of tenants) {
      // `patients` is RLS-scoped — read each tenant's rows under its tenant
      // context. Credential/person/enrolment writes happen inside the service's
      // own `withTenant` transaction.
      const base = {
        tenantId: tenant.id,
        deletedAt: null,
        ...(INCLUDE_FAMILY ? {} : { isFamilyMember: false }),
      };
      const [patients, skippedHere] = await prisma.runWithTenant(
        tenant.id,
        async () =>
          Promise.all([
            prisma.patient.findMany({
              where: {
                ...base,
                isActive: true,
                status: { not: PatientStatus.DRAFT },
              },
              select: { id: true },
            }),
            prisma.patient.count({
              where: {
                ...base,
                OR: [{ isActive: false }, { status: PatientStatus.DRAFT }],
              },
            }),
          ]),
      );
      leftOut += skippedHere;

      for (const patient of patients) {
        scanned++;
        try {
          const r = await credentials.ensureLoginCredentials(
            tenant.id,
            patient.id,
            BACKFILL_ACTOR,
            { reset: false, dryRun: !APPLY },
          );
          if (r.identityCreated) newIdentities++;
          if (r.enrolmentAdded) enrolmentsAdded++;
          if (loginPersons.has(r.personId)) {
            sharedLogins++;
          } else if (!r.credentialsAlreadyExisted) {
            newLogins++;
            loginPersons.add(r.personId);
            if (r.handleFallback) fallbackLogins++;
          } else {
            alreadyHad++;
          }
        } catch (err) {
          if (err instanceof PatientLinkedToStaffAccountException) {
            // Not an error: nothing was written for her (no login, no "patient" flag on the staff
            // account, no enrolment). Listed by id so the lab can decide what to do (step 2).
            staffLinked++;
            logger.warn(
              `Skipped patient ${patient.id} (tenant ${tenant.id}): her record is linked to a staff member's account.`,
            );
            continue;
          }
          errors++;
          logger.error(
            `Failed for patient ${patient.id} (tenant ${tenant.id}): ` +
              (err instanceof Error ? err.message : String(err)),
          );
        }
      }
    }

    const summary =
      `Scanned ${scanned} patients (${leftOut} draft or inactive patients left out on purpose, ` +
      `${staffLinked} SKIPPED because their record is linked to a staff member's account: nothing was written for them): ` +
      `${newIdentities} get a NEW separate identity, ${newLogins} accounts get a new login ` +
      `(${fallbackLogins} of them by email or a PTL- name because the phone or email is held by another patient login), ` +
      `${sharedLogins} more patients share a login created in this run, ` +
      `${alreadyHad} already had a login (password kept), ` +
      `${enrolmentsAdded} lab enrolments added, ${errors} errors.`;
    if (APPLY) {
      logger.log(
        `Done. ${summary} Temp password: the shared patient temp password (forced change on first login).`,
      );
    } else {
      logger.log(
        `PREVIEW result (nothing saved). ${summary} Re-run with --apply to make these changes.`,
      );
    }
    if (errors > 0) process.exitCode = 1;
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  logger.error(e);
  process.exit(1);
});
