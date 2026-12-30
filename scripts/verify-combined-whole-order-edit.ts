/**
 * Verify the COMBINED whole-order edit (`combinedEdit`): editing a combined
 * (diagnostic + radiology) order's BOTH sub-orders at once reconciles the whole
 * family — no duplicate lines, billing re-split per sub-order, collected money
 * preserved, and a section emptied with no money collapses the order back to a
 * standalone (while a section emptied WITH money is kept refund-pending). Boots
 * the Nest app context, runs each scenario, dumps the resulting graph + which
 * Billings section-tabs each order surfaces in, and soft-deletes everything it
 * created.
 *
 * Run: INVENTORY_API_BASE_URL='' npx ts-node scripts/verify-combined-whole-order-edit.ts
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { OrderService } from '../src/modules/order/order.service';
import { PrismaService } from '../src/prisma/prisma.service';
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

const createdOrderIds: string[] = [];
let labPrice = 0;
let radPrice = 0;

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail = '') =>
  checks.push({ name, ok, detail });

interface FamilyRow {
  id: string;
  orderCode: string;
  orderKind: string;
  section: string | null;
  deletedAt: Date | null;
  net: number;
  paid: number;
  labItems: number;
  radItems: number;
  directItems: number;
}

async function familyRows(
  prisma: PrismaService,
  rootId: string,
): Promise<FamilyRow[]> {
  const seed = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findUnique({
      where: { id: rootId },
      select: { parentOrderId: true },
    }),
  );
  const root = seed?.parentOrderId ?? rootId;
  const rows = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findMany({
      where: { OR: [{ id: root }, { parentOrderId: root }], deletedAt: null },
      select: {
        id: true,
        orderCode: true,
        orderKind: true,
        section: true,
        deletedAt: true,
        netAmount: true,
        paidAmount: true,
        items: {
          where: { deletedAt: null },
          select: {
            branchLabTestId: true,
            branchRadiologyTestId: true,
            direct: true,
          },
        },
      },
      orderBy: { orderKind: 'asc' },
    }),
  );
  return rows.map((r) => ({
    id: r.id,
    orderCode: r.orderCode,
    orderKind: r.orderKind,
    section: r.section,
    deletedAt: r.deletedAt,
    net: r.netAmount,
    paid: r.paidAmount,
    labItems: r.items.filter((i) => i.branchLabTestId).length,
    radItems: r.items.filter((i) => i.branchRadiologyTestId).length,
    directItems: r.items.filter((i) => i.direct).length,
  }));
}

async function dump(
  orders: OrderService,
  prisma: PrismaService,
  rootId: string,
  label: string,
): Promise<{ tabs: Record<string, number>; rows: FamilyRow[] }> {
  const rows = await familyRows(prisma, rootId);
  console.log(`\n=== ${label} ===`);
  for (const r of rows) {
    console.log(
      `  [${r.orderKind}] ${r.orderCode} section=${r.section ?? '-'} ` +
        `lab=${r.labItems} rad=${r.radItems} direct=${r.directItems} ` +
        `net=${r.net} paid=${r.paid}`,
    );
  }
  const seed = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findUnique({
      where: { id: rootId },
      select: { parentOrderId: true },
    }),
  );
  const root = seed?.parentOrderId ?? rootId;
  const tabs: Record<string, number> = {};
  for (const section of ['DIAGNOSTICS', 'RADIOLOGY'] as const) {
    const list = await orders.findAll(TENANT, BRANCH, {
      page: 1,
      limit: 100,
      section,
    } as never);
    const mine = (list.data as Array<Record<string, unknown>>).filter(
      (r) => r.id === root || r.parentOrderId === root || r.id === rootId,
    );
    tabs[section] = mine.length;
    console.log(
      `  Billings tab [${section}] → ${mine.length} row(s): ` +
        mine
          .map((r) => `${r.orderCode}(${r.orderKind},net=${r.netAmount})`)
          .join(', '),
    );
  }
  return { tabs, rows };
}

const base = {
  orderType: OrderType.WALK_IN,
  billingType: BillingType.CASH_CLIENT,
  isBillGenerated: true,
  patientId: PATIENT,
};

function paidPayment(net: number, paid: number) {
  return [
    {
      totalAmount: net,
      netAmount: net,
      payableAmount: net,
      paidAmount: paid,
      remainingBalance: Math.max(0, net - paid),
      paymentMode: PaymentMode.CASH,
    },
  ];
}

async function createCombined(
  orders: OrderService,
  status: OrderStatus,
  paid: number,
) {
  const today = new Date().toISOString().slice(0, 10);
  const o = await orders.create(TENANT, BRANCH, null, {
    ...base,
    orderDate: today,
    status,
    items: [{ branchLabTestId: LAB }, { branchRadiologyTestId: RAD }],
    diagnostics: {},
    payments: paidPayment(labPrice + radPrice, paid),
  } as never);
  createdOrderIds.push(o.id);
  return o.id; // parent id
}

async function childItemIds(orders: OrderService, parentId: string) {
  const subs = await orders.findSubOrders(parentId, TENANT);
  const diag = subs.find((c) => c.section === 'DIAGNOSTICS') as never as {
    id: string;
    items: Array<{ id: string; branchLabTestId: string | null }>;
  };
  const rad = subs.find((c) => c.section === 'RADIOLOGY') as never as {
    id: string;
    items: Array<{ id: string; branchRadiologyTestId: string | null }>;
  };
  return {
    labItemId: diag?.items.find((i) => i.branchLabTestId)?.id,
    radItemId: rad?.items.find((i) => i.branchRadiologyTestId)?.id,
  };
}

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const orders = app.get(OrderService);
  const prisma = app.get(PrismaService);

  const [lab, rad] = await prisma.runWithTenant(TENANT, () =>
    Promise.all([
      prisma.branchLabTest.findUnique({
        where: { id: LAB },
        select: { listPrice: true },
      }),
      prisma.branchRadiologyTest.findUnique({
        where: { id: RAD },
        select: { listPrice: true },
      }),
    ]),
  );
  labPrice = lab?.listPrice ?? 0;
  radPrice = rad?.listPrice ?? 0;
  const full = labPrice + radPrice;
  console.log('Prices → lab', labPrice, 'rad', radPrice, 'full', full);

  // NOTE: scenarios use DRAFT orders (which still split collected money across the
  // two sub-orders via createCombinedInTx) so the create path never hits the
  // inventory-consumption gate (status=ORDER only); the combinedEdit reconcile /
  // money-split / collapse paths are status-agnostic, so this faithfully exercises
  // them without a configured inventory upstream.

  // ── C1: combined with money → combinedEdit keep BOTH + add a direct diagnostic line ──
  const c1 = await createCombined(orders, OrderStatus.DRAFT, full);
  await dump(orders, prisma, c1, 'C1 CREATE (combined, fully paid)');
  const ids1 = await childItemIds(orders, c1);
  await orders.update(c1, TENANT, null, {
    combinedEdit: true,
    status: OrderStatus.DRAFT,
    items: [
      { id: ids1.labItemId, branchLabTestId: LAB },
      { id: ids1.radItemId, branchRadiologyTestId: RAD },
      { direct: 'Extra diagnostic charge', unitPrice: 100 },
    ],
    diagnostics: {},
    payments: paidPayment(full + 100, full + 100),
  } as never);
  const r1 = await dump(
    orders,
    prisma,
    c1,
    'C1 UPDATE (keep both + add direct, pay extra)',
  );
  check(
    'C1 diagnostic tab = 1 row (no duplicate)',
    r1.tabs.DIAGNOSTICS === 1,
    `got ${r1.tabs.DIAGNOSTICS}`,
  );
  check(
    'C1 radiology tab = 1 row (no duplicate)',
    r1.tabs.RADIOLOGY === 1,
    `got ${r1.tabs.RADIOLOGY}`,
  );
  const c1Diag = r1.rows.find((r) => r.section === 'DIAGNOSTICS');
  const c1Rad = r1.rows.find((r) => r.section === 'RADIOLOGY');
  check(
    'C1 DIAG child = 1 lab + 1 direct (kept, not duplicated)',
    c1Diag?.labItems === 1 && c1Diag?.directItems === 1,
    JSON.stringify(c1Diag),
  );
  check(
    'C1 RAD child = 1 rad (kept, not duplicated)',
    c1Rad?.radItems === 1,
    JSON.stringify(c1Rad),
  );
  check(
    'C1 DIAG net reflects the added ₹100 charge',
    (c1Diag?.net ?? 0) === labPrice + 100,
    `got ${c1Diag?.net}, want ${labPrice + 100}`,
  );
  check(
    'C1 whole family paid == full+100 (extra collected)',
    (c1Diag?.paid ?? 0) + (c1Rad?.paid ?? 0) === full + 100,
    `got ${(c1Diag?.paid ?? 0) + (c1Rad?.paid ?? 0)}`,
  );

  // ── C2: combined with money → combinedEdit remove ALL radiology (had money) ──
  const c2 = await createCombined(orders, OrderStatus.DRAFT, full);
  const ids2 = await childItemIds(orders, c2);
  await orders.update(c2, TENANT, null, {
    combinedEdit: true,
    status: OrderStatus.DRAFT,
    items: [{ id: ids2.labItemId, branchLabTestId: LAB }],
    diagnostics: {},
    payments: paidPayment(labPrice, full), // net drops to lab; paid stays full → rad refundable
  } as never);
  const r2 = await dump(
    orders,
    prisma,
    c2,
    'C2 UPDATE (remove all radiology — had money)',
  );
  const c2Rad = r2.rows.find((r) => r.section === 'RADIOLOGY');
  const c2Diag = r2.rows.find((r) => r.section === 'DIAGNOSTICS');
  check(
    'C2 kept combined (NOT collapsed) — RAD child still present',
    !!c2Rad,
    'rad child missing',
  );
  check(
    'C2 RAD child emptied (0 items) but keeps its collected money',
    c2Rad?.radItems === 0 && (c2Rad?.paid ?? 0) > 0,
    JSON.stringify(c2Rad),
  );
  check(
    'C2 RAD child net = 0 (refund-pending)',
    c2Rad?.net === 0,
    `got ${c2Rad?.net}`,
  );
  check(
    'C2 radiology tab still shows the refund-pending row',
    r2.tabs.RADIOLOGY === 1,
    `got ${r2.tabs.RADIOLOGY}`,
  );
  check(
    'C2 DIAG child survives with its lab item',
    c2Diag?.labItems === 1,
    JSON.stringify(c2Diag),
  );

  // ── C3: combined DRAFT (no money) → combinedEdit remove ALL radiology → collapse ──
  const c3 = await createCombined(orders, OrderStatus.DRAFT, 0);
  const subs3 = await orders.findSubOrders(c3, TENANT);
  const diag3 = subs3.find((c) => c.section === 'DIAGNOSTICS') as never as {
    id: string;
    items: Array<{ id: string; branchLabTestId: string | null }>;
  };
  const rad3Id = (
    subs3.find((c) => c.section === 'RADIOLOGY') as { id: string }
  ).id;
  const diag3Id = diag3.id; // the survivor-to-be (promoted to STANDALONE on collapse)
  const labItemId3 = diag3.items.find((i) => i.branchLabTestId)?.id;
  await orders.update(c3, TENANT, null, {
    combinedEdit: true,
    status: OrderStatus.DRAFT,
    items: [{ id: labItemId3, branchLabTestId: LAB }],
    diagnostics: {},
    payments: paidPayment(labPrice, 0),
  } as never);
  await dump(
    orders,
    prisma,
    diag3Id,
    'C3 UPDATE (remove all radiology — no money → collapse)',
  );
  // The survivor is the old diagnostic child, now STANDALONE (parent + rad child
  // soft-deleted). Track it by id (its parent/section changed on collapse).
  const diagList = await orders.findAll(TENANT, BRANCH, {
    page: 1,
    limit: 200,
    section: 'DIAGNOSTICS',
  } as never);
  const radList = await orders.findAll(TENANT, BRANCH, {
    page: 1,
    limit: 200,
    section: 'RADIOLOGY',
  } as never);
  const survivorInDiag = (diagList.data as Array<{ id: string }>).some(
    (r) => r.id === diag3Id,
  );
  const radGone = !(radList.data as Array<{ id: string }>).some(
    (r) => r.id === rad3Id || r.id === diag3Id,
  );
  check(
    'C3 collapsed → survivor shows in the Diagnostics tab',
    survivorInDiag,
    `diag3Id=${diag3Id}`,
  );
  check(
    'C3 collapsed → nothing of this family in the Radiology tab',
    radGone,
    `rad3Id=${rad3Id}`,
  );
  const c3Survivor = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findUnique({
      where: { id: diag3Id },
      select: {
        orderKind: true,
        parentOrderId: true,
        section: true,
        deletedAt: true,
      },
    }),
  );
  check(
    'C3 survivor promoted to STANDALONE (no parent, no section, active)',
    c3Survivor?.orderKind === 'STANDALONE' &&
      c3Survivor?.parentOrderId === null &&
      c3Survivor?.section === null &&
      c3Survivor?.deletedAt === null,
    JSON.stringify(c3Survivor),
  );
  const c3Parent = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findUnique({
      where: { id: c3 },
      select: { deletedAt: true },
    }),
  );
  const c3Rad = await prisma.runWithTenant(TENANT, () =>
    prisma.order.findUnique({
      where: { id: rad3Id },
      select: { deletedAt: true },
    }),
  );
  check(
    'C3 parent + rad child soft-deleted on collapse',
    !!c3Parent?.deletedAt && !!c3Rad?.deletedAt,
    `parent=${c3Parent?.deletedAt} rad=${c3Rad?.deletedAt}`,
  );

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
    console.log(
      `  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `  [${c.detail}]`}`,
    );
  }
  console.log(allOk ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');

  await app.close();
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => {
  console.error('VERIFY FAILED:', e);
  process.exit(1);
});
