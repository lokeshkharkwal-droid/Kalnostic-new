/**
 * Classify patients whose LOGIN number may be stale — READ-ONLY (it never writes to the database).
 *
 * A patient whose record at a lab holds a new number while her platform account and login still
 * hold the old one can only sign in with the old number. This lists, for every account that has
 * an active patient record, whether her account number, her login number and her records in all
 * labs agree, and which kind of mismatch it is if they do not.
 *
 * It writes a candidate list (CSV) with `confirmedNumber`, `confirmedBy` and `confirmedOn` left
 * EMPTY. A person phones the patient on the new number, confirms her name and date of birth, and
 * fills those three columns in for the patients who confirmed. The repair script
 * (`repair-login-phones`) then changes only those rows. The CSV holds ids and the last four digits
 * of numbers only.
 *
 * Run the check BEFORE `enable-patient-login`: the enable script builds a new login from the
 * account's number, so an account whose number is stale would get a login on the old number.
 *
 * Run:  pnpm backfill:classify-login-phones
 * Output folder: `LOGIN_PHONE_AUDIT_DIR` (default: the current folder).
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';

import { AppModule } from '../src/app.module';
import { PatientLoginPhoneRepairService } from '../src/modules/patient/patient-login-phone-repair.service';

const logger = new Logger('ClassifyLoginPhones');

/** Classes a person can act on, and classes that need a human decision first. */
const ACT = [
  'stale_identity_all_records_agree',
  'stale_identity_one_record',
  'partly_updated',
  'login_lags_identity',
];

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const report = await app.get(PatientLoginPhoneRepairService).classify();

    const dir = process.env.LOGIN_PHONE_AUDIT_DIR ?? process.cwd();
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(dir, `login-phone-candidates-${stamp}.csv`);
    const header =
      'patientId,tenantId,class,identityLast4,loginLast4,recordNumberLast4s,labs,namesDiffer,sameLabDuplicate,lastLoginAt,confirmedNumber,confirmedBy,confirmedOn';
    const lines = report.accounts
      .filter(
        (a) => a.class !== 'in_sync' && a.class !== 'no_valid_record_number',
      )
      .map((a) =>
        [
          a.patientId,
          a.tenantId,
          a.class,
          a.identityLast4 ?? '',
          a.loginLast4 ?? '',
          a.recordNumbers.map((n) => n.slice(-4)).join('|'),
          a.labs,
          a.namesDiffer,
          a.sameLabDuplicate,
          a.lastLoginAt ?? '',
          '',
          '',
          '',
        ].join(','),
      );
    writeFileSync(file, [header, ...lines].join('\n') + '\n', 'utf8');

    const total = report.accounts.length;
    const counts = Object.entries(report.counts)
      .filter(([, n]) => n > 0)
      .map(([c, n]) => `${c}=${n}`)
      .join(', ');
    const actOn = ACT.reduce(
      (sum, c) => sum + (report.counts as Record<string, number>)[c]!,
      0,
    );
    logger.log(
      `Checked ${total} accounts: ${counts || 'none'}. ` +
        `${actOn} can be confirmed and repaired; ${report.counts.records_disagree} need a human decision first ` +
        `(her records hold several different numbers). Candidate list (no names, emails or full numbers): ${file}`,
    );
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
