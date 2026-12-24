import { InvoicePaymentStatus, Prisma } from '@prisma/client';
import { toNum, roundToTwoDecimalPlaces } from '../../common/utils';
import { PrismaService } from '../../prisma/prisma.service';
import {
  InvoiceAllocationService,
  type InvoiceAllocationResult,
} from './invoice-allocation.service';

/**
 * The pieces of the one-time "carry old invoice receipts onto the invoice's orders" backfill
 * (`scripts/backfill-invoice-allocations.ts`). They live here, not in the script, so the same code can be
 * tested against a real database. The allocation itself is NOT written again: every invoice goes through
 * {@link InvoiceAllocationService.reallocate}, the very function the live app runs on each receipt.
 */

/** Per-invoice transaction limits (an invoice with many orders can take a few seconds). */
export const BACKFILL_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

/** The invoice being processed. */
export interface BackfillInvoiceRef {
  id: string;
  invoiceNo: string;
}

/** One order of the invoice whose paid amount or status changes (or would change). */
export interface BackfillOrderLine {
  orderId: string;
  orderCode: string;
  /** Rupees added to the order's ledger by this run (negative when a reverted receipt's share is taken back). */
  allocated: number;
  paymentBefore: string;
  paymentAfter: string;
  billBefore: string;
  billAfter: string;
}

/** What one invoice's run did (or, in a dry run, would do). */
export interface InvoiceBackfillReport {
  invoice: BackfillInvoiceRef;
  result: InvoiceAllocationResult;
  /** Only the orders that change. */
  orders: BackfillOrderLine[];
  /** Order code by order id, for every order linked to the invoice (used to name the unplaced-money lines). */
  codes: Record<string, string>;
}

/** An invoice that could not be processed. Its transaction was rolled back; running again is safe. */
export interface BackfillFailure {
  invoiceId: string;
  invoiceNo: string;
  message: string;
}

/** The result of one tenant's run. */
export interface TenantBackfillOutcome {
  reports: InvoiceBackfillReport[];
  failures: BackfillFailure[];
}

/**
 * Thrown on purpose at the end of a dry run to roll the transaction back. The report built inside it is
 * carried out on the error, so a dry run shows exactly what `--apply` would do and saves nothing.
 */
class DryRunRollback extends Error {
  constructor(readonly report: InvoiceBackfillReport) {
    super('dry run: rolled back on purpose');
  }
}

interface OrderSnapshot {
  code: string;
  paid: number;
  paymentStatus: string;
  billStatus: string;
}

/** Each order's code, live paid total and stored statuses, read inside the transaction. */
async function snapshotOrders(
  tx: Prisma.TransactionClient,
  tenantId: string,
  orderIds: string[],
): Promise<Map<string, OrderSnapshot>> {
  const out = new Map<string, OrderSnapshot>();
  if (orderIds.length === 0) return out;
  const [orders, paid] = await Promise.all([
    tx.order.findMany({
      where: { id: { in: orderIds }, tenantId },
      select: {
        id: true,
        orderCode: true,
        paymentStatus: true,
        billStatus: true,
      },
    }),
    tx.paymentDetails.groupBy({
      by: ['orderId'],
      where: { tenantId, deletedAt: null, orderId: { in: orderIds } },
      _sum: { paidAmount: true },
    }),
  ]);
  const paidBy = new Map(
    paid.map((p) => [p.orderId, toNum(p._sum.paidAmount)]),
  );
  for (const o of orders) {
    out.set(o.id, {
      code: o.orderCode,
      paid: paidBy.get(o.id) ?? 0,
      paymentStatus: String(o.paymentStatus),
      billStatus: String(o.billStatus),
    });
  }
  return out;
}

/**
 * Process ONE invoice in its own tenant transaction.
 *
 * - `apply`: the invoice row is locked first with a real `SELECT ... FOR UPDATE` (the live app takes the same
 *   lock when it records or reverts a receipt, so the two queue instead of interleaving), the allocation is
 *   written and committed. Nothing is written to the invoice row itself, so its `updatedBy` / `updatedAt` stay as
 *   they were.
 * - dry run: the same code runs and is then ROLLED BACK, so the order statuses in the report are exactly what
 *   `--apply` would produce, and nothing is saved.
 * @param prisma the Prisma service
 * @param allocation the live allocation service (injected so a test can wrap it)
 * @param tenantId tenant to process
 * @param invoice the invoice to process
 * @param apply true to commit, false for a dry run
 * @returns what changed (or would change) and the unplaced-money lines
 */
export async function backfillInvoice(
  prisma: PrismaService,
  allocation: Pick<InvoiceAllocationService, 'reallocate'>,
  tenantId: string,
  invoice: BackfillInvoiceRef,
  apply: boolean,
): Promise<InvoiceBackfillReport> {
  try {
    return await prisma.withTenant(
      tenantId,
      async (tx) => {
        if (apply) {
          // A real row lock; it writes nothing (an empty Prisma update sends no SQL, so it would not lock).
          await tx.$queryRaw`SELECT "id" FROM "invoices" WHERE "id" = ${invoice.id} FOR UPDATE`;
        }
        const links = await tx.invoiceSourceOrder.findMany({
          where: { invoiceId: invoice.id, tenantId, deletedAt: null },
          select: { orderId: true },
        });
        const orderIds = links.map((l) => l.orderId);
        const before = await snapshotOrders(tx, tenantId, orderIds);
        const result = await allocation.reallocate(
          tx,
          tenantId,
          invoice.id,
          null,
        );
        const after = await snapshotOrders(tx, tenantId, orderIds);

        const orders: BackfillOrderLine[] = [];
        const codes: Record<string, string> = {};
        for (const orderId of orderIds) {
          const b = before.get(orderId);
          const a = after.get(orderId);
          if (!b || !a) continue;
          codes[orderId] = a.code;
          const allocated = roundToTwoDecimalPlaces(a.paid - b.paid);
          if (
            allocated !== 0 ||
            a.paymentStatus !== b.paymentStatus ||
            a.billStatus !== b.billStatus
          ) {
            orders.push({
              orderId,
              orderCode: a.code,
              allocated,
              paymentBefore: b.paymentStatus,
              paymentAfter: a.paymentStatus,
              billBefore: b.billStatus,
              billAfter: a.billStatus,
            });
          }
        }
        const report: InvoiceBackfillReport = {
          invoice,
          result,
          orders,
          codes,
        };
        if (!apply) throw new DryRunRollback(report);
        return report;
      },
      BACKFILL_TX_OPTIONS,
    );
  } catch (e) {
    if (e instanceof DryRunRollback) return e.report;
    throw e;
  }
}

/** A readable status, for example `PARTIALLY_PAID` -> `Partially Paid`. */
const label = (s: string): string =>
  s
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

const rs = (n: number): string => `Rs ${n.toFixed(2)}`;

/**
 * The text a person reads before applying: one header line per invoice with something to report, then one line
 * per changed order (code, amount, status before -> after) and one per unplaced-money warning.
 * Returns nothing for an invoice that needs no change and has no warning.
 * @param report one invoice's report
 * @param apply whether the run is committing (changes the wording only)
 */
export function formatInvoiceReport(
  report: InvoiceBackfillReport,
  apply: boolean,
): string[] {
  const { result, invoice, orders, codes } = report;
  const changed = result.created + result.updated + result.reverted;
  const name = (id: string): string => codes[id] ?? id;
  const lines: string[] = [];
  if (changed > 0) {
    lines.push(
      `${invoice.invoiceNo}: ${result.created} row(s) ${apply ? 'created' : 'to create'}, ${result.updated} ${apply ? 'updated' : 'to update'}, ${result.reverted} ${apply ? 'reverted' : 'to revert'}; ${orders.length} order(s) change`,
    );
    for (const o of orders) {
      lines.push(
        `    ${o.orderCode}: ${o.allocated >= 0 ? '+' : '-'}${rs(Math.abs(o.allocated))} | payment ${label(o.paymentBefore)} -> ${label(o.paymentAfter)} | bill ${label(o.billBefore)} -> ${label(o.billAfter)}`,
      );
    }
  }
  const warnings: string[] = [];
  for (const n of result.unplaced) {
    warnings.push(
      n.kind === 'CANCELLED_OR_DELETED_ORDER'
        ? `    WARNING ${name(n.orderId)}: ${rs(n.amount)} of the money received falls on this cancelled or deleted order and is not placed on it`
        : `    WARNING ${name(n.orderId)}: ${rs(n.amount)} of the money received could not be placed here, the order has nothing left to settle (for example it was paid some other way)`,
    );
  }
  if (result.unallocated > 0) {
    warnings.push(
      `    WARNING ${invoice.invoiceNo}: ${rs(result.unallocated)} received in all, but no order took it - needs a human look`,
    );
  }
  if (warnings.length > 0 && changed === 0) {
    lines.push(`${invoice.invoiceNo}: no change, but:`);
  }
  return [...lines, ...warnings];
}

/**
 * Process every live invoice of a tenant that has (or had) a receipt, one transaction each. If one invoice fails,
 * its invoice number and the error are recorded and the run CONTINUES with the next; a failed invoice is rolled
 * back completely, so running the backfill again is safe and picks it up.
 * @param prisma the Prisma service
 * @param allocation the live allocation service (injected so a test can wrap it)
 * @param tenantId tenant to process
 * @param apply true to commit, false for a dry run
 * @param options `invoiceIds` limits the run to those invoices; `log` receives each readable line as it is produced
 * @returns every report and every failure
 */
export async function backfillTenant(
  prisma: PrismaService,
  allocation: Pick<InvoiceAllocationService, 'reallocate'>,
  tenantId: string,
  apply: boolean,
  options: { invoiceIds?: string[]; log?: (line: string) => void } = {},
): Promise<TenantBackfillOutcome> {
  const log = options.log ?? ((): void => undefined);
  // Every live invoice that has (or had) a receipt. Reverted receipts matter too: they may still own rows.
  const invoices = await prisma.runWithTenant(tenantId, () =>
    prisma.invoice.findMany({
      where: {
        tenantId,
        deletedAt: null,
        paymentStatus: { not: InvoicePaymentStatus.CANCELLED },
        payments: { some: { deletedAt: null } },
        ...(options.invoiceIds ? { id: { in: options.invoiceIds } } : {}),
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, invoiceNo: true },
    }),
  );

  const outcome: TenantBackfillOutcome = { reports: [], failures: [] };
  for (const inv of invoices) {
    try {
      const report = await backfillInvoice(
        prisma,
        allocation,
        tenantId,
        inv,
        apply,
      );
      outcome.reports.push(report);
      for (const line of formatInvoiceReport(report, apply)) log(line);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      outcome.failures.push({
        invoiceId: inv.id,
        invoiceNo: inv.invoiceNo,
        message,
      });
      log(
        `FAILED ${inv.invoiceNo} (${inv.id}): ${message.trim().split('\n')[0]}`,
      );
    }
  }
  return outcome;
}
