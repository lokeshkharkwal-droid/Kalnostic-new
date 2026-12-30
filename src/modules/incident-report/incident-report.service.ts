import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateIncidentDto } from './dto/create-incident.dto';
import { UpdateIncidentDto } from './dto/update-incident.dto';
import { ChangeStatusDto } from './dto/change-status.dto';
import { ListIncidentsQueryDto } from './dto/list-incidents-query.dto';
import {
  ACTIVE_STATUSES,
  CAPA_LABELS,
  CAPA_REQUIRED,
  CapaKey,
  DEFAULT_LIST_PAGE_SIZE,
  DONE_STATUSES,
  REF_PREFIX,
  REF_RETRY_LIMIT,
} from './incident-report.constants';
import {
  IncidentLookups,
  IncidentLookupsService,
} from './incident-report.lookups';
import {
  CapaRequiredException,
  IncidentAlreadyClosedException,
  IncidentClosedException,
  IncidentNotFoundException,
  IncidentRefAllocationException,
  ReassignTargetRequiredException,
} from './exceptions/incident-report.exceptions';

/** The signed-in user performing an incident action. */
export interface IncidentActor {
  personId: string;
  displayName: string;
  activeBranchId: string | null;
}

/** Attachment metadata selected for the detail/list responses. */
const ATTACHMENT_SELECT = {
  id: true,
  url: true,
  fileName: true,
  mimeType: true,
  sizeBytes: true,
  uploadedByName: true,
  historyId: true,
  createdAt: true,
} satisfies Prisma.IncidentAttachmentSelect;

const DETAIL_INCLUDE = {
  history: { orderBy: { createdAt: 'asc' as const } },
  attachments: {
    select: ATTACHMENT_SELECT,
    orderBy: { createdAt: 'asc' as const },
  },
} satisfies Prisma.IncidentInclude;

/**
 * Incident Reporting & CAPA business logic: list, read, create, edit, status
 * change and soft delete. Every read/write is tenant-scoped (CLAUDE.md §4.7);
 * multi-statement writes run inside `PrismaService.withTenant` so RLS resolves.
 */
@Injectable()
export class IncidentReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lookupsService: IncidentLookupsService,
  ) {}

  /** The incident form's lists (branches, departments, categories, staff). */
  lookups(
    tenantId: string,
    activeBranchId: string | null,
    requestedBranchId?: string,
  ): Promise<IncidentLookups> {
    return this.lookupsService.build(
      tenantId,
      activeBranchId,
      requestedBranchId,
    );
  }

  /** Paginated incident register, newest first, filtered by the query. */
  async list(tenantId: string, query: ListIncidentsQueryDto) {
    const where = buildWhere(tenantId, query);
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIST_PAGE_SIZE;
    const [data, total] = await Promise.all([
      this.prisma.incident.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.incident.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  /** One incident with its activity log and attachments. */
  async get(id: string, tenantId: string) {
    const incident = await this.prisma.incident.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: DETAIL_INCLUDE,
    });
    if (!incident) throw new IncidentNotFoundException(id);
    return incident;
  }

  /** Report a new incident; allocates the per-tenant "INC-YYYY-NNNN" reference. */
  async create(tenantId: string, dto: CreateIncidentDto, actor: IncidentActor) {
    const lists = await this.lookupsService.build(
      tenantId,
      actor.activeBranchId,
      dto.branchId,
    );
    const picked = this.lookupsService.pickFrom(lists, dto);
    const loggedBy = actor.displayName;
    const reporter = dto.reporterRef
      ? this.lookupsService.personFrom(lists, dto.reporterRef, 'reporterRef')
      : { id: actor.personId, name: loggedBy };
    const assignee = dto.assignedToUserId
      ? this.lookupsService.personFrom(
          lists,
          dto.assignedToUserId,
          'assignedToUserId',
        )
      : null;

    const year = new Date().getUTCFullYear();
    const yearStart = new Date(Date.UTC(year, 0, 1));
    // Soft-deleted incidents are counted so references are never reused.
    const existing = await this.prisma.incident.count({
      where: { tenantId, createdAt: { gte: yearStart } },
    });

    for (let attempt = 1; attempt <= REF_RETRY_LIMIT; attempt++) {
      const ref = buildRef(year, existing + attempt);
      try {
        const createdId = await this.prisma.withTenant(tenantId, async (tx) => {
          const created = await tx.incident.create({
            data: {
              tenantId,
              ref,
              title: dto.title,
              branch: picked.branch?.name ?? null,
              branchId: picked.branch?.id ?? null,
              department: picked.department?.name ?? null,
              departmentId: picked.department?.id ?? null,
              category: picked.category?.name ?? null,
              categoryId: picked.category?.id ?? null,
              subcategory: picked.subcategory?.name ?? null,
              subcategoryId: picked.subcategory?.id ?? null,
              priority: dto.priority,
              status: 'Open',
              incidentAt: dto.incidentAt
                ? new Date(dto.incidentAt)
                : new Date(),
              reporterPersonId: reporter.id,
              reporterName: reporter.name,
              assignedToPersonId: assignee?.id ?? null,
              assignedToName: assignee?.name ?? null,
              description: dto.description,
              immediateAction: dto.immediateAction ?? null,
              history: {
                create: {
                  tenantId,
                  toStatus: 'Open',
                  comment:
                    reporter.id === actor.personId
                      ? 'Incident reported and logged.'
                      : `Incident reported by ${reporter.name}, logged by ${loggedBy}.`,
                  byPersonId: actor.personId,
                  byName: loggedBy,
                  reassignedToPersonId: assignee?.id ?? null,
                  reassignedToName: assignee?.name ?? null,
                },
              },
            },
            include: { history: { select: { id: true } } },
          });
          const stepId = created.history[0]?.id;
          await this.insertAttachments(
            tx,
            tenantId,
            created.id,
            dto.attachments,
            actor,
            stepId,
          );
          return created.id;
        });
        return this.get(createdId, tenantId);
      } catch (e) {
        if (!isUniqueViolation(e) || attempt === REF_RETRY_LIMIT) {
          if (isUniqueViolation(e)) throw new IncidentRefAllocationException();
          throw e;
        }
      }
    }
    throw new IncidentRefAllocationException();
  }

  /** Edit an incident's details; logged as a "Details edited" activity step. */
  async update(
    id: string,
    dto: UpdateIncidentDto,
    tenantId: string,
    actor: IncidentActor,
  ) {
    const existing = await this.get(id, tenantId);
    if (existing.status === 'Closed') throw new IncidentClosedException(id);

    const touchesClassification = (
      ['branchId', 'departmentId', 'categoryId', 'subcategoryId'] as const
    ).some((k) => k in dto);
    const lists = touchesClassification
      ? await this.lookupsService.build(
          tenantId,
          actor.activeBranchId,
          dto.branchId ?? existing.branchId ?? undefined,
        )
      : null;
    const picked = lists
      ? this.lookupsService.pickFrom(lists, {
          branchId: dto.branchId ?? existing.branchId ?? undefined,
          departmentId:
            dto.departmentId === undefined
              ? (existing.departmentId ?? undefined)
              : dto.departmentId,
          categoryId:
            dto.categoryId === undefined
              ? (existing.categoryId ?? undefined)
              : dto.categoryId,
          subcategoryId:
            dto.subcategoryId === undefined
              ? (existing.subcategoryId ?? undefined)
              : dto.subcategoryId,
        })
      : null;

    const classification: Prisma.IncidentUpdateInput = picked
      ? {
          branch: picked.branch?.name ?? existing.branch,
          branchId: picked.branch?.id ?? existing.branchId,
          department: picked.department?.name ?? null,
          departmentId: picked.department?.id ?? null,
          category: picked.category?.name ?? null,
          categoryId: picked.category?.id ?? null,
          subcategory: picked.subcategory?.name ?? null,
          subcategoryId: picked.subcategory?.id ?? null,
        }
      : {};

    const changed =
      editedFields(existing, {
        title: dto.title,
        priority: dto.priority,
        incidentAt: dto.incidentAt ? new Date(dto.incidentAt) : undefined,
        description: dto.description,
        immediateAction: dto.immediateAction,
        branch: picked ? (picked.branch?.name ?? existing.branch) : undefined,
        department: picked ? (picked.department?.name ?? null) : undefined,
        category: picked ? (picked.category?.name ?? null) : undefined,
        subcategory: picked ? (picked.subcategory?.name ?? null) : undefined,
      }) || 'no changes';

    await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.incident.update({
        where: { id },
        data: {
          title: dto.title,
          priority: dto.priority,
          incidentAt: dto.incidentAt ? new Date(dto.incidentAt) : undefined,
          description: dto.description,
          immediateAction: dto.immediateAction ?? undefined,
          ...classification,
        },
      });
      // An edit shows in the activity log too (same status before and after).
      await tx.incidentHistory.create({
        data: {
          tenantId,
          incidentId: id,
          fromStatus: existing.status,
          toStatus: existing.status,
          comment: `Details edited: ${changed}. Reason: ${dto.reason}`,
          byPersonId: actor.personId,
          byName: actor.displayName,
        },
      });
    });
    return this.get(id, tenantId);
  }

  /** Move an incident along its workflow, applying CAPA + reassignment rules. */
  async changeStatus(
    id: string,
    dto: ChangeStatusDto,
    tenantId: string,
    actor: IncidentActor,
  ) {
    const existing = await this.get(id, tenantId);
    if (existing.status === 'Closed' && dto.status === 'Closed') {
      throw new IncidentAlreadyClosedException(id);
    }
    if (dto.status === 'Reassigned' && !dto.reassignToUserId) {
      throw new ReassignTargetRequiredException();
    }

    const capa = {
      rootCause: dto.rootCause || existing.rootCause,
      correctiveAction: dto.correctiveAction || existing.correctiveAction,
      preventiveAction: dto.preventiveAction || existing.preventiveAction,
    };
    const missing = (CAPA_REQUIRED[dto.status] ?? []).filter(
      (k: CapaKey) => !capa[k],
    );
    if (missing.length) {
      throw new CapaRequiredException(
        dto.status,
        missing.map((k) => CAPA_LABELS[k]),
        Object.fromEntries(
          missing.map((k) => [k, `Required for ${dto.status}`]),
        ),
      );
    }

    const assignee = dto.reassignToUserId
      ? this.lookupsService.personFrom(
          await this.lookupsService.build(
            tenantId,
            actor.activeBranchId,
            existing.branchId ?? undefined,
          ),
          dto.reassignToUserId,
          'reassignToUserId',
        )
      : null;

    const byName = actor.displayName;
    const closing = dto.status === 'Closed';
    const reopening = existing.status === 'Closed' && !closing;
    const resolving =
      DONE_STATUSES.includes(dto.status) && !existing.resolvedAt;
    const unresolving =
      !DONE_STATUSES.includes(dto.status) && !!existing.resolvedAt;

    await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.incident.update({
        where: { id },
        data: {
          status: dto.status,
          rootCause: capa.rootCause,
          correctiveAction: capa.correctiveAction,
          preventiveAction: capa.preventiveAction,
          ...(assignee
            ? {
                assignedToPersonId: assignee.id,
                assignedToName: assignee.name,
              }
            : {}),
          ...(closing ? { closedAt: new Date(), closedByName: byName } : {}),
          ...(reopening ? { closedAt: null, closedByName: null } : {}),
          ...(resolving
            ? {
                resolvedAt: new Date(),
                resolvedByName: byName,
                resolvedByPersonId: actor.personId,
              }
            : {}),
          ...(unresolving
            ? {
                resolvedAt: null,
                resolvedByName: null,
                resolvedByPersonId: null,
              }
            : {}),
        },
      });
      const step = await tx.incidentHistory.create({
        data: {
          tenantId,
          incidentId: id,
          fromStatus: existing.status,
          toStatus: dto.status,
          comment: dto.comment,
          byPersonId: actor.personId,
          byName,
          reassignedToPersonId: assignee?.id ?? null,
          reassignedToName: assignee?.name ?? null,
        },
      });
      await this.insertAttachments(
        tx,
        tenantId,
        id,
        dto.attachments,
        actor,
        step.id,
      );
    });
    return this.get(id, tenantId);
  }

  /** Soft delete with a reason; the activity history is retained for the audit. */
  async remove(
    id: string,
    reason: string,
    tenantId: string,
    actor: IncidentActor,
  ) {
    await this.get(id, tenantId); // 404s if not in the tenant
    await this.prisma.incident.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        deletedByName: actor.displayName,
        deleteReason: reason,
      },
    });
    return { deleted: true };
  }

  /** Insert url-reference attachments for a step (no-op when none were sent). */
  private async insertAttachments(
    tx: Prisma.TransactionClient,
    tenantId: string,
    incidentId: string,
    attachments: CreateIncidentDto['attachments'],
    actor: IncidentActor,
    historyId?: string,
  ): Promise<void> {
    if (!attachments?.length) return;
    await tx.incidentAttachment.createMany({
      data: attachments.map((a) => ({
        tenantId,
        incidentId,
        url: a.url,
        fileName: a.fileName,
        mimeType: a.mimeType ?? 'application/octet-stream',
        sizeBytes: a.sizeBytes ?? 0,
        uploadedByPersonId: actor.personId,
        uploadedByName: actor.displayName,
        historyId: historyId ?? null,
      })),
    });
  }
}

/** INC-2026-0001 style reference; `sequence` increments to retry after a clash. */
function buildRef(year: number, sequence: number): string {
  return `${REF_PREFIX}-${year}-${String(sequence).padStart(4, '0')}`;
}

/** True for a Prisma unique-constraint violation (P2002). */
function isUniqueViolation(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
  );
}

/** Start of a YYYY-MM-DD day and the start of the following day (UTC). */
function dayBounds(
  from?: string,
  to?: string,
): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined;
  const range: Prisma.DateTimeFilter = {};
  if (from) range.gte = new Date(`${from}T00:00:00.000Z`);
  if (to) {
    const end = new Date(`${to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    range.lt = end;
  }
  return range;
}

/** Translate the list filters into a tenant-scoped Prisma where clause. */
function buildWhere(
  tenantId: string,
  params: ListIncidentsQueryDto,
): Prisma.IncidentWhereInput {
  const statusFilter: Prisma.StringFilter | string | undefined = params.status
    ? params.status
    : params.group === 'open'
      ? 'Open'
      : params.group === 'active'
        ? { in: [...ACTIVE_STATUSES] }
        : params.group === 'done'
          ? { in: [...DONE_STATUSES] }
          : undefined;
  const q = params.query?.trim();
  const createdBounds = dayBounds(params.from, params.to);
  const resolvedBounds = dayBounds(params.resolvedFrom, params.resolvedTo);
  return {
    tenantId,
    deletedAt: null,
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(params.priority ? { priority: params.priority } : {}),
    ...(params.branch ? { branch: params.branch } : {}),
    ...(params.branchId ? { branchId: params.branchId } : {}),
    ...(params.department ? { department: params.department } : {}),
    ...(params.category ? { category: params.category } : {}),
    ...(params.subcategory ? { subcategory: params.subcategory } : {}),
    ...(params.assignedToUserId
      ? { assignedToPersonId: params.assignedToUserId }
      : {}),
    ...(createdBounds ? { createdAt: createdBounds } : {}),
    ...(resolvedBounds ? { resolvedAt: resolvedBounds } : {}),
    ...(params.reportedBy || params.resolvedBy
      ? {
          AND: [
            ...(params.reportedBy
              ? [
                  {
                    OR: [
                      { reporterPersonId: params.reportedBy },
                      { reporterName: params.reportedBy },
                    ],
                  },
                ]
              : []),
            ...(params.resolvedBy
              ? [
                  {
                    OR: [
                      { resolvedByPersonId: params.resolvedBy },
                      { resolvedByName: params.resolvedBy },
                    ],
                  },
                ]
              : []),
          ],
        }
      : {}),
    ...(q
      ? {
          OR: [
            { ref: { contains: q, mode: 'insensitive' } },
            { title: { contains: q, mode: 'insensitive' } },
            { department: { contains: q, mode: 'insensitive' } },
            { category: { contains: q, mode: 'insensitive' } },
            { subcategory: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
            { reporterName: { contains: q, mode: 'insensitive' } },
            { assignedToName: { contains: q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
}

const FIELD_LABELS: Record<string, string> = {
  title: 'title',
  branch: 'branch',
  department: 'department',
  category: 'category',
  subcategory: 'subcategory',
  incidentAt: 'incident date & time',
  priority: 'priority',
  description: 'description',
  immediateAction: 'immediate action',
};

/** Compare to the minute for dates; empty, null and missing are the same. */
function sameValue(v: unknown): string | number {
  if (v instanceof Date) return Math.floor(v.getTime() / 60000);
  return (v ?? '') === '' ? '' : String(v).trim();
}

/** Plain-language list of what an edit changed, e.g. "priority"; "" if nothing. */
function editedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string {
  return Object.entries(after)
    .filter(
      ([k, v]) =>
        v !== undefined &&
        k in FIELD_LABELS &&
        sameValue(v) !== sameValue(before[k]),
    )
    .map(([k]) => FIELD_LABELS[k])
    .join(', ');
}
