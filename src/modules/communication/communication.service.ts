import { Injectable, Logger } from '@nestjs/common';
import {
  CommunicationLog,
  CommunicationStatus,
  MessagingChannel,
  Prisma,
  RecipientType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { BranchService } from '../branch/branch.service';
import { TemplateService } from '../template/template.service';
import { MESSAGING_FEATURE_LABELS } from '../template/constants/feature-types';
import {
  ChannelCount,
  CommunicationSummary,
  InAppShareView,
  OrderNotificationView,
  SHARE_IAM_VERBS,
} from './entities/communication-log.entity';
import {
  ExchangeAttachment,
  ExchangeClient,
  ExchangeResponse,
} from './exchange/exchange.client';
import { SendMessageDto } from './dto/send-message.dto';
import {
  CommunicationLogState,
  ListCommunicationQueryDto,
} from './dto/list-communication-query.dto';
import {
  NotificationTagContext,
  NotificationTagsService,
  PatientTagValues,
} from './services/notification-tags.service';
import {
  CommunicationLogNotFoundException,
  InvalidComposePayloadException,
  TemplateResolutionFailedException,
  TenantNotRegisteredWithExchangeException,
} from './exceptions/communication.exceptions';

/** Channels the Exchange gateway can actually deliver. */
const DELIVERABLE_CHANNELS: MessagingChannel[] = [
  MessagingChannel.EMAIL,
  MessagingChannel.SMS,
  MessagingChannel.WHATSAPP,
];

/** Statuses counted as "failed" on the Communication page (not delivered). */
const UNDELIVERED_STATUSES: CommunicationStatus[] = [
  CommunicationStatus.FAILED,
  CommunicationStatus.CANCELLED,
];

/** `createdBy` of rows queued by the system (automatic event notifications). */
export const SYSTEM_ACTOR = 'system';

/** Channel-specific metadata snapshotted onto the queue row for dispatch. */
interface ExchangeMeta {
  smsTemplateId?: string | null;
  smsSenderId?: string | null;
  smsType?: string | null;
  templateCategory?: string | null;
  messageType?: string | null;
}

/**
 * How `enqueue` gets the GLOBAL notification tags (see
 * `NotificationTagsService`): `resolved` = the caller already resolved them
 * (used as-is); otherwise they are resolved from the tenant + scope branch +
 * `context` (order / patient / actor / appointment moment / recipient email).
 * `context.orderId` is also persisted on each row (`orderId`) even when the tags
 * come `resolved`, so pass the context whenever the send is about an order.
 */
export interface EnqueueTagOptions {
  context?: Omit<NotificationTagContext, 'tenantId'>;
  resolved?: Record<string, string>;
}

/** Shape of the `payload` JSON column on a communication_logs row. */
interface CommunicationPayload {
  attachments?: ExchangeAttachment[];
  exchange?: ExchangeMeta;
  variables?: Record<string, string>;
  /** Ordered WhatsApp approved-template params ({{1}},{{2}}…). */
  templateParams?: string[];
}

/**
 * Outbound-message orchestration: resolve the template, substitute placeholders,
 * enqueue one `CommunicationLog` row per recipient, and dispatch a row to the
 * external Exchange gateway (called by the queue worker). Tenant-scoped +
 * branch-level (CLAUDE.md §4.6/§4.7): every read carries `tenantId` (defence in
 * depth on top of RLS) and filters soft-deleted rows; multi-step writes run
 * inside `withTenant` so the RLS GUC is set.
 */
@Injectable()
export class CommunicationService {
  private readonly logger = new Logger(CommunicationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly exchange: ExchangeClient,
    private readonly templateService: TemplateService,
    private readonly branchService: BranchService,
    private readonly notificationTags: NotificationTagsService,
  ) {}

  /**
   * Resolve + enqueue a compose/send request as one PENDING queue row per
   * recipient. The body is taken from `body` (free text), else the `templateId`,
   * else resolved from `feature` + channel; placeholders are substituted with the
   * GLOBAL notification tags (every catalogue tag, so any tag works in any
   * template — see `NotificationTagsService`), overridden by the supplied
   * `variables`, plus `{patient_name}` from each recipient name. A
   * PATIENT recipient also gets its own patient tags when the send carries no
   * order/patient context (manual compose). The background worker performs
   * actual delivery.
   *
   * @param tenantId owning tenant (from JWT)
   * @param scopeBranchId active branch (branch-admin) or null (business-admin)
   * @param dto validated compose payload (no tenant/branch ids)
   * @param actorId person id of the sender (audit trail)
   * @param tags pre-resolved global tags, or the context to resolve them from
   * @returns the created queue rows
   * @throws InvalidComposePayloadException if neither body nor template/feature given,
   *   or the channel is not deliverable via Exchange
   * @throws TemplateResolutionFailedException if `feature` resolves to no template
   */
  async enqueue(
    tenantId: string,
    scopeBranchId: string | null,
    dto: SendMessageDto,
    actorId?: string,
    tags?: EnqueueTagOptions,
  ): Promise<CommunicationLog[]> {
    if (!DELIVERABLE_CHANNELS.includes(dto.channel)) {
      throw new InvalidComposePayloadException(
        `Channel ${dto.channel} is not deliverable via the messaging gateway; use in-app notifications instead`,
      );
    }
    // Every deliverable send (manual share AND automatic notification) funnels
    // through here, so this is the single gate for the Exchange-registration
    // restriction: a tenant that isn't registered with the external Exchange may
    // not queue any Email/SMS/WhatsApp. Automatic callers swallow this throw
    // (fire-and-forget) → silent skip; manual callers surface it as a 403 so the
    // frontend can show "This tenant is not registered with the exchange."
    // `tenants` is platform-level (no RLS) → a plain findUnique is correct.
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { exchangeRegisteredAt: true },
    });
    if (!tenant?.exchangeRegisteredAt) {
      throw new TenantNotRegisteredWithExchangeException(tenantId);
    }
    if (scopeBranchId !== null) {
      await this.branchService.findById(scopeBranchId, tenantId);
    }

    // Resolve the raw body + channel metadata (template vs free text).
    const { rawBody, subject, meta, templateId } = await this.resolveBody(
      tenantId,
      scopeBranchId,
      dto,
    );

    const attachments = dto.attachments;
    const scheduledAt = dto.schedule ? new Date(dto.schedule) : null;
    const expiryDate = dto.expiryDate ? new Date(dto.expiryDate) : null;
    // The order the send is about (manual share / order event) — stamped on the
    // row so the order's "Past Notifications" can be listed (`findForOrder`).
    const orderId = tags?.context?.orderId ?? null;

    // Global tags: as resolved by the caller, else from tenant + scope branch +
    // the caller's context. Without an order/patient context (manual compose),
    // each PATIENT recipient gets its own patient tags (one batched lookup).
    const globals =
      tags?.resolved ??
      (await this.notificationTags.resolve({
        tenantId,
        branchId: scopeBranchId,
        ...(tags?.context ?? {}),
      }));
    const hasSubject =
      !!tags?.resolved ||
      !!tags?.context?.orderId ||
      !!tags?.context?.patientId;
    const patientTags: Map<string, PatientTagValues> = hasSubject
      ? new Map<string, PatientTagValues>()
      : await this.notificationTags.resolvePatientTags(
          tenantId,
          dto.recipients
            .filter((r) => r.recipientType === RecipientType.PATIENT)
            .map((r) => r.recipientId),
        );

    return this.prisma.withTenant(tenantId, (tx) =>
      Promise.all(
        dto.recipients.map((r) => {
          const ownPatient = r.recipientId
            ? patientTags.get(r.recipientId)
            : undefined;
          const mergedVars: Record<string, string> = {
            ...globals,
            ...(ownPatient ?? {}),
            ...(dto.variables ?? {}),
            patient_name:
              r.recipientName ??
              dto.variables?.['patient_name'] ??
              globals.patient_name ??
              '',
          };
          // `{email}` = the recipient's email; on an Email send that is the
          // address it goes to when nothing else supplied one.
          if (!mergedVars.email && dto.channel === MessagingChannel.EMAIL) {
            mergedVars.email = r.toAddress;
          }
          const body = this.fillTemplate(rawBody, mergedVars);
          // WhatsApp templates render at Meta from the APPROVED template + a
          // POSITIONAL `template_params` array — the free-text body we send is
          // ignored by Meta. When the caller didn't pass an explicit list,
          // derive the params from the template body's `{placeholder}` order
          // (which must mirror the approved WhatsApp template's variables), so
          // the counts/positions line up and Meta doesn't reject the send.
          const templateParams = dto.templateParams?.length
            ? dto.templateParams
            : dto.channel === MessagingChannel.WHATSAPP
              ? this.extractPlaceholders(rawBody).map(
                  (k) => mergedVars[k] ?? '',
                )
              : undefined;
          const payload: CommunicationPayload = {
            ...(attachments?.length ? { attachments } : {}),
            ...(meta ? { exchange: meta } : {}),
            ...(dto.variables ? { variables: dto.variables } : {}),
            ...(templateParams?.length ? { templateParams } : {}),
          };
          return tx.communicationLog.create({
            data: {
              tenantId,
              branchId: scopeBranchId,
              channel: dto.channel,
              status: CommunicationStatus.PENDING,
              feature: dto.feature ?? null,
              templateId: templateId ?? null,
              orderId,
              recipientType: r.recipientType,
              recipientId: r.recipientId ?? null,
              recipientName: r.recipientName ?? null,
              toAddress: r.toAddress,
              // Tags work in the Email subject too (same values as the body).
              subject: subject ? this.fillTemplate(subject, mergedVars) : null,
              body,
              payload: (payload as Prisma.InputJsonValue) ?? Prisma.JsonNull,
              campaign: dto.campaign ?? null,
              scheduledAt,
              expiryDate,
              userTimezone: dto.userTimezone ?? null,
              createdBy: actorId ?? null,
              updatedBy: actorId ?? null,
            },
          });
        }),
      ),
    );
  }

  /**
   * List communication log/queue rows for a tenant (offset pagination) with
   * optional channel / status / displayed state / recipientType / feature /
   * campaign filters, a sent-time range and a free-text `search` over recipient
   * name / address, subject and body. Filtering, sorting and paging all run in
   * the database, so `total` (and every page) covers ALL of the tenant's rows.
   * Default order: newest first; ties always break on `id` so a page boundary
   * never repeats or skips rows (one `enqueue` stamps the same `createdAt`).
   * @param tenantId tenant scope
   * @param query validated filters + sort + pagination
   */
  async findAllForTenant(
    tenantId: string,
    query: ListCommunicationQueryDto,
  ): Promise<PaginatedResult<CommunicationLog>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.CommunicationLogWhereInput = {
      tenantId,
      deletedAt: null,
    };
    const and: Prisma.CommunicationLogWhereInput[] = [];
    if (query.channel !== undefined) where.channel = query.channel;
    if (query.status !== undefined) where.status = query.status;
    if (query.state !== undefined) and.push(this.stateWhere(query.state));
    if (query.recipientType !== undefined) {
      where.recipientType = query.recipientType;
    }
    if (query.feature !== undefined) where.feature = query.feature;
    if (query.campaign !== undefined) where.campaign = query.campaign;
    const search = query.search?.trim();
    if (search) {
      and.push({
        OR: [
          { recipientName: { contains: search, mode: 'insensitive' } },
          { toAddress: { contains: search, mode: 'insensitive' } },
          { subject: { contains: search, mode: 'insensitive' } },
          { body: { contains: search, mode: 'insensitive' } },
        ],
      });
    }
    if (query.from !== undefined || query.to !== undefined) {
      // Sent time = sentAt (set by the worker), else createdAt (still queued).
      const range: Prisma.DateTimeFilter = {
        ...(query.from !== undefined ? { gte: new Date(query.from) } : {}),
        ...(query.to !== undefined ? { lte: new Date(query.to) } : {}),
      };
      and.push({
        OR: [{ sentAt: range }, { sentAt: null, createdAt: range }],
      });
    }
    if (and.length) where.AND = and;

    const dir: Prisma.SortOrder = query.sortOrder ?? 'desc';
    const orderBy: Prisma.CommunicationLogOrderByWithRelationInput[] =
      query.sortBy === 'channel'
        ? [{ channel: dir }, { createdAt: 'desc' }]
        : query.sortBy === 'recipientName'
          ? [
              { recipientName: { sort: dir, nulls: 'last' } },
              { createdAt: 'desc' },
            ]
          : [{ createdAt: dir }];
    // Tie-break on id in the same direction as the time order above.
    orderBy.push({
      id: query.sortBy && query.sortBy !== 'createdAt' ? 'desc' : dir,
    });

    const [data, total] = await Promise.all([
      this.prisma.communicationLog.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy,
      }),
      this.prisma.communicationLog.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  /**
   * The Communication page's channel cards, counted in the database over ALL of
   * the tenant's messages — never derived from a page of rows, so the numbers
   * stay right at any volume. Email / SMS / WhatsApp come from one GROUP BY over
   * `communication_logs` (channel × status); In-App is the count of in-app
   * shares (`SHARE_IAM_VERBS`). Counts are read at request time, so concurrent
   * sends can never lose or double an increment.
   * @param tenantId tenant scope (from JWT)
   */
  async summarize(tenantId: string): Promise<CommunicationSummary> {
    const [groups, inApp] = await Promise.all([
      this.prisma.communicationLog.groupBy({
        by: ['channel', 'status'],
        where: { tenantId, deletedAt: null },
        _count: { _all: true },
      }),
      this.prisma.notification.count({
        where: this.inAppShareWhere(tenantId),
      }),
    ]);

    const empty = (): ChannelCount => ({
      total: 0,
      sent: 0,
      queued: 0,
      failed: 0,
    });
    const summary: CommunicationSummary = {
      EMAIL: empty(),
      SMS: empty(),
      WHATSAPP: empty(),
      IN_APP: { total: inApp, sent: inApp, queued: 0, failed: 0 },
    };
    for (const g of groups) {
      const key =
        g.channel === MessagingChannel.EMAIL ||
        g.channel === MessagingChannel.SMS ||
        g.channel === MessagingChannel.WHATSAPP
          ? g.channel
          : null;
      if (!key) continue; // only deliverable channels are ever queued
      const n = g._count._all;
      const c = summary[key];
      c.total += n;
      if (g.status === CommunicationStatus.SENT) c.sent += n;
      else if (g.status === CommunicationStatus.PENDING) c.queued += n;
      else if (UNDELIVERED_STATUSES.includes(g.status)) c.failed += n;
    }
    return summary;
  }

  /**
   * The tenant's in-app shares for the Communication page's In-App card + list:
   * the notifications raised by "Send In-App" (or "Send All") in any Share &
   * Inform popup (lab report, bill, quotation, appointment, TRF), newest first.
   * In-app messages live in `notifications`, not the communication log, so they
   * are listed here. Sender / recipient names come from `persons`
   * (the share stores only their ids).
   * @param tenantId tenant scope (from JWT)
   * @param query offset pagination (default 20, max 100); `total` feeds the card
   */
  async listInAppShares(
    tenantId: string,
    query: PaginationQueryDto,
  ): Promise<PaginatedResult<InAppShareView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = this.inAppShareWhere(tenantId);

    const [rows, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          subject: true,
          body: true,
          createdAt: true,
          actors: { select: { entityId: true, name: true } },
          targets: { select: { entityId: true, name: true } },
        },
      }),
      this.prisma.notification.count({ where }),
    ]);

    const personIds = [
      ...new Set(
        rows.flatMap((r) =>
          [...r.actors, ...r.targets]
            .filter((p) => !p.name)
            .map((p) => p.entityId),
        ),
      ),
    ];
    const persons = personIds.length
      ? await this.prisma.person.findMany({
          where: { id: { in: personIds } },
          select: {
            id: true,
            firstName: true,
            middleName: true,
            lastName: true,
          },
        })
      : [];
    const nameById = new Map(
      persons.map((p) => [
        p.id,
        [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' '),
      ]),
    );
    const nameOf = (p: { entityId: string; name: string | null }) =>
      p.name || nameById.get(p.entityId) || null;

    const data = rows.map((r) => ({
      id: r.id,
      subject: r.subject,
      body: r.body,
      createdAt: r.createdAt,
      senderName: r.actors[0] ? nameOf(r.actors[0]) : null,
      recipientNames: r.targets.map(nameOf).filter((n): n is string => !!n),
      recipientCount: r.targets.length,
    }));
    return { data, total, page, limit };
  }

  /**
   * An order's notification history (Share & Inform → "Past Notifications"):
   * every Email / SMS / WhatsApp linked to the order — manual shares and
   * automatic order notifications — newest first. A slim projection: `payload`
   * (base64 PDF attachments) is never read. The caller must have checked the
   * order itself is readable (exists in the tenant, B2B panel ownership).
   * Deliberately not branch-filtered: a row's `branchId` is the template's
   * branch (often null), so the order is the access boundary.
   * @param tenantId tenant scope (from JWT)
   * @param orderId the order whose messages are listed
   * @param query offset pagination (default 20, max 100)
   */
  async findForOrder(
    tenantId: string,
    orderId: string,
    query: PaginationQueryDto,
  ): Promise<PaginatedResult<OrderNotificationView>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.CommunicationLogWhereInput = {
      tenantId,
      orderId,
      deletedAt: null,
      channel: { in: DELIVERABLE_CHANNELS },
    };

    const rows = await this.prisma.communicationLog.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        channel: true,
        status: true,
        feature: true,
        recipientType: true,
        recipientName: true,
        toAddress: true,
        subject: true,
        body: true,
        statusMessage: true,
        scheduledAt: true,
        sentAt: true,
        createdAt: true,
        createdBy: true,
      },
    });
    const total = await this.prisma.communicationLog.count({ where });

    const data = rows.map(({ createdBy, ...row }) => ({
      ...row,
      featureLabel: row.feature
        ? (MESSAGING_FEATURE_LABELS[row.feature] ?? row.feature)
        : null,
      isAutomatic: createdBy === SYSTEM_ACTOR,
    }));
    return { data, total, page, limit };
  }

  /**
   * Fetch one communication log row scoped to its tenant.
   * @param id row id
   * @param tenantId tenant scope
   * @throws CommunicationLogNotFoundException if missing/soft-deleted
   */
  async findById(id: string, tenantId: string): Promise<CommunicationLog> {
    const row = await this.prisma.communicationLog.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!row) {
      throw new CommunicationLogNotFoundException(id);
    }
    return row;
  }

  /**
   * Whether the caller's tenant is registered with the external Exchange gateway
   * (`exchangeRegisteredAt` is set). The business frontend reads this to pre-empt
   * every manual send with a snackbar when the tenant can't deliver — the
   * authoritative block still lives in `enqueue`. `tenants` is platform-level
   * (no RLS), so a plain findUnique is correct.
   * @param tenantId tenant scope (from JWT)
   */
  async getExchangeStatus(
    tenantId: string,
  ): Promise<{ isRegistered: boolean }> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { exchangeRegisteredAt: true },
    });
    return { isRegistered: tenant?.exchangeRegisteredAt != null };
  }

  /**
   * Requeue a FAILED (or CANCELLED) message: reset it to PENDING and clear the
   * expiry so the worker picks it up again. The retry counter is preserved (the
   * worker still stops at `maxRetry`); resetting `maxRetry`-exceeded rows here is
   * the user's explicit "try again".
   * @param id row id
   * @param tenantId tenant scope
   * @param actorId person id of the retrier (audit trail)
   * @throws CommunicationLogNotFoundException if missing/soft-deleted
   */
  async retry(
    id: string,
    tenantId: string,
    actorId?: string,
  ): Promise<CommunicationLog> {
    const row = await this.findById(id, tenantId);
    return this.prisma.withTenant(tenantId, (tx) =>
      tx.communicationLog.update({
        where: { id: row.id },
        data: {
          status: CommunicationStatus.PENDING,
          statusMessage: null,
          expiryDate: null,
          maxRetry: Math.max(row.maxRetry, row.retry + 1),
          updatedBy: actorId ?? row.updatedBy,
        },
      }),
    );
  }

  /**
   * Deliver a single queue row through the Exchange gateway based on its channel.
   * Pure dispatch — the caller (queue worker) persists the result. Returns the
   * gateway response (or null when unconfigured/errored). Not tenant-transactional
   * itself; the worker wraps state writes in `withTenant`.
   * @param row the PENDING row to send
   */
  async dispatch(row: CommunicationLog): Promise<ExchangeResponse | null> {
    const payload = (row.payload as CommunicationPayload | null) ?? {};
    const meta = payload.exchange ?? {};
    // The Exchange server counts messages per integer tenant id (peer_tenant_id).
    // Resolve the tenant's stable exchangeTenantId; never fall back to the UUID,
    // or counts land in the wrong bucket. `tenants` is platform-level (no RLS).
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: row.tenantId },
      select: { exchangeTenantId: true },
    });
    if (tenant?.exchangeTenantId == null) {
      this.logger.error(
        `Cannot dispatch communication ${row.id}: tenant ${row.tenantId} has ` +
          `no exchangeTenantId (run 'pnpm sync:tenant-exchange-id').`,
      );
      return null;
    }
    const peer = {
      tenantId: String(tenant.exchangeTenantId),
      branchId: row.branchId ?? '',
    };
    const reqParams = {
      notification_type: row.feature ?? 'ad_hoc',
      context_id: row.id,
      context_type: 'communication_log',
    };

    switch (row.channel) {
      case MessagingChannel.EMAIL:
        return this.exchange.sendEmail(
          peer,
          {
            to: row.toAddress,
            subject: row.subject ?? '',
            body: row.body,
            attachments: payload.attachments,
          },
          reqParams,
        );
      case MessagingChannel.WHATSAPP:
        return this.exchange.sendWhatsapp(
          peer,
          {
            to: row.toAddress,
            message: row.body,
            smsTemplateId: meta.smsTemplateId ?? undefined,
            smsSenderId: meta.smsSenderId ?? undefined,
            smsType: meta.smsType ?? undefined,
            templateCategory: meta.templateCategory ?? undefined,
            templateParams: payload.templateParams,
            contextName: row.recipientName ?? undefined,
            attachments: payload.attachments,
          },
          reqParams,
        );
      case MessagingChannel.SMS:
        return this.exchange.sendSms(
          peer,
          {
            to: row.toAddress,
            message: row.body,
            smsTemplateId: meta.smsTemplateId ?? undefined,
            smsSenderId: meta.smsSenderId ?? undefined,
            smsType: meta.smsType ?? undefined,
            messageType: meta.messageType ?? undefined,
          },
          reqParams,
        );
      default:
        return null;
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * The tenant's live in-app shares — ONE definition for both the In-App card
   * (`summarize`) and the In-App list (`listInAppShares`), so they always agree.
   */
  private inAppShareWhere(tenantId: string): Prisma.NotificationWhereInput {
    return {
      tenantId,
      verb: { in: [...SHARE_IAM_VERBS] },
      deletedAt: null,
    };
  }

  /**
   * The rows in a displayed state (the Communication page's Status filter),
   * mirroring how the page labels a row: FAILED/CANCELLED → Failed; PENDING with
   * a future `scheduledAt` → Scheduled; any other PENDING → Queued.
   */
  private stateWhere(
    state: CommunicationLogState,
  ): Prisma.CommunicationLogWhereInput {
    const now = new Date();
    switch (state) {
      case 'SENT':
        return { status: CommunicationStatus.SENT };
      case 'FAILED':
        return { status: { in: UNDELIVERED_STATUSES } };
      case 'SCHEDULED':
        return {
          status: CommunicationStatus.PENDING,
          scheduledAt: { gt: now },
        };
      case 'QUEUED':
        return {
          status: CommunicationStatus.PENDING,
          OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
        };
    }
  }

  /**
   * Resolve the raw (un-substituted) body + subject + channel metadata for a send.
   * Precedence: explicit `body` → `templateId` → `feature`-resolved template.
   * @throws InvalidComposePayloadException if none supplied
   * @throws TemplateResolutionFailedException if a `feature` resolves to nothing
   */
  private async resolveBody(
    tenantId: string,
    scopeBranchId: string | null,
    dto: SendMessageDto,
  ): Promise<{
    rawBody: string;
    subject: string | null;
    meta: ExchangeMeta | null;
    templateId: string | null;
  }> {
    if (dto.body && dto.body.trim()) {
      return {
        rawBody: dto.body,
        subject: dto.subject ?? null,
        meta: null,
        templateId: dto.templateId ?? null,
      };
    }
    if (dto.templateId) {
      const t = await this.templateService.findById(
        dto.templateId,
        tenantId,
        scopeBranchId,
      );
      return {
        rawBody: t.template,
        subject: dto.subject ?? t.displayTitle,
        meta: this.metaFromTemplate(t),
        templateId: t.id,
      };
    }
    if (dto.feature) {
      const t = await this.templateService.resolveForDelivery(
        tenantId,
        scopeBranchId,
        dto.channel,
        dto.feature,
      );
      if (!t) {
        throw new TemplateResolutionFailedException(dto.feature, dto.channel);
      }
      return {
        rawBody: t.template,
        subject: dto.subject ?? t.displayTitle,
        meta: this.metaFromTemplate(t),
        templateId: t.id,
      };
    }
    throw new InvalidComposePayloadException(
      'Provide a message body, a templateId, or a feature to resolve a template',
    );
  }

  /** Extract the SMS/WhatsApp gateway metadata from a resolved template. */
  private metaFromTemplate(t: {
    smsTemplateId: string | null;
    smsSenderId: string | null;
    smsType: string | null;
    templateCategory: string | null;
  }): ExchangeMeta {
    return {
      smsTemplateId: t.smsTemplateId,
      smsSenderId: t.smsSenderId,
      smsType: t.smsType,
      templateCategory: t.templateCategory,
    };
  }

  /**
   * Substitute `{key}` placeholders in `raw` with the supplied values (simple
   * string replace, ports Kishan's `fillTemplate`). Unmatched placeholders are
   * left untouched.
   * @param raw the template body with `{placeholder}` tokens
   * @param vars key → value substitution map (keys WITHOUT braces)
   */
  private fillTemplate(raw: string, vars: Record<string, string>): string {
    let out = raw || '';
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{${k}}`).join(v ?? '');
    }
    return out;
  }

  /**
   * The `{placeholder}` keys of a template body, in the order they appear (one
   * entry per occurrence, matching WhatsApp's `{{1}}…{{n}}` positional slots).
   * Turns a template body into the positional `template_params` list aiSensy/Meta
   * expects — the body's placeholder order MUST mirror the approved template.
   * @param raw the template body with `{placeholder}` tokens
   */
  private extractPlaceholders(raw: string): string[] {
    const out: string[] = [];
    const re = /\{([a-zA-Z0-9_]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw || '')) !== null) {
      if (m[1]) out.push(m[1]);
    }
    return out;
  }
}
