/**
 * Verify the cross-section edit fix: adding the OTHER section's tests to an order
 * routes them to that section's sub-order (one main order, no duplicate billing
 * entry), and paid/billed orders are refused. Boots the Nest app context, runs
 * each scenario on UNBILLED (draft) orders, dumps the resulting order graph +
 * which Billings section-tabs each order surfaces in, and soft-deletes everything
 * it created.
 *
 * Run: INVENTORY_API_BASE_URL='' npx ts-node scripts/repro-edit-add-section.ts
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { OrderService } from '../src/modules/order/order.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { OrderStatus, OrderType, BillingType, PaymentMode } from '@prisma/client';

const TENANT = '92f6e838-3779-4a74-a823-c1a8e50e2248';
const BRANCH = 'd0a8bf0a-7b97-49d4-82a2-b4411b032f87';
const LAB = '1cc01456-fafd-48d6-acf6-b15e667440d7';
const RAD = '2c321d44-4e19-4dd0-a1ac-e47ae84d26ee';
const PATIENT = 'df28c121-79e9-46ea-abdf-0555d24e12dd';

const createdOrderIds: string[] = [];
let labPrice = 0;
let radPrice = 0;

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail = '') =>
  checks.push({ name, ok, detail });

async function dumpGraph(
  orders: OrderService,
  prisma: PrismaService,
  seedId: string,
  label: string,
) {
  // Resolve the family root — the seed may itself have become a CHILD after a
  // standalone→combined conversion, so follow its parent link.
  const seed = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findUnique({
      where: { id: seedId },
      select: { parentOrderId: true },
    }),
  );
  const rootId = seed?.parentOrderId ?? seedId;
  const rows = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findMany({
      where: { OR: [{ id: rootId }, { parentOrderId: rootId }], deletedAt: null },
      select: {
        orderCode: true,
        orderKind: true,
        section: true,
        netAmount: true,
        paidAmount: true,
        items: {
          where: { deletedAt: null },
          select: { branchLabTestId: true, branchRadiologyTestId: true },
        },
      },
      orderBy: { orderKind: 'asc' },
    }),
  );
  console.log(`\n=== ${label} ===`);
  for (const r of rows) {
    const lab = r.items.filter((i) => i.branchLabTestId).length;
    const rad = r.items.filter((i) => i.branchRadiologyTestId).length;
    console.log(
      `  [${r.orderKind}] ${r.orderCode} section=${r.section ?? '-'} ` +
        `labItems=${lab} radItems=${rad} net=${r.netAmount} paid=${r.paidAmount}`,
    );
  }
  const tabCounts: Record<string, number> = {};
  for (const section of ['DIAGNOSTICS', 'RADIOLOGY'] as const) {
    const list = await orders.findAll(TENANT, BRANCH, {
      page: 1,
      limit: 100,
      section,
    } as any);
    const mine = list.data.filter(
      (r: any) => r.id === rootId || r.parentOrderId === rootId,
    );
    tabCounts[section] = mine.length;
    console.log(
      `  Billings tab [${section}] → ${mine.length} row(s): ` +
        mine
          .map((r: any) => `${r.orderCode}(${r.orderKind},net=${r.netAmount})`)
          .join(', '),
    );
  }
  return tabCounts;
}

function draftPayment(amount: number) {
  return [
    {
      totalAmount: amount,
      netAmount: amount,
      payableAmount: amount,
      paidAmount: 0,
      remainingBalance: amount,
      paymentMode: PaymentMode.CASH,
    },
  ];
}

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const orders = app.get(OrderService);
  const prisma = app.get(PrismaService);

  const [lab, rad] = await prisma.runWithTenant(TENANT, () =>
    Promise.all([
      prisma.branchLabTest.findUnique({ where: { id: LAB }, select: { listPrice: true } }),
      prisma.branchRadiologyTest.findUnique({ where: { id: RAD }, select: { listPrice: true } }),
    ]),
  );
  labPrice = lab?.listPrice ?? 0;
  radPrice = rad?.listPrice ?? 0;
  console.log('Prices → lab', labPrice, 'rad', radPrice);

  const today = new Date().toISOString().slice(0, 10);
  const base = {
    orderDate: today,
    orderType: OrderType.WALK_IN,
    billingType: BillingType.CASH_CLIENT,
    isBillGenerated: true,
    patientId: PATIENT,
    status: OrderStatus.DRAFT,
  };

  // ── S1: standalone radiology DRAFT → add a diagnostic test ──
  const radOnly = await orders.create(TENANT, BRANCH, null, {
    ...base,
    items: [{ branchRadiologyTestId: RAD }],
    payments: draftPayment(radPrice),
  } as any);
  createdOrderIds.push(radOnly.id);
  await dumpGraph(orders, prisma, radOnly.id, 'S1 CREATE (radiology-only draft)');
  const radItemId = (radOnly as any).items.find((i: any) => i.branchRadiologyTestId)?.id;
  await orders.update(radOnly.id, TENANT, null, {
    status: OrderStatus.DRAFT,
    items: [
      { id: radItemId, branchRadiologyTestId: RAD },
      { branchLabTestId: LAB },
    ],
    payments: draftPayment(labPrice + radPrice),
  } as any);
  const s1 = await dumpGraph(orders, prisma, radOnly.id, 'S1 UPDATE (+diagnostic test)');
  check('S1 diagnostic tab has exactly 1 row', s1.DIAGNOSTICS === 1, `got ${s1.DIAGNOSTICS}`);
  check('S1 radiology tab has exactly 1 row', s1.RADIOLOGY === 1, `got ${s1.RADIOLOGY}`);

  // ── S2: standalone diagnostics DRAFT → add a radiology test ──
  const diagOnly = await orders.create(TENANT, BRANCH, null, {
    ...base,
    items: [{ branchLabTestId: LAB }],
    diagnostics: {},
    payments: draftPayment(labPrice),
  } as any);
  createdOrderIds.push(diagOnly.id);
  const labItemId = (diagOnly as any).items.find((i: any) => i.branchLabTestId)?.id;
  await orders.update(diagOnly.id, TENANT, null, {
    status: OrderStatus.DRAFT,
    items: [
      { id: labItemId, branchLabTestId: LAB },
      { branchRadiologyTestId: RAD },
    ],
    payments: draftPayment(labPrice + radPrice),
  } as any);
  const s2 = await dumpGraph(orders, prisma, diagOnly.id, 'S2 UPDATE (diagnostics +radiology test)');
  check('S2 diagnostic tab has exactly 1 row', s2.DIAGNOSTICS === 1, `got ${s2.DIAGNOSTICS}`);
  check('S2 radiology tab has exactly 1 row', s2.RADIOLOGY === 1, `got ${s2.RADIOLOGY}`);

  // ── S3: combined DRAFT → edit the RAD child, add a lab test (the reported bug) ──
  const combined = await orders.create(TENANT, BRANCH, null, {
    ...base,
    items: [{ branchLabTestId: LAB }, { branchRadiologyTestId: RAD }],
    diagnostics: {},
    payments: draftPayment(labPrice + radPrice),
  } as any);
  createdOrderIds.push(combined.id);
  await dumpGraph(orders, prisma, combined.id, 'S3 CREATE (combined draft)');
  const subs = await orders.findSubOrders(combined.id, TENANT);
  const radChild: any = subs.find((c: any) => c.section === 'RADIOLOGY');
  const radChildItemId = radChild?.items?.find((i: any) => i.branchRadiologyTestId)?.id;
  await orders.update(radChild.id, TENANT, null, {
    status: OrderStatus.DRAFT,
    items: [
      { id: radChildItemId, branchRadiologyTestId: RAD },
      { branchLabTestId: LAB },
    ],
    payments: draftPayment(labPrice + radPrice),
  } as any);
  const s3 = await dumpGraph(orders, prisma, combined.id, 'S3 UPDATE of RAD child (+lab test)');
  check('S3 diagnostic tab has exactly 1 row (no duplicate)', s3.DIAGNOSTICS === 1, `got ${s3.DIAGNOSTICS}`);
  check('S3 radiology tab has exactly 1 row', s3.RADIOLOGY === 1, `got ${s3.RADIOLOGY}`);
  // The RAD child must NOT carry a lab item any more (it went to the DIAG child).
  const rows = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findMany({
      where: { parentOrderId: combined.id, deletedAt: null },
      select: { section: true, items: { where: { deletedAt: null }, select: { branchLabTestId: true } } },
    }),
  );
  const radRow = rows.find((r) => r.section === 'RADIOLOGY');
  const diagRow = rows.find((r) => r.section === 'DIAGNOSTICS');
  check('S3 RAD child holds no lab items', (radRow?.items ?? []).every((i) => !i.branchLabTestId), JSON.stringify(radRow?.items));
  check('S3 DIAG child holds 2 lab items', (diagRow?.items ?? []).filter((i) => i.branchLabTestId).length === 2, `got ${(diagRow?.items ?? []).filter((i) => i.branchLabTestId).length}`);

  // ── S4: a PAID order must be refused (cross-section on a billed order) ──
  const paid = await orders.create(TENANT, BRANCH, null, {
    ...base,
    status: OrderStatus.ORDER,
    items: [{ branchRadiologyTestId: RAD }],
    payments: [
      {
        totalAmount: radPrice,
        netAmount: radPrice,
        payableAmount: radPrice,
        paidAmount: radPrice,
        remainingBalance: 0,
        paymentMode: PaymentMode.CASH,
      },
    ],
  } as any);
  createdOrderIds.push(paid.id);
  const paidRadItemId = (paid as any).items.find((i: any) => i.branchRadiologyTestId)?.id;
  let refused = false;
  let refusalCode = '';
  try {
    await orders.update(paid.id, TENANT, null, {
      status: OrderStatus.ORDER,
      items: [
        { id: paidRadItemId, branchRadiologyTestId: RAD },
        { branchLabTestId: LAB },
      ],
      payments: [
        {
          totalAmount: labPrice + radPrice,
          netAmount: labPrice + radPrice,
          payableAmount: labPrice + radPrice,
          paidAmount: labPrice + radPrice,
          remainingBalance: 0,
          paymentMode: PaymentMode.CASH,
        },
      ],
    } as any);
  } catch (e: any) {
    refused = true;
    refusalCode = e?.errorCode ?? e?.constructor?.name ?? 'unknown';
  }
  check('S4 paid order cross-section edit refused', refused && refusalCode === 'CROSS_SECTION_EDIT_NOT_ALLOWED', `refused=${refused} code=${refusalCode}`);

  // ── Cleanup ──
  await prisma.runWithTenant(TENANT, () =>
    prisma.order.updateMany({
      where: {
        OR: [
          { id: { in: createdOrderIds } },
          { parentOrderId: { in: createdOrderIds } },
        ],
      },
      data: { deletedAt: new Date() },
    }),
  );
  console.log('\nCleaned up', createdOrderIds.length, 'root order(s).');

  console.log('\n──────── CHECKS ────────');
  let allOk = true;
  for (const c of checks) {
    if (!c.ok) allOk = false;
    console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `  [${c.detail}]`}`);
  }
  console.log(allOk ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');

  await app.close();
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('REPRO FAILED:', e);
  process.exit(1);
});
