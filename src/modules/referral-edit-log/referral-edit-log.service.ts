import { Injectable } from '@nestjs/common';
import { Prisma, ReferralEditLog, ReferralType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult, paginated } from '../../common/dto/response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import type { ListAssignmentChange } from '../referral-list/entities/referral-list.entity';
import { ReferralEditLogEntry } from './entities/referral-edit-log.entity';
import {
  EXPERIENCE_PROPS,
  QUALIFICATION_PROPS,
  REFERRAL_EDIT_TRACKED_FIELDS,
} from './constants/tracked-fields.constant';
import {
  diffTrackedFields,
  listAssignmentChangedFields,
  projectChildRows,
} from './referral-edit-log.diff';

/** Default / maximum page size of an Edit History Log page. */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/** Input for recording one saved referral edit. */
export interface RecordReferralEditInput {
  tenantId: string;
  /** The actor's active branch (null for tenant-level actors). */
  branchId: string | null;
  /** Person id of the user who saved the edit. */
  actorId: string | null;
  referralType: ReferralType;
  referralId: string;
  /** Keys of the fields whose stored value changed (may be empty). */
  changedFields: string[];
}

/** Input for recording a referral edit from its before/after rows. */
export interface RecordReferralChangesInput extends Omit<
  RecordReferralEditInput,
  'changedFields'
> {
  /** The referral row read inside the update tx BEFORE the write. */
  before: object;
  /** The referral row returned by the write (same shape/includes as `before`). */
  after: object;
  /** Outcome of re-applying the per-branch Lab Test / Lab Panel List, if any. */
  lists?: ListAssignmentChange | null;
}

/**
 * Edit History Log of the four referral registries (Referring Panel, Referral
 * Doctor, External Referral, Internal Referral). Each saved edit is one
 * append-only `referral_edit_logs` row linked to its referral record through the
 * kind's junction table (`referral_panel_edit_logs`, `referral_doctor_edit_logs`,
 * `external_referral_edit_logs`, `internal_referral_edit_logs`). Rows are never
 * updated or deleted. Tenant-scoped. Shared service — injected via DI by the four
 * referral services (rule #3).
 */
@Injectable()
export class ReferralEditLogService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Record one saved edit inside the caller's update transaction. Writes nothing
   * (returns null) when no field changed. The version is the record's latest
   * version + 1; callers MUST have written the referral row in the same `tx`
   * first — that row lock makes concurrent saves of one record take turns, so
   * versions stay sequential and unique per record.
   * @param tx the referral update's transaction client
   * @param input the edit to record
   * @returns the created log row, or null when nothing changed
   */
  async recordInTx(
    tx: Prisma.TransactionClient,
    input: RecordReferralEditInput,
  ): Promise<ReferralEditLog | null> {
    const changedFields = [...new Set(input.changedFields)];
    if (changedFields.length === 0) {
      return null;
    }
    const latest = await tx.referralEditLog.findFirst({
      where: {
        tenantId: input.tenantId,
        referralType: input.referralType,
        ...this.linkWhere(input.referralType, input.referralId),
      },
      orderBy: { versionNo: 'desc' },
      select: { versionNo: true },
    });
    return tx.referralEditLog.create({
      data: {
        tenantId: input.tenantId,
        branchId: input.branchId,
        referralType: input.referralType,
        versionNo: (latest?.versionNo ?? 0) + 1,
        changedFields,
        changedBy: input.actorId,
        ...this.linkCreate(
          input.referralType,
          input.tenantId,
          input.referralId,
        ),
      },
    });
  }

  /**
   * Diff a referral's row before vs after the write (only the kind's tracked,
   * user-editable fields — see `REFERRAL_EDIT_TRACKED_FIELDS`), add any Lab Test /
   * Lab Panel List change, and record the edit via {@link recordInTx}. For a
   * doctor, `before`/`after` must include the ACTIVE `qualifications` /
   * `experiences`; they are compared by content (replace-on-update recreates the
   * rows with new ids). Same transaction contract as `recordInTx`.
   * @param tx the referral update's transaction client
   * @param input actor/referral identity plus the before/after rows
   * @returns the created log row, or null when nothing changed
   */
  async recordChangesInTx(
    tx: Prisma.TransactionClient,
    input: RecordReferralChangesInput,
  ): Promise<ReferralEditLog | null> {
    const { before, after, lists, ...identity } = input;
    const prepare = (row: object): object =>
      identity.referralType === ReferralType.DOCTOR
        ? this.withProjectedDoctorChildren(row)
        : row;
    const changedFields = [
      ...diffTrackedFields(
        prepare(before),
        prepare(after),
        REFERRAL_EDIT_TRACKED_FIELDS[identity.referralType],
      ),
      ...listAssignmentChangedFields(lists ?? null),
    ];
    return this.recordInTx(tx, { ...identity, changedFields });
  }

  /**
   * A page of a referral record's Edit History Log, newest version first, with
   * the saving user's display name resolved. The caller is responsible for
   * checking the referral exists in the tenant (so an unknown id is a 404).
   * @param tenantId tenant scope (from JWT)
   * @param referralType which referral kind
   * @param referralId the referral record id
   * @param query page (1-based, default 1) / limit (default 10, max 50)
   */
  async list(
    tenantId: string,
    referralType: ReferralType,
    referralId: string,
    query: PaginationQueryDto,
  ): Promise<PaginatedResult<ReferralEditLogEntry>> {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const where: Prisma.ReferralEditLogWhereInput = {
      tenantId,
      referralType,
      ...this.linkWhere(referralType, referralId),
    };
    const [rows, total] = await Promise.all([
      this.prisma.referralEditLog.findMany({
        where,
        orderBy: [{ versionNo: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.referralEditLog.count({ where }),
    ]);
    const names = await this.resolveActorNames(rows.map((r) => r.changedBy));
    const data: ReferralEditLogEntry[] = rows.map((r) => ({
      id: r.id,
      versionNo: r.versionNo,
      changedAt: r.createdAt,
      changedBy: r.changedBy
        ? { id: r.changedBy, name: names.get(r.changedBy) ?? null }
        : null,
      changedFields: r.changedFields,
    }));
    return paginated(data, total, page, limit);
  }

  /** Replace a doctor's child rows by their order-stable editable content. */
  private withProjectedDoctorChildren(row: object): object {
    const r = row as {
      qualifications?: object[] | null;
      experiences?: object[] | null;
    };
    return {
      ...row,
      qualifications: projectChildRows(
        r.qualifications ?? [],
        QUALIFICATION_PROPS,
      ),
      experiences: projectChildRows(r.experiences ?? [], EXPERIENCE_PROPS),
    };
  }

  /** Filter on the junction row of the given referral kind. */
  private linkWhere(
    referralType: ReferralType,
    referralId: string,
  ): Prisma.ReferralEditLogWhereInput {
    switch (referralType) {
      case ReferralType.PANEL:
        return { panelLink: { is: { referralPanelId: referralId } } };
      case ReferralType.DOCTOR:
        return { doctorLink: { is: { referralDoctorId: referralId } } };
      case ReferralType.EXTERNAL:
        return { externalLink: { is: { externalReferralId: referralId } } };
      case ReferralType.INTERNAL:
        return { internalLink: { is: { internalReferralId: referralId } } };
    }
  }

  /** Nested create of the junction row linking a new entry to its referral. */
  private linkCreate(
    referralType: ReferralType,
    tenantId: string,
    referralId: string,
  ): Pick<
    Prisma.ReferralEditLogUncheckedCreateInput,
    'panelLink' | 'doctorLink' | 'externalLink' | 'internalLink'
  > {
    switch (referralType) {
      case ReferralType.PANEL:
        return {
          panelLink: { create: { tenantId, referralPanelId: referralId } },
        };
      case ReferralType.DOCTOR:
        return {
          doctorLink: { create: { tenantId, referralDoctorId: referralId } },
        };
      case ReferralType.EXTERNAL:
        return {
          externalLink: {
            create: { tenantId, externalReferralId: referralId },
          },
        };
      case ReferralType.INTERNAL:
        return {
          internalLink: {
            create: { tenantId, internalReferralId: referralId },
          },
        };
    }
  }

  /**
   * Batch-resolve actor person ids to "First Middle Last" (persons are
   * platform-level; one query).
   */
  private async resolveActorNames(
    ids: (string | null)[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((v): v is string => !!v))];
    if (unique.length === 0) {
      return new Map();
    }
    const persons = await this.prisma.person.findMany({
      where: { id: { in: unique } },
      select: { id: true, firstName: true, middleName: true, lastName: true },
    });
    return new Map(
      persons.map((p) => [
        p.id,
        [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' '),
      ]),
    );
  }
}
