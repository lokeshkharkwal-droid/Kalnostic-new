import { Injectable, Logger } from '@nestjs/common';
import { PatientStatus } from '@prisma/client';
import { isValidPhone, normalizePhone } from '../../common/utils/phone.util';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Repair of patients whose LOGIN number is stale: her patient record holds a new number but her
 * platform account and login still hold the old one (decided 2026-11-30).
 *
 * Two parts:
 * 1. {@link PatientLoginPhoneRepairService.classify}: READ-ONLY. Compares, for every account, the
 *    number on her account, the number on her login and the numbers on her records in all labs,
 *    and says which kind of mismatch it is (if any).
 * 2. {@link PatientLoginPhoneRepairService.repair}: changes ONLY accounts that a person confirmed
 *    (an approved list: "this patient confirmed this number"). Detection alone never changes
 *    anything. Every safety check is enforced here; each account is one transaction; a run is
 *    safe to repeat. Dry run unless `apply` is true.
 *
 * The number on a lab record is only EVIDENCE of the right number (it can be a typo, a second
 * contact number, or a different person), never proof. That is why a person confirms first.
 */

/** What kind of mismatch (if any) an account has. */
export type AccountClass =
  /** A staff or hybrid account: never repaired here. */
  | 'staff_account'
  /** The account is deleted or switched off. */
  | 'person_deleted_or_inactive'
  /** None of her records has a valid mobile. */
  | 'no_valid_record_number'
  /** Her account has no phone (a PTL- or email-only login) but a record has a valid mobile. */
  | 'phone_not_added'
  /** Her account already holds the new number but her login still holds an old one. */
  | 'login_lags_identity'
  /** Her account's phone is stored in a non-normalised form (for example 11 digits). */
  | 'identity_phone_not_normalised'
  | 'in_sync'
  /** Some labs hold her account's number, others a different one. */
  | 'partly_updated'
  /** Exactly one record, and it holds a different number. */
  | 'stale_identity_one_record'
  /** Several records, all holding the same number, which differs from her account's. */
  | 'stale_identity_all_records_agree'
  /** Her records hold several numbers and her account matches none of them. */
  | 'records_disagree';

/** One of her active primary patient records, in any lab. */
export interface RecordFacts {
  patientId: string;
  tenantId: string;
  firstName: string;
  mobile: string | null;
}

/** Everything the classification needs about one account. */
export interface AccountFacts {
  identityPhoneRaw: string | null;
  loginPhoneRaw: string | null;
  isStaff: boolean;
  personDeleted: boolean;
  personActive: boolean;
  records: RecordFacts[];
}

/** The result of {@link classifyAccount}. */
export interface AccountClassification {
  class: AccountClass;
  /** The distinct VALID record numbers (normalised), sorted. */
  recordNumbers: string[];
  /** Two records of one lab share the account. */
  sameLabDuplicate: boolean;
  /** Her first name differs between records (letter case and spaces ignored). */
  namesDiffer: boolean;
}

const nameKey = (s: string): string =>
  s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Classify one account. Pure: compares normalised numbers only (digits, last 10), the same key
 * registration uses.
 * @param f the facts about her account, login and records
 */
export function classifyAccount(f: AccountFacts): AccountClassification {
  const nums = [
    ...new Set(
      f.records
        .map((r) => normalizePhone(r.mobile))
        .filter((n) => isValidPhone(n)),
    ),
  ].sort();
  const perLab = new Map<string, number>();
  for (const r of f.records) {
    perLab.set(r.tenantId, (perLab.get(r.tenantId) ?? 0) + 1);
  }
  const sameLabDuplicate = [...perLab.values()].some((n) => n > 1);
  const namesDiffer =
    new Set(f.records.map((r) => nameKey(r.firstName))).size > 1;
  const idp = f.identityPhoneRaw ? normalizePhone(f.identityPhoneRaw) : null;
  const lp = f.loginPhoneRaw ? normalizePhone(f.loginPhoneRaw) : null;

  let cls: AccountClass;
  if (f.isStaff) cls = 'staff_account';
  else if (f.personDeleted || !f.personActive)
    cls = 'person_deleted_or_inactive';
  else if (nums.length === 0) cls = 'no_valid_record_number';
  else if (!idp) cls = 'phone_not_added';
  else if (lp && lp !== idp) cls = 'login_lags_identity';
  else if (f.identityPhoneRaw !== idp) cls = 'identity_phone_not_normalised';
  else if (nums.length === 1 && nums[0] === idp) cls = 'in_sync';
  else if (nums.includes(idp) && nums.length > 1) cls = 'partly_updated';
  else if (!nums.includes(idp) && nums.length === 1 && f.records.length === 1)
    cls = 'stale_identity_one_record';
  else if (!nums.includes(idp) && nums.length === 1)
    cls = 'stale_identity_all_records_agree';
  else cls = 'records_disagree';
  return { class: cls, recordNumbers: nums, sameLabDuplicate, namesDiffer };
}

/** Why an approved row was not changed. */
export type RepairSkipReason =
  | 'patient_not_found'
  | 'invalid_new_number'
  | 'staff_account'
  | 'person_deleted_or_inactive'
  | 'record_does_not_hold_the_confirmed_number'
  | 'phone_not_added_yet'
  | 'already_in_sync'
  | 'same_lab_has_two_records_on_this_account'
  | 'first_names_differ_across_records'
  | 'records_disagree'
  | 'new_number_already_in_use_by_another_account'
  | 'login_and_identity_disagree';

/** What the repair would do for one approved row. */
export type RepairDecision =
  | { fix: 'identity_and_login' | 'login_only' }
  | { skip: RepairSkipReason };

/**
 * Decide, with every safety check, whether an approved number may be applied to an account.
 * Pure. The first failing check wins.
 * @param f the facts about her account, login and ALL her records
 * @param confirmed the number a person confirmed (any format)
 * @param confirmingPatientId the record the approval came from
 * @param numberHeldElsewhere true when ANOTHER patient account (a deleted one included) or
 *   another patient login already holds the confirmed number (a staff account is no holder)
 */
export function decideRepair(
  f: AccountFacts,
  confirmed: string,
  confirmingPatientId: string,
  numberHeldElsewhere: boolean,
): RepairDecision {
  const n = normalizePhone(confirmed);
  if (!isValidPhone(n)) return { skip: 'invalid_new_number' };
  if (f.isStaff) return { skip: 'staff_account' };
  if (f.personDeleted || !f.personActive)
    return { skip: 'person_deleted_or_inactive' };
  const confirming = f.records.find((r) => r.patientId === confirmingPatientId);
  if (!confirming || normalizePhone(confirming.mobile) !== n)
    return { skip: 'record_does_not_hold_the_confirmed_number' };
  const idp = f.identityPhoneRaw ? normalizePhone(f.identityPhoneRaw) : null;
  const lp = f.loginPhoneRaw ? normalizePhone(f.loginPhoneRaw) : null;
  if (!idp) return { skip: 'phone_not_added_yet' };
  if (idp === n && (lp === null || lp === n))
    return { skip: 'already_in_sync' };
  const c = classifyAccount(f);
  if (c.sameLabDuplicate)
    return { skip: 'same_lab_has_two_records_on_this_account' };
  if (c.namesDiffer) return { skip: 'first_names_differ_across_records' };
  if (c.recordNumbers.some((x) => x !== idp && x !== n))
    return { skip: 'records_disagree' };
  if (numberHeldElsewhere)
    return { skip: 'new_number_already_in_use_by_another_account' };
  if (idp === n) {
    // her account already moved; only her login still holds an old number
    return f.loginPhoneRaw && lp !== n
      ? { fix: 'login_only' }
      : { skip: 'already_in_sync' };
  }
  if (lp && lp !== idp) return { skip: 'login_and_identity_disagree' };
  return { fix: 'identity_and_login' };
}

/** One account in the classifier's report. */
export interface ClassifiedAccount extends AccountClassification {
  personId: string;
  /** The record to confirm with: the one whose number differs from her account's. */
  patientId: string;
  tenantId: string;
  identityLast4: string | null;
  loginLast4: string | null;
  labs: number;
  lastLoginAt: string | null;
}

/** The classifier's report. */
export interface ClassifyReport {
  accounts: ClassifiedAccount[];
  counts: Record<AccountClass, number>;
}

/** One approved row: a person confirmed that this patient's number is `confirmedNumber`. */
export interface ApprovedRow {
  patientId: string;
  tenantId: string;
  confirmedNumber: string;
  confirmedBy: string;
  confirmedOn: string;
}

/** One line of the repair audit. It holds FULL numbers so a change can be undone: keep it private. */
export interface RepairEntry {
  patientId: string;
  tenantId: string;
  personId: string | null;
  outcome: 'fixed' | 'would_fix' | 'skipped' | 'error';
  kind?: 'identity_and_login' | 'login_only';
  reason?: RepairSkipReason | 'error';
  oldIdentityPhone?: string | null;
  oldLoginPhone?: string | null;
  newNumber: string;
  confirmedBy: string;
  confirmedOn: string;
  /** Per lab, the records moved to the new number (only with `propagate`). */
  propagated?: Array<{ tenantId: string; updated?: number; blocked?: string }>;
  detail?: string;
}

/** The repair's report, also written to the audit file by the script. */
export interface RepairReport {
  apply: boolean;
  propagate: boolean;
  startedAt: string;
  finishedAt: string;
  approved: number;
  fixed: number;
  skipped: Record<string, number>;
  errors: number;
  entries: RepairEntry[];
}

const CLASSES: AccountClass[] = [
  'staff_account',
  'person_deleted_or_inactive',
  'no_valid_record_number',
  'phone_not_added',
  'login_lags_identity',
  'identity_phone_not_normalised',
  'in_sync',
  'partly_updated',
  'stale_identity_one_record',
  'stale_identity_all_records_agree',
  'records_disagree',
];

@Injectable()
export class PatientLoginPhoneRepairService {
  private readonly logger = new Logger(PatientLoginPhoneRepairService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * READ-ONLY. Classify every account that has at least one active, non-DRAFT, non-family patient
   * record. Reads each lab inside its own scope, so it works under the admin role and under a
   * row-level-secured role alike.
   * @returns every account with its class, plus the count per class
   */
  async classify(): Promise<ClassifyReport> {
    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    const byPerson = new Map<string, RecordFacts[]>();
    for (const { id: tenantId } of tenants) {
      const rows = await this.prisma.withTenant(
        tenantId,
        (tx) =>
          tx.patient.findMany({
            where: {
              tenantId,
              deletedAt: null,
              isFamilyMember: false,
              isActive: true,
              status: { not: PatientStatus.DRAFT },
              personId: { not: null },
            },
            select: { id: true, personId: true, firstName: true, mobile: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          }),
        { timeout: 60_000 },
      );
      for (const r of rows) {
        if (!r.personId) continue;
        const list = byPerson.get(r.personId) ?? [];
        list.push({
          patientId: r.id,
          tenantId,
          firstName: r.firstName,
          mobile: r.mobile,
        });
        byPerson.set(r.personId, list);
      }
    }
    const ids = [...byPerson.keys()];
    const [persons, logins] = await Promise.all([
      this.prisma.person.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          phone: true,
          isStaff: true,
          isActive: true,
          deletedAt: true,
        },
      }),
      this.prisma.personCredentials.findMany({
        where: { personId: { in: ids }, deletedAt: null },
        select: { personId: true, phone: true, lastLoginAt: true },
      }),
    ]);
    const personById = new Map(persons.map((p) => [p.id, p]));
    const loginById = new Map(logins.map((l) => [l.personId, l]));

    const counts = Object.fromEntries(CLASSES.map((c) => [c, 0])) as Record<
      AccountClass,
      number
    >;
    const accounts: ClassifiedAccount[] = [];
    for (const [personId, records] of byPerson) {
      const person = personById.get(personId);
      if (!person) continue;
      const login = loginById.get(personId);
      const c = classifyAccount({
        identityPhoneRaw: person.phone,
        loginPhoneRaw: login?.phone ?? null,
        isStaff: person.isStaff,
        personDeleted: person.deletedAt !== null,
        personActive: person.isActive,
        records,
      });
      counts[c.class]++;
      const idp = person.phone ? normalizePhone(person.phone) : null;
      // the record to confirm with: the one whose number differs from her account's
      const confirming =
        records.find((r) => {
          const n = normalizePhone(r.mobile);
          return isValidPhone(n) && n !== idp;
        }) ?? records[0]!;
      accounts.push({
        ...c,
        personId,
        patientId: confirming.patientId,
        tenantId: confirming.tenantId,
        identityLast4: person.phone ? person.phone.slice(-4) : null,
        loginLast4: login?.phone ? login.phone.slice(-4) : null,
        labs: new Set(records.map((r) => r.tenantId)).size,
        lastLoginAt: login?.lastLoginAt
          ? login.lastLoginAt.toISOString()
          : null,
      });
    }
    return { accounts, counts };
  }

  /**
   * Apply the numbers a person confirmed. For each approved row the safety checks of
   * {@link decideRepair} run first; the first failure skips the row with its reason. A row that
   * passes is applied in ONE transaction: her account is locked, then her account's phone and her
   * login's phone are changed together by conditional writes ("only if still the old number").
   * With `propagate`, her records in each lab that still hold the OLD number are moved to the
   * new one too, each lab on its own (a lab that cannot follow is reported, never forced).
   * One row failing never stops the others. Dry run unless `apply` is true.
   * @param approved the rows a person confirmed
   * @param options `apply` writes; `propagate` also moves her other labs' records
   * @returns what was done (or, in a dry run, would be done), one entry per approved row
   */
  async repair(
    approved: ApprovedRow[],
    options: { apply: boolean; propagate: boolean },
  ): Promise<RepairReport> {
    const startedAt = new Date().toISOString();
    const report: RepairReport = {
      apply: options.apply,
      propagate: options.propagate,
      startedAt,
      finishedAt: startedAt,
      approved: approved.length,
      fixed: 0,
      skipped: {},
      errors: 0,
      entries: [],
    };
    for (const row of approved) {
      try {
        report.entries.push(await this.repairOne(row, options, report));
      } catch (e) {
        report.errors++;
        report.entries.push({
          patientId: row.patientId,
          tenantId: row.tenantId,
          personId: null,
          outcome: 'error',
          reason: 'error',
          newNumber: normalizePhone(row.confirmedNumber),
          confirmedBy: row.confirmedBy,
          confirmedOn: row.confirmedOn,
          detail: e instanceof Error ? e.message : String(e),
        });
        this.logger.error(
          `Repair for patient ${row.patientId} failed and was skipped: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    report.finishedAt = new Date().toISOString();
    return report;
  }

  /** One approved row: load her, decide, and (when applying) change her. */
  private async repairOne(
    row: ApprovedRow,
    options: { apply: boolean; propagate: boolean },
    report: RepairReport,
  ): Promise<RepairEntry> {
    const n = normalizePhone(row.confirmedNumber);
    const base = {
      patientId: row.patientId,
      tenantId: row.tenantId,
      newNumber: n,
      confirmedBy: row.confirmedBy,
      confirmedOn: row.confirmedOn,
    };
    const skip = (
      reason: RepairSkipReason,
      personId: string | null,
    ): RepairEntry => {
      report.skipped[reason] = (report.skipped[reason] ?? 0) + 1;
      return { ...base, personId, outcome: 'skipped', reason };
    };

    const patient = await this.prisma.withTenant(row.tenantId, (tx) =>
      tx.patient.findFirst({
        where: {
          id: row.patientId,
          tenantId: row.tenantId,
          deletedAt: null,
          isFamilyMember: false,
        },
        select: { personId: true },
      }),
    );
    if (!patient?.personId) {
      return skip('patient_not_found', null);
    }
    const personId = patient.personId;
    const [person, login, enrolments] = await Promise.all([
      this.prisma.person.findUnique({
        where: { id: personId },
        select: {
          phone: true,
          isStaff: true,
          isActive: true,
          deletedAt: true,
        },
      }),
      this.prisma.personCredentials.findFirst({
        where: { personId, deletedAt: null },
        select: { phone: true },
      }),
      this.prisma.personTenantEnrollment.findMany({
        where: { personId, deletedAt: null },
        select: { tenantId: true },
      }),
    ]);
    if (!person) {
      return skip('patient_not_found', personId);
    }
    const labs = new Set<string>([
      row.tenantId,
      ...enrolments.map((e) => e.tenantId),
    ]);
    const records: RecordFacts[] = [];
    for (const lab of labs) {
      const rows = await this.prisma.withTenant(lab, (tx) =>
        tx.patient.findMany({
          where: {
            personId,
            tenantId: lab,
            deletedAt: null,
            isFamilyMember: false,
          },
          select: { id: true, firstName: true, mobile: true },
        }),
      );
      for (const r of rows) {
        records.push({
          patientId: r.id,
          tenantId: lab,
          firstName: r.firstName,
          mobile: r.mobile,
        });
      }
    }
    const facts: AccountFacts = {
      identityPhoneRaw: person.phone,
      loginPhoneRaw: login?.phone ?? null,
      isStaff: person.isStaff,
      personDeleted: person.deletedAt !== null,
      personActive: person.isActive,
      records,
    };
    // Any PATIENT-side holder counts: another live or DELETED patient account, or another
    // patient login. A staff account with the same number is no holder (phone is unique per
    // account type). The numbers are compared in their normalised form so an old, unnormalised
    // row is still found.
    const held = isValidPhone(n)
      ? await this.numberHeldElsewhere(personId, n)
      : false;
    const decision = decideRepair(
      facts,
      row.confirmedNumber,
      row.patientId,
      held,
    );
    if ('skip' in decision) {
      return skip(decision.skip, personId);
    }

    const oldIdentity = person.phone;
    const oldLogin = login?.phone ?? null;
    const entry: RepairEntry = {
      ...base,
      personId,
      outcome: options.apply ? 'fixed' : 'would_fix',
      kind: decision.fix,
      oldIdentityPhone: oldIdentity,
      oldLoginPhone: oldLogin,
    };
    if (!options.apply) {
      report.fixed++;
      return entry;
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "persons" WHERE "id" = ${personId} FOR UPDATE`;
      if (decision.fix === 'identity_and_login') {
        const moved = await tx.person.updateMany({
          where: { id: personId, phone: oldIdentity },
          data: { phone: n },
        });
        if (moved.count === 0) {
          throw new Error('her account changed while the repair ran');
        }
      }
      // Only a login that HAS a phone follows. A login with no phone (an email or PTL- login, or the
      // fallback of F5) is left exactly as it is: the repair never adds a sign-in handle.
      if (login && oldLogin) {
        const moved = await tx.personCredentials.updateMany({
          where: { personId, phone: oldLogin },
          data: { phone: n },
        });
        if (moved.count === 0) {
          throw new Error('her login changed while the repair ran');
        }
      }
    });
    report.fixed++;
    if (options.propagate) {
      const replaced = normalizePhone(
        decision.fix === 'login_only' ? oldLogin : oldIdentity,
      );
      entry.propagated = await this.propagate(personId, labs, replaced, n);
    }
    return entry;
  }

  /**
   * Is the number held by a PATIENT account other than hers, or by another patient login?
   * Normalised compare. Staff accounts and staff logins are not holders (phone is unique per
   * account type).
   */
  private async numberHeldElsewhere(
    personId: string,
    n: string,
  ): Promise<boolean> {
    const [accounts, logins] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "persons"
         WHERE "id" <> ${personId}
           AND "is_patient"
           AND right(regexp_replace(coalesce("phone", ''), '\\D', '', 'g'), 10) = ${n}
         LIMIT 1`,
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "person_credentials"
         WHERE "person_id" <> ${personId}
           AND "account_kind" = 'PATIENT'::"AccountKind"
           AND right(regexp_replace(coalesce("phone", ''), '\\D', '', 'g'), 10) = ${n}
         LIMIT 1`,
    ]);
    return accounts.length > 0 || logins.length > 0;
  }

  /**
   * Move her primary records that still hold the number that was replaced to the new number,
   * one lab at a time inside that lab's scope. A lab where that is not possible (for example
   * another active patient of the lab already has the number) is reported, not forced. Family
   * records are never touched.
   */
  private async propagate(
    personId: string,
    labs: Set<string>,
    replaced: string,
    n: string,
  ): Promise<Array<{ tenantId: string; updated?: number; blocked?: string }>> {
    const out: Array<{ tenantId: string; updated?: number; blocked?: string }> =
      [];
    for (const lab of labs) {
      try {
        const updated = await this.prisma.withTenant(lab, async (tx) => {
          const rows = await tx.patient.findMany({
            where: {
              personId,
              tenantId: lab,
              deletedAt: null,
              isFamilyMember: false,
            },
            select: { id: true, mobile: true },
          });
          const ids = rows
            .filter((r) => normalizePhone(r.mobile) === replaced)
            .map((r) => r.id);
          if (ids.length === 0) return 0;
          const done = await tx.patient.updateMany({
            where: { id: { in: ids }, tenantId: lab },
            data: { mobile: n },
          });
          return done.count;
        });
        out.push({ tenantId: lab, updated });
      } catch (e) {
        out.push({
          tenantId: lab,
          blocked: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return out;
  }
}
