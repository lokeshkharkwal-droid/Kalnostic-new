import { Injectable, Logger } from '@nestjs/common';
import { AuditAction, AuditModule, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ORDER_AUDIT_TRAIL } from '../audit/entities/audit.entity';
import type { RequestAuditActor } from '../../common/utils/audit-actor.util';
import type {
  OrderAuditChange,
  OrderAuditEvent,
  OrderAuditMetadata,
  OrderAuditTrailEntry,
  OrderAuditTrailResponse,
} from './entities/order-audit-trail.entity';
import {
  describeOrderAudit,
  diffOrderSnapshots,
  ORDER_AUDIT_SELECT,
  OrderAuditSnapshot,
  sortChanges,
  summarizeChanges,
  toOrderAuditSnapshot,
} from './utils/order-audit-diff';

/**
 * Who made a change. A full {@link RequestAuditActor} (role, branch, IP) when the
 * change comes from an HTTP request; a bare person id otherwise.
 */
export type OrderAuditActorInput =
  | RequestAuditActor
  | { personId: string | null; branchId?: string | null };

/** One Order Audit Trail row to write. */
export interface OrderAuditRecordInput {
  tenantId: string;
  actor: OrderAuditActorInput | null | undefined;
  orderId: string;
  orderCode: string;
  event: OrderAuditEvent;
  changes: OrderAuditChange[];
  /** `audit_logs.module` (defaults to ORDER; PAYMENT_DETAILS / PATIENT / PHLEBOTOMIST for those actions). */
  module?: AuditModule;
  /** `audit_logs.action` (defaults by event: CREATE for ORDER_CREATED / NOTE_ADDED / PAYMENT_ADDED, DELETE for PAYMENT_DELETED, else UPDATE). */
  action?: AuditAction;
}

/** Before/after recording: the trail row is the diff of `before` and the order as it is now. */
export interface OrderAuditDiffInput extends Omit<
  OrderAuditRecordInput,
  'changes' | 'orderCode'
> {
  /** The order before the change (null = the order was just created). */
  before: OrderAuditSnapshot | null;
  /** Changes that are not order columns (a payment's mode, a note's text …), listed first. */
  extraChanges?: OrderAuditChange[];
  /**
   * Write no row when the diff is empty (nothing on the order changed and there are no extra changes). For an action that can be
   * repeated with no effect, such as Sync price on an order that is already synced. Ignored when the diff itself failed, so a broken
   * diff can never drop a real change.
   */
  skipIfNoChanges?: boolean;
}

const DEFAULT_ACTION: Partial<Record<OrderAuditEvent, AuditAction>> = {
  ORDER_CREATED: AuditAction.CREATE,
  NOTE_ADDED: AuditAction.CREATE,
  PAYMENT_ADDED: AuditAction.CREATE,
  PAYMENT_DELETED: AuditAction.DELETE,
};

/**
 * Order Audit Trail: every change to an order, written to the shared `audit_logs`
 * table (`resource_id` = order id, `metadata.trail = 'ORDER'`, structured old/new
 * values in `metadata.changes`) and read back per order.
 *
 * Rows are written INSIDE the caller's transaction ({@link recordInTx}), so a
 * change is never saved without its history row. Building the diff is plain code
 * wrapped in a try/catch: if it ever throws, a row without field details is
 * written instead, so the business operation itself never fails because of it.
 * There is no update/delete path: the history is append-only.
 */
@Injectable()
export class OrderAuditTrailService {
  private readonly logger = new Logger(OrderAuditTrailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Display-ready snapshot of an order's tracked fields and live lines (names
   * resolved now, so history keeps them after a later rename).
   * @param tx the caller's transaction (or the client, outside one)
   * @param tenantId tenant scope
   * @param orderId the order
   * @returns the snapshot, or null when the order does not exist
   */
  async snapshot(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<OrderAuditSnapshot | null> {
    const row = await tx.order.findFirst({
      where: { id: orderId, tenantId },
      select: ORDER_AUDIT_SELECT,
    });
    if (!row) return null;

    const memberIds = [
      ...new Set(row.items.flatMap((i) => i.selectedMemberBranchLabTestIds)),
    ];
    const [testList, panelList, members] = await Promise.all([
      row.branchLabTestListId
        ? tx.branchLabTestList.findFirst({
            where: { id: row.branchLabTestListId, tenantId },
            select: { name: true },
          })
        : null,
      row.branchLabPanelListId
        ? tx.branchLabPanelList.findFirst({
            where: { id: row.branchLabPanelListId, tenantId },
            select: { name: true },
          })
        : null,
      memberIds.length
        ? tx.branchLabTest.findMany({
            where: { id: { in: memberIds }, tenantId },
            select: { id: true, testName: true },
          })
        : [],
    ]);
    return toOrderAuditSnapshot(row, {
      labTestListName: testList?.name ?? null,
      labPanelListName: panelList?.name ?? null,
      memberTestNames: new Map(members.map((m) => [m.id, m.testName])),
    });
  }

  /**
   * Write the trail row of a change as the difference between `before` and the
   * order as it is now in `tx`. Call it at the end of the transaction, after
   * every write (including the bill rollups).
   */
  async recordDiffInTx(
    tx: Prisma.TransactionClient,
    input: OrderAuditDiffInput,
  ): Promise<void> {
    const after = await this.snapshot(tx, input.tenantId, input.orderId);
    if (!after) return;
    let changes: OrderAuditChange[] = input.extraChanges ?? [];
    let diffFailed = false;
    try {
      changes = sortChanges([
        ...(input.extraChanges ?? []),
        ...diffOrderSnapshots(input.before, after),
      ]);
    } catch (err) {
      diffFailed = true;
      this.logger.error(
        `Order audit diff failed for order ${input.orderId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (input.skipIfNoChanges && !diffFailed && changes.length === 0) return;
    const { skipIfNoChanges: _skip, ...record } = input;
    await this.recordInTx(tx, {
      ...record,
      orderCode: after.orderCode,
      changes,
    });
  }

  /**
   * Write one trail row inside the caller's transaction. A failed insert throws
   * (and rolls the change back): the change must not be saved without it.
   */
  async recordInTx(
    tx: Prisma.TransactionClient,
    input: OrderAuditRecordInput,
  ): Promise<void> {
    const row = this.buildRow(input);
    if (!row) return;
    await this.auditService.recordInTx(tx, row);
  }

  /**
   * Fire-and-forget variant for flows that span several transactions (a patient
   * update): never throws, never blocks the caller.
   */
  record(input: OrderAuditRecordInput): void {
    const row = this.buildRow(input);
    if (row) this.auditService.record(row);
  }

  /** The `audit_logs` row of a trail entry, or null when there is no actor to record. */
  private buildRow(input: OrderAuditRecordInput) {
    const actor = input.actor;
    if (!actor?.personId) {
      this.logger.warn(
        `Order audit ${input.event} on ${input.orderId} skipped: no acting person`,
      );
      return null;
    }
    let description = `${input.event} ${input.orderCode}`;
    let summary: { previousValue: string | null; newValue: string | null } = {
      previousValue: null,
      newValue: null,
    };
    try {
      description = describeOrderAudit(
        input.event,
        input.orderCode,
        input.changes,
      );
      summary = summarizeChanges(input.changes);
    } catch (err) {
      this.logger.error(
        `Order audit wording failed for order ${input.orderId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const metadata: OrderAuditMetadata = {
      trail: ORDER_AUDIT_TRAIL,
      v: 1,
      orderId: input.orderId,
      orderCode: input.orderCode,
      event: input.event,
      changes: input.changes,
      ...summary,
    };
    const full = actor as Partial<RequestAuditActor>;
    return {
      tenantId: input.tenantId,
      branchId: full.branchId ?? null,
      module: input.module ?? AuditModule.ORDER,
      action: input.action ?? DEFAULT_ACTION[input.event] ?? AuditAction.UPDATE,
      description,
      actorPersonId: actor.personId,
      actorRoleKey: full.roleKey ?? null,
      actorRoleLabel: full.roleLabel ?? null,
      ipAddress: full.ipAddress ?? null,
      resourceId: input.orderId,
      metadata: metadata as unknown as Prisma.InputJsonValue,
    };
  }

  /**
   * An order's Audit Trail, newest first. Only Order Audit Trail rows are
   * returned, and a save that changed nothing tracked is left out.
   * @param tenantId tenant scope
   * @param order the order (already checked readable by the caller)
   */
  async list(
    tenantId: string,
    order: { id: string; orderCode: string; patientName: string | null },
  ): Promise<OrderAuditTrailResponse> {
    const rows = await this.auditService.findForResource(tenantId, order.id);
    const entries: OrderAuditTrailEntry[] = [];
    for (const r of rows) {
      const meta = (r.metadata ?? null) as Partial<OrderAuditMetadata> | null;
      if (!meta || meta.trail !== ORDER_AUDIT_TRAIL) continue;
      const changes = Array.isArray(meta.changes) ? meta.changes : [];
      if (changes.length === 0 && meta.event === 'ORDER_UPDATED') continue;
      entries.push({
        id: r.id,
        event: meta.event ?? null,
        module: r.module,
        action: r.action,
        description: r.description,
        createdAt: r.createdAt,
        actorPersonId: r.actorPersonId,
        actorName: r.actorName,
        actorRoleLabel: r.actorRoleLabel,
        changes,
      });
    }
    return { order, entries };
  }
}
