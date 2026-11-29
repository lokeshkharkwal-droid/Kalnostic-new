/**
 * Enable Patient Login for existing registered patients — DRY RUN BY DEFAULT.
 *
 * The patient-portal login authenticates against the platform-level
 * `person_credentials` table (keyed to a platform `Person`) — NOT a password column
 * on `patients`. So "give a patient a password" means, per patient:
 *   1. make sure the patient has a platform `Person`: a patient that already has one
 *      keeps it; a patient with none gets a NEW, separate `Person` (this script never
 *      attaches a patient to an existing person by phone or email — decided 2026-11-26);
 *   2. create a `PersonCredentials` row with the fixed temp password (bcrypt cost 12,
 *      `isTempPassword` → forced change on first login). The login handle is the first
 *      free of: the patient's phone, their email, a generated `PTL-` username;
 *   3. record a `PersonTenantEnrollment` (person ↔ tenant) so login can list the
 *      patient's business(es).
 *
 * This reuses `PatientCredentialService.ensureLoginCredentials(..., { reset: false })`,
 * the same logic as the per-patient staff action.
 *
 * IDEMPOTENT: a patient that already has credentials keeps their current password.
 *
 * Scope: by default only primary (non-family) patients. Family members are dependents
 * added under a primary account; set `INCLUDE_PATIENT_FAMILY_MEMBERS=true` to include
 * them (each gets a separate identity, never the head's: a generated username, or her
 * own phone when it is valid, differs from her head's and no one else holds it).
 *
 * Run (preview only, changes nothing):  pnpm backfill:enable-patient-login
 * Run (apply):                           pnpm backfill:enable-patient-login -- --apply
 *       INCLUDE_PATIENT_FAMILY_MEMBERS=true pnpm backfill:enable-patient-login -- --apply
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { PatientCredentialService } from '../src/modules/patient-auth/patient-credential.service';

const logger = new Logger('EnablePatientLogin');

/** Default: primary patients only; opt IN to dependents with the env flag. */
const INCLUDE_FAMILY = process.env.INCLUDE_PATIENT_FAMILY_MEMBERS === 'true';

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
      `${APPLY ? 'APPLYING' : 'DRY RUN (nothing will be written; pass --apply)'}: ` +
        `patient login across ${tenants.length} tenants ` +
        `(family members ${INCLUDE_FAMILY ? 'INCLUDED' : 'EXCLUDED'})…`,
    );

    let scanned = 0;
    let newlyEnabled = 0; // apply: fresh temp password set
    let alreadyHad = 0; // credentials already existed — password kept
    let wouldNewIdentity = 0; // dry run: patient with no identity -> new separate identity
    let wouldCreateLogin = 0; // dry run: identity exists, no login yet
    let errors = 0;

    for (const tenant of tenants) {
      // `patients` is RLS-scoped — read each tenant's rows under its tenant
      // context. Credential/person/enrolment writes happen inside the service's
      // own `withTenant` transaction.
      const patients = await prisma.runWithTenant(tenant.id, async () =>
        prisma.patient.findMany({
          where: {
            tenantId: tenant.id,
            deletedAt: null,
            ...(INCLUDE_FAMILY ? {} : { isFamilyMember: false }),
          },
          select: { id: true, personId: true },
        }),
      );

      for (const patient of patients) {
        scanned++;

        if (!APPLY) {
          // Read-only classification, no writes.
          if (!patient.personId) {
            wouldNewIdentity++;
            continue;
          }
          const login = await prisma.personCredentials.findUnique({
            where: { personId: patient.personId },
            select: { id: true },
          });
          if (login) alreadyHad++;
          else wouldCreateLogin++;
          continue;
        }

        try {
          const result = await credentials.ensureLoginCredentials(
            tenant.id,
            patient.id,
            BACKFILL_ACTOR,
            { reset: false },
          );
          if (result.credentialsAlreadyExisted) alreadyHad++;
          else newlyEnabled++;
        } catch (err) {
          errors++;
          logger.error(
            `Failed for patient ${patient.id} (tenant ${tenant.id}): ` +
              (err instanceof Error ? err.message : String(err)),
          );
        }
      }
    }

    if (APPLY) {
      logger.log(
        `Done. Scanned ${scanned} patients — ${newlyEnabled} newly enabled, ` +
          `${alreadyHad} already had credentials, ${errors} errors. ` +
          `Temp password: the shared patient temp password (forced change on first login).`,
      );
    } else {
      logger.log(
        `DRY RUN result. Scanned ${scanned} patients — would give a NEW separate identity ` +
          `and login to ${wouldNewIdentity} patients with no identity, would create a ` +
          `login for ${wouldCreateLogin} patients that have an identity but no login, ` +
          `${alreadyHad} already have a login. Re-run with --apply to make these changes.`,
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
