/**
 * Unify patients across labs by VALID PHONE NUMBER (replaces `backfill-patient-persons.ts`)
 * — DRY RUN BY DEFAULT.
 *
 * Joins old patients of different labs who share a valid phone number onto ONE platform
 * `Person`, so they get one login in the all-labs portal, like a patient registered today.
 * Rules (see `PatientPersonUnifyService`): phone only, never by email. Phone is unique PER ACCOUNT TYPE
 * (decided 2026-12-03): a staff-only account with the same number is NOT a holder and never blocks, the
 * patient gets her own Person with the number. It skips a phone held by a soft-deleted patient-side Person
 * or by a legacy account flagged BOTH staff and patient (reported as "phone held by a staff Person");
 * skips anything that would put two patients of one
 * lab on one Person; leaves out patients saved as DRAFT or marked inactive (run it again once
 * they are completed); never touches family members or existing links; creates NO logins and
 * NO enrolments (run `enable-patient-login` afterwards).
 *
 * Safe to repeat. A failure in one phone group is logged and the run continues.
 * Writes an audit file (patient ids, Person ids, last four phone digits; no names, emails or
 * full numbers) to `UNIFY_AUDIT_DIR` (default: the current folder).
 *
 * Run (preview only, changes nothing):  pnpm backfill:unify-patient-persons
 * Run (apply):                           pnpm backfill:unify-patient-persons -- --apply
 * Then:                                  pnpm backfill:enable-patient-login   (dry run, then --apply)
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { PatientPersonUnifyService } from '../src/modules/patient/patient-person-unify.service';

const logger = new Logger('UnifyPatientPersons');

/** Nothing is written unless `--apply` is passed. */
const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const prisma = app.get(PrismaService);
    const role = await prisma.$queryRaw<
      Array<{ rolsuper: boolean; rolbypassrls: boolean }>
    >`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    logger.log(
      `${APPLY ? 'APPLYING' : 'DRY RUN (nothing will be written; pass --apply)'}: ` +
        `unify patients across labs by valid phone number ` +
        `(database role: superuser=${role[0]?.rolsuper ?? '?'}, bypassrls=${role[0]?.rolbypassrls ?? '?'}; ` +
        `every patient read and write runs inside its own lab's scope, so either role works).`,
    );

    const report = await app.get(PatientPersonUnifyService).unify({
      apply: APPLY,
    });

    const dir = process.env.UNIFY_AUDIT_DIR ?? process.cwd();
    mkdirSync(dir, { recursive: true });
    const stamp = report.startedAt.replace(/[:.]/g, '-');
    const file = join(
      dir,
      `unify-patient-persons-${APPLY ? 'applied' : 'dryrun'}-${stamp}.json`,
    );
    writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');

    const s = report.skipped;
    logger.log(
      `${APPLY ? 'Done' : 'DRY RUN result'}. Examined ${report.scanned} patients without a Person ` +
        `(${report.leftOutDraftOrInactive} draft or inactive patients left out on purpose): ` +
        `${APPLY ? '' : 'would '}link ${report.linkedToExisting} to an existing Person, ` +
        `${APPLY ? '' : 'would '}create ${report.personsCreated} new Persons (linking ${report.linkedToNew} patients to them). ` +
        `Skipped: ${s.no_valid_phone} without a valid phone, ${s.phone_held_by_deleted_person} phone held by a soft-deleted patient-side Person, ` +
        `${s.phone_held_by_staff_person} phone held by a legacy staff-and-patient account, ${s.same_lab_conflict} same-lab conflicts, ` +
        `${s.already_linked} already linked meanwhile, ${s.error} failed. Errors: ${report.errors}. ` +
        `Audit file: ${file}${APPLY ? '' : ' Re-run with --apply to make these changes.'}`,
    );
    if (report.errors > 0) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
