/**
 * ONE-TIME backfill: carry the money already received on finance invoices onto the invoices' orders.
 *
 * Why: from this release, every invoice receipt is shared out to the invoice's orders (oldest first), so an
 * order inside a paid invoice becomes Paid / Partially Paid on its own. Invoices that were paid BEFORE the
 * release (for example INV-0015: paid in full, its order still "Not Paid") have receipts but no order
 * payment rows. This script runs the same allocation for them.
 *
 * SAFE TO RE-RUN: the allocation recomputes the whole split from the receipts and only writes rows that differ,
 * so a second run finds nothing to do. Per invoice, in its own transaction, with the invoice row locked (a
 * receipt recorded by the live app meanwhile queues behind it).
 *
 * DRY RUN is the default and writes nothing: it prints, per invoice, how many order rows it WOULD create or
 * change and which orders would change status, plus every invoice where some received money could NOT be
 * placed on an order (an order cancelled, or already paid some other way, before this rule existed). Read it
 * before applying.
 *
 * WHEN: in the deploy window, after `prisma migrate deploy` (it needs the `invoice_payment_id` column) and
 * after the backend with the new code is running or at least built.
 *
 * Run:
 *   pnpm backfill:invoice-allocations                       (dry run, every tenant)
 *   pnpm backfill:invoice-allocations -- --apply            (write)
 *   pnpm backfill:invoice-allocations -- --tenant <id>      (one tenant)
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { InvoicePaymentStatus } from '@prisma/client';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { InvoiceAllocationService } from '../src/modules/invoice/invoice-allocation.service';

const logger = new Logger('InvoiceAllocationBackfill');
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

interface Stats {
  invoices: number;
  invoicesChanged: number;
  rowsCreated: number;
  rowsUpdated: number;
  rowsReverted: number;
  ordersChanged: number;
  invoicesWithUnplacedMoney: number;
}
const emptyStats = (): Stats => ({
  invoices: 0,
  invoicesChanged: 0,
  rowsCreated: 0,
  rowsUpdated: 0,
  rowsReverted: 0,
  ordersChanged: 0,
  invoicesWithUnplacedMoney: 0,
});

function parseArgs(argv: string[]): { apply: boolean; tenant: string | null } {
  const apply = argv.includes('--apply');
  const i = argv.indexOf('--tenant');
  const tenant = i >= 0 ? (argv[i + 1] ?? null) : null;
  if (i >= 0 && !tenant) throw new Error('--tenant needs a tenant id');
  return { apply, tenant };
}

async function backfillTenant(
  prisma: PrismaService,
  allocation: InvoiceAllocationService,
  tenantId: string,
  apply: boolean,
  unplaced: string[],
): Promise<Stats> {
  const stats = emptyStats();
  // Every live invoice that has (or had) a receipt. Reverted receipts matter too: they may still own rows.
  const invoices = await prisma.runWithTenant(tenantId, () =>
    prisma.invoice.findMany({
      where: {
        tenantId,
        deletedAt: null,
        paymentStatus: { not: InvoicePaymentStatus.CANCELLED },
        payments: { some: { deletedAt: null } },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, invoiceNo: true },
    }),
  );

  for (const inv of invoices) {
    stats.invoices++;
    const result = await prisma.withTenant(
      tenantId,
      async (tx) => {
        // Same row lock the live app takes before touching an invoice's receipts.
        await tx.invoice.update({ where: { id: inv.id }, data: {} });
        return allocation.reallocate(tx, tenantId, inv.id, null, {
          dryRun: !apply,
        });
      },
      TX_OPTIONS,
    );
    const changed = result.created + result.updated + result.reverted;
    if (changed > 0) {
      stats.invoicesChanged++;
      logger.log(
        `${inv.invoiceNo}: ${result.created} row(s) ${apply ? 'created' : 'to create'}, ${result.updated} ${apply ? 'updated' : 'to update'}, ${result.reverted} ${apply ? 'reverted' : 'to revert'}; ${result.orderIds.length} order(s) change`,
      );
    }
    stats.rowsCreated += result.created;
    stats.rowsUpdated += result.updated;
    stats.rowsReverted += result.reverted;
    stats.ordersChanged += result.orderIds.length;
    if (result.unallocated > 0) {
      stats.invoicesWithUnplacedMoney++;
      unplaced.push(
        `${inv.invoiceNo} (tenant ${tenantId}): Rs ${result.unallocated} received but no order could take it`,
      );
    }
  }
  return stats;
}

async function main(): Promise<void> {
  const { apply, tenant } = parseArgs(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const allocation = app.get(InvoiceAllocationService);
  try {
    // Refuse to run where every query would silently see ZERO rows: a database role that row-level security
    // applies to (not a superuser, no BYPASSRLS) is only given a tenant by the app when RLS_ENABLED=true.
    const [role] = await prisma.$queryRaw<
      { name: string; privileged: boolean }[]
    >`SELECT current_user::text AS name, (r.rolsuper OR r.rolbypassrls) AS privileged FROM pg_roles r WHERE r.rolname = current_user`;
    const rlsOn = process.env.RLS_ENABLED === 'true';
    if (role && !role.privileged && !rlsOn) {
      throw new Error(
        `Database role "${role.name}" is subject to row-level security but RLS_ENABLED is not "true": every query would return 0 rows. Set RLS_ENABLED=true or run as a role that bypasses RLS.`,
      );
    }
    logger.log(
      `database role "${role?.name}" (${role?.privileged ? 'bypasses RLS' : 'subject to RLS'}), RLS_ENABLED=${rlsOn}`,
    );
    const tenants = tenant
      ? [{ id: tenant }]
      : await prisma.tenant.findMany({ select: { id: true } });
    logger.log(
      `${apply ? 'APPLYING' : 'DRY RUN (nothing is written)'} - ${tenants.length} tenant(s)`,
    );
    const total = emptyStats();
    const unplaced: string[] = [];
    for (const { id } of tenants) {
      const s = await backfillTenant(prisma, allocation, id, apply, unplaced);
      logger.log(`tenant ${id}: ${JSON.stringify(s)}`);
      (Object.keys(total) as (keyof Stats)[]).forEach(
        (k) => (total[k] += s[k]),
      );
    }
    logger.log(`TOTAL: ${JSON.stringify(total)}`);
    if (unplaced.length)
      logger.warn(
        `Invoice money that could not be placed on an order (needs a human look):\n  ${unplaced.join('\n  ')}`,
      );
    if (!apply)
      logger.log('Dry run only. Re-run with --apply to write the order rows.');
  } finally {
    await app.close();
  }
}

main().catch((e: unknown) => {
  logger.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
