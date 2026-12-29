/**
 * Verifies the Finance combined-branch section filter end-to-end against REAL
 * data (current source — no rebuild needed), at the service layer the endpoints
 * call:
 *
 *   1. A COMBINED order (lab + radiology, fully paid) → PARENT + 2 CHILD.
 *      - Billing/Collection/Outstanding records under section=RADIOLOGY show ONLY
 *        the radiology sub-order (its own money), DIAGNOSTICS only the diagnostic
 *        sub-order, and the PARENT is never listed.
 *      - Radiology + Diagnostics summary == All (reconciles to the rupee).
 *   2. A STANDALONE radiology-only + a STANDALONE diagnostic-only order (section
 *      is NULL on standalones) → proves the item-based arm of the section filter.
 *   3. Finance → Payments (FinancePaymentsService.getSummary): the DIRECT section
 *      filter keeps a sub-order's payment under its own section and excludes it
 *      from the other; standalones classify by their items.
 *
 * Run: INVENTORY_API_BASE_URL='' npx ts-node scripts/verify-finance-section-filter.ts
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { OrderService } from '../src/modules/order/order.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinancePaymentsService } from '../src/modules/finance-payments/finance-payments.service';
import {
  OrderStatus,
  OrderType,
  BillingType,
  PaymentMode,
} from '@prisma/client';

const TENANT = '92f6e838-3779-4a74-a823-c1a8e50e2248';
const BRANCH = 'd0a8bf0a-7b97-49d4-82a2-b4411b032f87';
const LAB = '1cc01456-fafd-48d6-acf6-b15e667440d7';
const RAD = '2c321d44-4e19-4dd0-a1ac-e47ae84d26ee';
const PATIENT = 'df28c121-79e9-46ea-abdf-0555d24e12dd';

const BILLING_STATUSES = [
  OrderStatus.ORDER,
  OrderStatus.APPOINTMENT,
  OrderStatus.CANCELLED,
];

let passed = 0;
let failed = 0;
const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
function check(label: string, ok: boolean, detail = '') {
  (ok ? passed++ : failed++, console.log(`  ${ok ? '✓' : '✗ FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`));
}

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const orders = app.get(OrderService);
  const prisma = app.get(PrismaService);
  const payments = app.get(FinancePaymentsService);

  const [lab, rad] = await prisma.runWithTenant(TENANT, () =>
    Promise.all([
      prisma.branchLabTest.findUnique({ where: { id: LAB }, select: { listPrice: true } }),
      prisma.branchRadiologyTest.findUnique({ where: { id: RAD }, select: { listPrice: true } }),
    ]),
  );
  const labPrice = Number(lab?.listPrice ?? 0);
  const radPrice = Number(rad?.listPrice ?? 0);
  const gross = labPrice + radPrice;
  console.log(`Prices → lab=${labPrice} rad=${radPrice} combinedGross=${gross}\n`);

  const mkOrder = (items: unknown[], amount: number) =>
    orders.create(TENANT, BRANCH, null, {
      status: OrderStatus.ORDER,
      orderDate: new Date().toISOString().slice(0, 10),
      orderType: OrderType.WALK_IN,
      billingType: BillingType.CASH_CLIENT,
      isBillGenerated: true,
      patientId: PATIENT,
      items,
      payments: [
        {
          totalAmount: amount,
          netAmount: amount,
          payableAmount: amount,
          paidAmount: amount,
          remainingBalance: 0,
          paymentMode: PaymentMode.CASH,
        },
      ],
    } as never);

  // ── Create the three fixtures ──────────────────────────────────────────────
  const combined = await mkOrder([{ branchLabTestId: LAB }, { branchRadiologyTestId: RAD }], gross);
  const children = await orders.findSubOrders(combined.id, TENANT);
  const radChild = children.find((c: any) => c.section === 'RADIOLOGY') as any;
  const diagChild = children.find((c: any) => c.section === 'DIAGNOSTICS') as any;
  const standaloneRad = (await mkOrder([{ branchRadiologyTestId: RAD }], radPrice)) as any;
  const standaloneDiag = (await mkOrder([{ branchLabTestId: LAB }], labPrice)) as any;

  console.log(
    `Fixtures → combined=${combined.orderCode} (rad child ${radChild?.orderCode}, diag child ${diagChild?.orderCode}), ` +
      `standaloneRad=${standaloneRad.orderCode}, standaloneDiag=${standaloneDiag.orderCode}\n`,
  );

  const q = (extra: Record<string, unknown>) =>
    ({ statuses: BILLING_STATUSES, branchId: BRANCH, page: 1, limit: 200, ...extra } as never);

  const records = (report: any, section: string | undefined, search: string) =>
    prisma.runWithTenant(TENANT, () =>
      orders.billingRecords(TENANT, BRANCH, report, 'all', q({ section, search })),
    );
  const summary = (report: any, section: string | undefined, search: string) =>
    prisma.runWithTenant(TENANT, () =>
      orders.billingSummary(TENANT, BRANCH, report, 'all', q({ section, search })),
    );

  // ── 1. Combined order: sub-order-level records ─────────────────────────────
  console.log('── Combined order — Billing records scope to one sub-order ──');
  const radRows = (await records('billing', 'RADIOLOGY', combined.orderCode)).data as any[];
  const diagRows = (await records('billing', 'DIAGNOSTICS', combined.orderCode)).data as any[];
  const allRows = (await records('billing', undefined, combined.orderCode)).data as any[];
  const ids = (rows: any[]) => new Set(rows.map((r) => r.id));

  check('RADIOLOGY shows the radiology child only', ids(radRows).has(radChild.id) && !ids(radRows).has(diagChild.id));
  check('RADIOLOGY never shows the PARENT aggregate', !ids(radRows).has(combined.id));
  const radRow = radRows.find((r) => r.id === radChild.id);
  check('radiology row carries ONLY its own money (net == radPrice)', !!radRow && near(Number(radRow.netAmount), radPrice), `net=${radRow?.netAmount} vs ${radPrice}`);

  check('DIAGNOSTICS shows the diagnostic child only', ids(diagRows).has(diagChild.id) && !ids(diagRows).has(radChild.id));
  const diagRow = diagRows.find((r) => r.id === diagChild.id);
  check('diagnostic row carries ONLY its own money (net == labPrice)', !!diagRow && near(Number(diagRow.netAmount), labPrice), `net=${diagRow?.netAmount} vs ${labPrice}`);

  check('All shows BOTH children as separate rows (parent excluded)', ids(allRows).has(radChild.id) && ids(allRows).has(diagChild.id) && !ids(allRows).has(combined.id));

  // ── 2. Reconciliation: Radiology + Diagnostics == All (per report) ─────────
  console.log('\n── Reconciliation: Radiology + Diagnostics == All ──');
  for (const report of ['billing', 'collection', 'outstanding'] as const) {
    const metric = report === 'collection' ? 'paid' : report === 'outstanding' ? 'due' : 'net';
    const a = (await summary(report, undefined, combined.orderCode)) as any;
    const r = (await summary(report, 'RADIOLOGY', combined.orderCode)) as any;
    const d = (await summary(report, 'DIAGNOSTICS', combined.orderCode)) as any;
    check(
      `${report}: ${metric}(Rad) + ${metric}(Diag) == ${metric}(All)`,
      near(Number(r[metric]) + Number(d[metric]), Number(a[metric])),
      `${r[metric]} + ${d[metric]} = ${Number(r[metric]) + Number(d[metric])} vs ${a[metric]}`,
    );
  }

  // ── 3. Standalone single-section orders (item-based arm) ───────────────────
  console.log('\n── Standalone single-section orders (matched by items, section=NULL) ──');
  const srR = (await summary('billing', 'RADIOLOGY', standaloneRad.orderCode)) as any;
  const srD = (await summary('billing', 'DIAGNOSTICS', standaloneRad.orderCode)) as any;
  check('standalone radiology: net under RADIOLOGY == price', near(Number(srR.net), radPrice), `${srR.net} vs ${radPrice}`);
  check('standalone radiology: net under DIAGNOSTICS == 0', near(Number(srD.net), 0), `${srD.net}`);
  const sdD = (await summary('billing', 'DIAGNOSTICS', standaloneDiag.orderCode)) as any;
  const sdR = (await summary('billing', 'RADIOLOGY', standaloneDiag.orderCode)) as any;
  check('standalone diagnostic: net under DIAGNOSTICS == price', near(Number(sdD.net), labPrice), `${sdD.net} vs ${labPrice}`);
  check('standalone diagnostic: net under RADIOLOGY == 0', near(Number(sdR.net), 0), `${sdR.net}`);

  // ── 4. Finance → Payments: DIRECT section filter ───────────────────────────
  console.log('\n── Finance → Payments: Direct payment section filter ──');
  const paySummary = (section: string | undefined, search: string) =>
    prisma.runWithTenant(TENANT, () =>
      payments.getSummary(TENANT, { branchId: BRANCH, search, section } as never),
    );
  // Combined radiology child's cash payment stays under RADIOLOGY, excluded from DIAGNOSTICS.
  const prR = (await paySummary('RADIOLOGY', radChild.orderCode)) as any;
  const prD = (await paySummary('DIAGNOSTICS', radChild.orderCode)) as any;
  check('payments: radiology child cash under RADIOLOGY == radPrice', near(Number(prR.cash), radPrice), `${prR.cash} vs ${radPrice}`);
  check('payments: radiology child cash under DIAGNOSTICS == 0', near(Number(prD.cash), 0), `${prD.cash}`);
  // Standalone radiology (items arm).
  const psR = (await paySummary('RADIOLOGY', standaloneRad.orderCode)) as any;
  const psD = (await paySummary('DIAGNOSTICS', standaloneRad.orderCode)) as any;
  check('payments: standalone radiology cash under RADIOLOGY == price', near(Number(psR.cash), radPrice), `${psR.cash} vs ${radPrice}`);
  check('payments: standalone radiology cash under DIAGNOSTICS == 0', near(Number(psD.cash), 0), `${psD.cash}`);

  console.log(`\n${failed === 0 ? '✅ ALL PASSED' : '❌ FAILURES'} — ${passed} passed, ${failed} failed`);
  await app.close();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('VERIFY FAILED:', e);
  process.exit(1);
});
