/**
 * ONE-TIME backfill: carry the money already received on finance invoices onto the invoices' orders.
 *
 * Why: from this release, every invoice receipt is shared out to the invoice's orders (oldest first), so an
 * order inside a paid invoice becomes Paid / Partially Paid on its own. Invoices that were paid BEFORE the
 * release (for example INV-0015: paid in full, its order still "Not Paid") have receipts but no order
 * payment rows. This script runs the same allocation for them.
 *
 * It does not contain the allocation rules: every invoice goes through `InvoiceAllocationService.reallocate`, the
 * function the live app runs on each receipt, so an old invoice and a new one are always treated alike. The
 * per-invoice logic is in `src/modules/invoice/invoice-allocation-backfill.ts`.
 *
 * SAFE TO RE-RUN: the allocation recomputes the whole split from the receipts and only writes rows that differ,
 * so a second run finds nothing to do. Per invoice, in its own transaction. With --apply the invoice row is
 * locked first (a real `SELECT ... FOR UPDATE`, the same lock a live receipt takes), so a receipt recorded by
 * the live app meanwhile, or a second run, queues behind it. The invoice row itself is never changed.
 *
 * ONE INVOICE FAILING does not stop the run: its invoice number and the error are printed, it is rolled back
 * completely, and the run goes on. The script exits with code 1 if any invoice failed; run it again to pick those up.
 *
 * DRY RUN is the default and saves nothing (the real allocation runs inside a transaction that is rolled back,
 * so the statuses shown are exactly what --apply would produce). For each invoice it prints every order that
 * changes (order code, rupees added, payment and bill status before -> after) and a WARNING for every order
 * that holds received money which could not be placed on it (a cancelled or deleted order, or an order already
 * paid some other way), plus invoices where no order took some of the money. Read it before applying.
 *
 * WHEN: in the deploy window, after `prisma migrate deploy` (it needs the `invoice_payment_id` column) and
 * after the backend with the new code is running or at least built. Run it in a quiet period, one run at a time.
 *
 * Run:
 *   pnpm backfill:invoice-allocations                       (dry run, every tenant)
 *   pnpm backfill:invoice-allocations -- --apply            (write)
 *   pnpm backfill:invoice-allocations -- --tenant <id>      (one tenant)
 */
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';

import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { InvoiceAllocationService } from '../src/modules/invoice/invoice-allocation.service';
import {
  backfillTenant,
  type BackfillFailure,
} from '../src/modules/invoice/invoice-allocation-backfill';

const logger = new Logger('InvoiceAllocationBackfill');

interface Stats {
  invoices: number;
  invoicesChanged: number;
  rowsCreated: number;
  rowsUpdated: number;
  rowsReverted: number;
  ordersChanged: number;
  invoicesWithUnplacedMoney: number;
  invoicesFailed: number;
}
const emptyStats = (): Stats => ({
  invoices: 0,
  invoicesChanged: 0,
  rowsCreated: 0,
  rowsUpdated: 0,
  rowsReverted: 0,
  ordersChanged: 0,
  invoicesWithUnplacedMoney: 0,
  invoicesFailed: 0,
});

function parseArgs(argv: string[]): { apply: boolean; tenant: string | null } {
  const apply = argv.includes('--apply');
  const i = argv.indexOf('--tenant');
  const tenant = i >= 0 ? (argv[i + 1] ?? null) : null;
  if (i >= 0 && !tenant) throw new Error('--tenant needs a tenant id');
  return { apply, tenant };
}

async function main(): Promise<void> {
  const { apply, tenant } = parseArgs(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const allocation = app.get(InvoiceAllocationService);
  let failed = false;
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
      `${apply ? 'APPLYING' : 'DRY RUN (nothing is saved)'} - ${tenants.length} tenant(s)`,
    );
    const total = emptyStats();
    const failures: BackfillFailure[] = [];
    for (const { id } of tenants) {
      logger.log(`tenant ${id}`);
      const outcome = await backfillTenant(prisma, allocation, id, apply, {
        log: (line) => logger.log(line),
      });
      const s = emptyStats();
      for (const r of outcome.reports) {
        s.invoices++;
        const changed = r.result.created + r.result.updated + r.result.reverted;
        if (changed > 0) s.invoicesChanged++;
        s.rowsCreated += r.result.created;
        s.rowsUpdated += r.result.updated;
        s.rowsReverted += r.result.reverted;
        s.ordersChanged += r.orders.length;
        if (r.result.unallocated > 0 || r.result.unplaced.length > 0) {
          s.invoicesWithUnplacedMoney++;
        }
      }
      s.invoices += outcome.failures.length;
      s.invoicesFailed = outcome.failures.length;
      failures.push(...outcome.failures);
      logger.log(`tenant ${id}: ${JSON.stringify(s)}`);
      (Object.keys(total) as (keyof Stats)[]).forEach(
        (k) => (total[k] += s[k]),
      );
    }
    logger.log(`TOTAL: ${JSON.stringify(total)}`);
    if (total.invoicesWithUnplacedMoney > 0) {
      logger.warn(
        `${total.invoicesWithUnplacedMoney} invoice(s) above have received money that could not be placed on an order (see the WARNING lines). Look at each before applying.`,
      );
    }
    if (failures.length > 0) {
      failed = true;
      logger.error(
        `${failures.length} invoice(s) FAILED and were rolled back (nothing partial was saved). Fix the cause and run again:\n  ${failures
          .map(
            (f) =>
              `${f.invoiceNo} (${f.invoiceId}): ${f.message.trim().split('\n')[0]}`,
          )
          .join('\n  ')}`,
      );
    }
    if (!apply)
      logger.log('Dry run only. Re-run with --apply to write the order rows.');
  } finally {
    await app.close();
  }
  if (failed) process.exit(1);
}

main().catch((e: unknown) => {
  logger.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
