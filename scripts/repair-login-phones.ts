/**
 * Repair stale LOGIN numbers for patients a person has CONFIRMED — DRY RUN BY DEFAULT.
 *
 * Input: the approved list (a CSV), made from the candidate list of `classify-login-phones`: for
 * each patient who confirmed her new number on the phone, fill `confirmedNumber`, `confirmedBy`
 * and `confirmedOn`. Rows without a `confirmedNumber` are ignored. Detection alone never changes
 * anything.
 *
 * For each approved row the script checks, and skips with a reason on the first failure: the
 * number is valid and her record really holds it; she is not a staff account and her account is
 * live; her account holds an old number; no second record of that lab shares her account; her
 * first name is the same on every record she has; no record holds a third number; and NO other
 * PATIENT account (a deleted one included) or patient login holds the new number (a staff account or staff login with the same number is no holder: phone is unique per account type). A row that passes is
 * changed in ONE transaction: her account's phone and her login's phone move together, by
 * conditional writes. A login that has no phone (an email or PTL- login) is left as it is.
 *
 * `--propagate` also moves her records in each lab that still hold the OLD number to the new one,
 * lab by lab (a lab that cannot follow is reported, never forced; family records are never touched).
 *
 * Safe to repeat: a finished account is reported as "already in sync". A failure in one row is
 * logged and the run continues. Works under the admin role and under a row-level-secured role.
 *
 * The audit file holds FULL old and new numbers so a change can be undone, so KEEP IT PRIVATE and do
 * not commit it. Take the database backup first.
 *
 * Run (preview only, changes nothing):  pnpm backfill:repair-login-phones -- --approved approved.csv
 * Run (apply):                           pnpm backfill:repair-login-phones -- --approved approved.csv --apply
 *       add --propagate to move her other labs' records too.
 * Audit folder: `LOGIN_PHONE_AUDIT_DIR` (default: the current folder).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';

import { AppModule } from '../src/app.module';
import { PatientLoginPhoneRepairService } from '../src/modules/patient/patient-login-phone-repair.service';
import { parseApprovedCsv } from '../src/modules/patient/login-phone-approved-csv.util';

const logger = new Logger('RepairLoginPhones');

/** Nothing is written unless `--apply` is passed. */
const APPLY = process.argv.includes('--apply');
const PROPAGATE = process.argv.includes('--propagate');

/** The value after `--approved`. */
function approvedPath(): string | null {
  const i = process.argv.indexOf('--approved');
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

async function main(): Promise<void> {
  const path = approvedPath();
  if (!path) {
    logger.error(
      'Pass the approved list: --approved <file.csv> (made from the output of classify-login-phones).',
    );
    process.exit(1);
  }
  const approved = parseApprovedCsv(readFileSync(path, 'utf8'));

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    logger.log(
      `${APPLY ? 'APPLYING' : 'DRY RUN (nothing will be written; pass --apply)'}: ` +
        `${approved.length} confirmed rows${PROPAGATE ? ", moving her other labs' records too" : ''}.`,
    );
    const report = await app
      .get(PatientLoginPhoneRepairService)
      .repair(approved, { apply: APPLY, propagate: PROPAGATE });

    const dir = process.env.LOGIN_PHONE_AUDIT_DIR ?? process.cwd();
    mkdirSync(dir, { recursive: true });
    const stamp = report.startedAt.replace(/[:.]/g, '-');
    const file = join(
      dir,
      `login-phone-repair-${APPLY ? 'applied' : 'dryrun'}-${stamp}.json`,
    );
    writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');

    const skipped = Object.entries(report.skipped)
      .map(([reason, n]) => `${n} ${reason}`)
      .join(', ');
    logger.log(
      `${APPLY ? 'Done' : 'DRY RUN result'}. ${report.approved} confirmed rows: ` +
        `${APPLY ? '' : 'would fix '}${report.fixed}${APPLY ? ' fixed' : ''}, ` +
        `skipped ${skipped || '0'}, errors ${report.errors}. ` +
        `Audit file (holds FULL numbers: keep it private, do not commit): ${file}`,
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
