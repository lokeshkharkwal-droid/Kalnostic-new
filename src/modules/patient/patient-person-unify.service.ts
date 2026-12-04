import { Injectable, Logger } from '@nestjs/common';
import { AccountKind, PatientStatus, Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { isValidPhone, normalizePhone } from '../../common/utils/phone.util';
import { patientSidePersons } from '../../common/utils/account-kind.util';
import { PrismaService } from '../../prisma/prisma.service';

/** Why a patient was left alone by the unify step. */
export type UnifySkipReason =
  | 'no_valid_phone'
  | 'phone_held_by_deleted_person'
  | 'phone_held_by_staff_person'
  | 'same_lab_conflict'
  | 'already_linked'
  | 'error';

/** What the step did (or, in a dry run, would do) for one patient. */
export type UnifyAction = 'link_existing' | 'create_and_link' | 'skip';

/**
 * One audit line. Deliberately holds NO name, email or full phone number: only ids
 * and the last four digits, so the audit file can be kept and shared safely.
 */
export interface UnifyEntry {
  patientId: string;
  tenantId: string;
  phoneLast4: string | null;
  action: UnifyAction;
  /** The Person linked (apply) or that would be linked; `null` when a new one would be created in a dry run. */
  personId: string | null;
  reason?: UnifySkipReason;
}

/** The result of one run, also written to the audit file by the script. */
export interface UnifyReport {
  apply: boolean;
  startedAt: string;
  finishedAt: string;
  /** Patients examined: active, not DRAFT, not deleted, not family, with no Person yet. */
  scanned: number;
  /**
   * Patients left out on purpose because they are saved as DRAFT or marked inactive (decided
   * 2026-11-30). Not part of `scanned`. Run the step again once a draft is completed.
   */
  leftOutDraftOrInactive: number;
  /** Patients linked to a Person that already existed (would be linked, in a dry run). */
  linkedToExisting: number;
  /**
   * New Persons created (would be created, in a dry run). In a real run a Person is counted
   * only when THIS run created it, never one found because another run made it first.
   */
  personsCreated: number;
  /** Patients linked to a Person created in this run (would be linked, in a dry run). */
  linkedToNew: number;
  skipped: Record<UnifySkipReason, number>;
  errors: number;
  entries: UnifyEntry[];
}

/** The patient fields the step reads. */
interface Candidate {
  id: string;
  tenantId: string;
  mobile: string | null;
  email: string | null;
  salutation: string | null;
  firstName: string;
  middleName: string | null;
  lastName: string | null;
  gender: string | null;
  bloodGroup: string | null;
  createdAt: Date;
}

/**
 * One-off backfill: join patients of different labs who are the same person, by their
 * VALID PHONE NUMBER ONLY, so that an old patient seen at two labs ends up with one
 * platform `Person` (and therefore one login in the all-labs portal), exactly like a
 * patient registered today. It replaces the older `backfill-patient-persons` script.
 *
 * Rules (decided 2026-11-29):
 * - **Phone only.** Never matches or attaches by email. A new `Person` gets the patient's
 *   email only when no Person or login holds it (any letter case), so it can never be
 *   taken from someone else.
 * - Only a cleaned, valid 10-digit mobile counts (`+91 98765 43210` and `9876543210` are
 *   the same number).
 * - **Skips** a phone held by a soft-deleted Person (a removed identity is never
 *   resurrected) and a phone held by a **staff** Person (so a patient never shares a staff
 *   member's login and password). Those patients are left for `enable-patient-login`,
 *   which gives them a separate Person.
 * - **Skips same-lab conflicts**: it never puts two active non-family patients of one lab
 *   on one Person (registration refuses that too, and edits stop moving the login when it
 *   happens).
 * - **Leaves out patients saved as DRAFT or marked inactive** (decided 2026-11-30): they are not
 *   joined to any Person. They are counted in the report; once a draft is completed (or a patient
 *   is reactivated) run this step again, it is safe to repeat.
 * - Family members are never touched. Existing links are never changed.
 * - Creates **no logins and no enrolments**: run `enable-patient-login` afterwards.
 * - A new Person copies only name, gender, blood group, phone and (if free) email: not the
 *   date of birth (often an estimate), not Aadhaar or PAN.
 *
 * Safe to repeat: a linked patient is no longer a candidate, a Person created by an
 * interrupted run is found again by its phone, and every link is a conditional write. A
 * failure in one phone group is logged and the run continues with the next. Dry run unless
 * `apply` is true. Works under the admin role and under a row-level-secured role, because
 * every patient read and write runs inside its own lab's tenant scope.
 */
@Injectable()
export class PatientPersonUnifyService {
  private readonly logger = new Logger(PatientPersonUnifyService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Run the step over every lab.
   * @param options `apply: true` writes; otherwise nothing is written
   * @returns what was done (or would be done), with one audit entry per patient
   */
  async unify(options: { apply: boolean }): Promise<UnifyReport> {
    const startedAt = new Date().toISOString();
    const report: UnifyReport = {
      apply: options.apply,
      startedAt,
      finishedAt: startedAt,
      scanned: 0,
      leftOutDraftOrInactive: 0,
      linkedToExisting: 0,
      personsCreated: 0,
      linkedToNew: 0,
      skipped: {
        no_valid_phone: 0,
        phone_held_by_deleted_person: 0,
        phone_held_by_staff_person: 0,
        same_lab_conflict: 0,
        already_linked: 0,
        error: 0,
      },
      errors: 0,
      entries: [],
    };

    const groups = await this.collectGroups(report);
    const ordered = [...groups.entries()].sort(
      (a, b) =>
        (a[1][0]?.createdAt.getTime() ?? 0) -
        (b[1][0]?.createdAt.getTime() ?? 0),
    );
    for (const [phone, rows] of ordered) {
      try {
        await this.processGroup(phone, rows, options.apply, report);
      } catch (e) {
        report.errors++;
        // A patient that already has an audit line (linked before the failure) keeps it: one
        // line per patient. Only the patients without an outcome yet are marked as failed.
        const done = new Set(report.entries.map((x) => x.patientId));
        for (const row of rows) {
          if (!done.has(row.id)) {
            this.skip(report, row, phone, 'error');
          }
        }
        this.logger.error(
          `Phone group ending ${phone.slice(-4)} failed and was skipped: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    report.finishedAt = new Date().toISOString();
    return report;
  }

  /**
   * Read, lab by lab and inside each lab's tenant scope, the patients that have no Person,
   * and group them across labs by cleaned phone. Patients without a valid phone are
   * recorded as skipped.
   */
  private async collectGroups(
    report: UnifyReport,
  ): Promise<Map<string, Candidate[]>> {
    const groups = new Map<string, Candidate[]>();
    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    for (const { id: tenantId } of tenants) {
      // Drafts and inactive patients are left out (decided 2026-11-30); count them so the
      // report says how many were skipped on purpose.
      report.leftOutDraftOrInactive += await this.prisma.withTenant(
        tenantId,
        (tx) =>
          tx.patient.count({
            where: {
              tenantId,
              deletedAt: null,
              isFamilyMember: false,
              personId: null,
              OR: [{ isActive: false }, { status: PatientStatus.DRAFT }],
            },
          }),
        { timeout: 60_000 },
      );
      const rows = (await this.prisma.withTenant(
        tenantId,
        (tx) =>
          tx.patient.findMany({
            where: {
              tenantId,
              deletedAt: null,
              isFamilyMember: false,
              personId: null,
              isActive: true,
              status: { not: PatientStatus.DRAFT },
            },
            select: {
              id: true,
              tenantId: true,
              mobile: true,
              email: true,
              salutation: true,
              firstName: true,
              middleName: true,
              lastName: true,
              gender: true,
              bloodGroup: true,
              createdAt: true,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          }),
        { timeout: 60_000 },
      )) as Candidate[];
      for (const row of rows) {
        report.scanned++;
        const phone = normalizePhone(row.mobile);
        if (!isValidPhone(phone)) {
          this.skip(report, row, phone, 'no_valid_phone');
          continue;
        }
        const group = groups.get(phone) ?? [];
        group.push(row);
        groups.set(phone, group);
      }
    }
    // Earliest patient first, across labs: she decides the new Person's details and, inside
    // one lab, she is the one that keeps the link.
    for (const group of groups.values()) {
      group.sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      );
    }
    return groups;
  }

  /** Decide and (when applying) carry out the linking of one phone group. */
  private async processGroup(
    phone: string,
    rows: Candidate[],
    apply: boolean,
    report: UnifyReport,
  ): Promise<void> {
    // Patient side only (a staff-only account with the same number is not a holder: phone
    // is unique per account type), so at most one row can match.
    const existing = await this.prisma.person.findFirst({
      where: patientSidePersons({ phone }),
      select: { id: true, deletedAt: true, isStaff: true },
    });
    if (existing?.deletedAt) {
      rows.forEach((r) =>
        this.skip(report, r, phone, 'phone_held_by_deleted_person'),
      );
      return;
    }
    if (existing?.isStaff) {
      rows.forEach((r) =>
        this.skip(report, r, phone, 'phone_held_by_staff_person'),
      );
      return;
    }

    // Labs that already have an active non-family patient on this Person: linking another
    // one there would put two patients of one lab on one Person.
    // The group's own patients never count against themselves: one that another run linked a
    // moment ago is "already linked" (decided below), not a same-lab conflict.
    const takenLabs = new Set<string>();
    const ownIds = rows.map((r) => r.id);
    if (existing) {
      for (const tenantId of new Set(rows.map((r) => r.tenantId))) {
        const already = await this.prisma.withTenant(tenantId, (tx) =>
          tx.patient.count({
            where: {
              tenantId,
              personId: existing.id,
              deletedAt: null,
              isFamilyMember: false,
              id: { notIn: ownIds },
            },
          }),
        );
        if (already > 0) {
          takenLabs.add(tenantId);
        }
      }
    }
    const eligible: Candidate[] = [];
    for (const row of rows) {
      if (takenLabs.has(row.tenantId)) {
        this.skip(report, row, phone, 'same_lab_conflict');
        continue;
      }
      takenLabs.add(row.tenantId); // the earliest patient of a lab wins
      eligible.push(row);
    }
    if (eligible.length === 0) {
      return;
    }

    let personId: string | null = existing?.id ?? null;
    let createdHere = !existing;
    if (createdHere) {
      if (apply) {
        const made = await this.createPerson(phone, eligible[0]!);
        personId = made.id;
        // Count a Person only when THIS run created it. If a simultaneous run made it first
        // we reuse it: the patients are linked to an existing Person.
        createdHere = made.created;
        if (made.created) {
          report.personsCreated++;
        }
      } else {
        report.personsCreated++;
      }
    }

    for (const row of eligible) {
      if (!apply) {
        this.entry(report, row, phone, {
          action: createdHere ? 'create_and_link' : 'link_existing',
          personId,
        });
        this.countLinked(report, createdHere);
        continue;
      }
      const linked = await this.prisma.withTenant(row.tenantId, (tx) =>
        tx.patient.updateMany({
          where: { id: row.id, tenantId: row.tenantId, personId: null },
          data: { personId: personId! },
        }),
      );
      if (linked.count === 0) {
        // Another run or request linked her in the meantime: nothing to do.
        this.skip(report, row, phone, 'already_linked');
        continue;
      }
      this.entry(report, row, phone, {
        action: createdHere ? 'create_and_link' : 'link_existing',
        personId,
      });
      this.countLinked(report, createdHere);
    }
  }

  private countLinked(report: UnifyReport, toNewPerson: boolean): void {
    if (toNewPerson) {
      report.linkedToNew++;
    } else {
      report.linkedToExisting++;
    }
  }

  /**
   * Create the Person for a phone from the earliest patient. If a simultaneous request
   * created it first (phone unique), use that one; if the email was taken at the same
   * moment, create it without the email.
   */
  private async createPerson(
    phone: string,
    from: Candidate,
  ): Promise<{ id: string; created: boolean }> {
    let email = await this.freeEmail(from.email);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const created = await this.prisma.person.create({
          data: {
            platformMrn: this.generatePlatformMrn(),
            salutation: from.salutation,
            firstName: from.firstName,
            middleName: from.middleName,
            lastName: from.lastName,
            gender: from.gender as never,
            bloodGroup: from.bloodGroup as never,
            phone,
            email,
            ownerTenantId: from.tenantId,
            isPatient: true,
          },
          select: { id: true },
        });
        return { id: created.id, created: true };
      } catch (e) {
        if (
          !(
            e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2002'
          )
        ) {
          throw e;
        }
        const target = JSON.stringify(e.meta?.target ?? '');
        if (target.includes('phone')) {
          const winner = await this.prisma.person.findFirst({
            where: patientSidePersons({ phone }),
            select: { id: true, deletedAt: true, isStaff: true },
          });
          if (winner && !winner.deletedAt && !winner.isStaff) {
            return { id: winner.id, created: false };
          }
          throw e;
        }
        if (target.includes('email') && email) {
          email = null;
          continue;
        }
        throw e;
      }
    }
    throw new Error('person creation did not settle');
  }

  /**
   * The email when neither a PATIENT person nor a patient login holds it in any letter case,
   * else null. A staff account with the same email is no holder (unique per account type).
   */
  private async freeEmail(email: string | null): Promise<string | null> {
    const trimmed = email?.trim();
    if (!trimmed) {
      return null;
    }
    const same = { equals: trimmed, mode: 'insensitive' as const };
    const [person, login] = await Promise.all([
      this.prisma.person.findFirst({
        where: patientSidePersons({ email: same }),
        select: { id: true },
      }),
      this.prisma.personCredentials.findFirst({
        where: { email: same, accountKind: AccountKind.PATIENT },
        select: { id: true },
      }),
    ]);
    return person || login ? null : trimmed;
  }

  private skip(
    report: UnifyReport,
    row: Candidate,
    phone: string,
    reason: UnifySkipReason,
  ): void {
    report.skipped[reason]++;
    this.entry(report, row, phone, { action: 'skip', personId: null, reason });
  }

  private entry(
    report: UnifyReport,
    row: Candidate,
    phone: string,
    detail: Pick<UnifyEntry, 'action' | 'personId' | 'reason'>,
  ): void {
    report.entries.push({
      patientId: row.id,
      tenantId: row.tenantId,
      phoneLast4: phone ? phone.slice(-4) : null,
      ...detail,
    });
  }

  /** Generate a globally-unique platform MRN: `KAL-YYYYMMDD-XXXXXXXX`. */
  private generatePlatformMrn(): string {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    return `KAL-${ymd}-${randomBytes(4).toString('hex').toUpperCase()}`;
  }
}
