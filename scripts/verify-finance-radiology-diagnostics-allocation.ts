/**
 * Verifies the three Radiology-first allocation changes end-to-end against REAL
 * data, at the service layer the endpoints call:
 *
 *   1. Invoice "Receive Payment" — a partial receipt clears each order's Radiology
 *      sub-order before its Diagnostics, order by order (registration sequence).
 *   2. Finance -> Payments section filter — an invoice receipt is split by its actual
 *      per-order allocation: Radiology + Diagnostics reconcile to the "All" total.
 *   3. Settlement "Settle" — a partial payout clears Radiology-first, order by order,
 *      and the derived per-section breakdown reflects it.
 *
 * Fixtures are combined (lab + radiology) REFERRED_BY orders so each has a Radiology
 * and a Diagnostics sub-order under one referral party.
 *
 * Run: INVENTORY_API_BASE_URL='' npx ts-node scripts/verify-finance-radiology-diagnostics-allocation.ts
 */
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { OrderService } from '../src/modules/order/order.service';
import { InvoiceService } from '../src/modules/invoice/invoice.service';
import { SettlementService } from '../src/modules/settlement/settlement.service';
import { FinancePaymentsService } from '../src/modules/finance-payments/finance-payments.service';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  OrderStatus,
  OrderType,
  BillingType,
  PaymentMode,
  InvoicePartyType,
  SettlementPartyType,
  InvoicePaymentFor,
  PaymentEntryType,
} from '@prisma/client';

const TENANT = '92f6e838-3779-4a74-a823-c1a8e50e2248';
const BRANCH = 'd0a8bf0a-7b97-49d4-82a2-b4411b032f87';
const LAB = '1cc01456-fafd-48d6-acf6-b15e667440d7';
const RAD = '2c321d44-4e19-4dd0-a1ac-e47ae84d26ee';
const PATIENT = 'df28c121-79e9-46ea-abdf-0555d24e12dd';
const DOCTOR = '891fb702-c2a9-41ba-b1d3-afed27d90bf5'; // a REFERRED_BY referral doctor

let passed = 0;
let failed = 0;
const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
function check(label: string, ok: boolean, detail = '') {
  ok ? passed++ : failed++;
  console.log(`  ${ok ? '✓' : '✗ FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
}

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const orders = app.get(OrderService);
  const invoices = app.get(InvoiceService);
  const settlements = app.get(SettlementService);
  const payments = app.get(FinancePaymentsService);
  const prisma = app.get(PrismaService);
  const T = <X>(fn: () => Promise<X>) => prisma.runWithTenant(TENANT, fn);

  const [lab, rad] = await T(() =>
    Promise.all([
      prisma.branchLabTest.findUnique({ where: { id: LAB }, select: { listPrice: true } }),
      prisma.branchRadiologyTest.findUnique({ where: { id: RAD }, select: { listPrice: true } }),
    ]),
  );
  const labPrice = Number(lab?.listPrice ?? 0);
  const radPrice = Number(rad?.listPrice ?? 0);
  const gross = labPrice + radPrice;
  console.log(`Prices → lab(DIAG)=${labPrice} rad(RAD)=${radPrice} combined=${gross}\n`);

  // paid=false → a small partial payment so the order carries a net snapshot with a
  // real due (a fully-unpaid order reads net=0). paid=true → fully collected.
  const mkCombined = (paid: boolean) =>
    orders.create(TENANT, BRANCH, null, {
      status: OrderStatus.ORDER,
      orderDate: new Date().toISOString().slice(0, 10),
      orderType: OrderType.WALK_IN,
      billingType: BillingType.CASH_CLIENT,
      isBillGenerated: true,
      patientId: PATIENT,
      referredByDoctorId: DOCTOR,
      items: [{ branchLabTestId: LAB }, { branchRadiologyTestId: RAD }],
      payments: [
        {
          totalAmount: gross,
          netAmount: gross,
          payableAmount: gross,
          paidAmount: paid ? gross : 0,
          remainingBalance: paid ? 0 : gross,
          paymentMode: PaymentMode.CASH,
        },
      ],
    } as never);

  const childrenOf = async (parentId: string) => {
    const kids = (await T(() => orders.findSubOrders(parentId, TENANT))) as any[];
    return {
      rad: kids.find((c) => c.section === 'RADIOLOGY') as any,
      diag: kids.find((c) => c.section === 'DIAGNOSTICS') as any,
    };
  };
  const figures = (orderId: string) =>
    T(() =>
      prisma.paymentDetails.aggregate({
        where: { orderId, tenantId: TENANT, deletedAt: null, revertedAt: null },
        _sum: { netAmount: true, paidAmount: true },
      }),
    ).then((a) => ({
      net: Number(a._sum.netAmount ?? 0),
      paid: Number(a._sum.paidAmount ?? 0),
    }));
  const paidOf = (orderId: string) => figures(orderId).then((f) => f.paid);
  const dueOf = (orderId: string) => figures(orderId).then((f) => f.net - f.paid);

  // Outstanding (invoice) fixtures need a partial payment; enable partial billing on
  // the test branch for the run and restore the original value in `finally`.
  let reg = await T(() =>
    prisma.registrationSetting.findFirst({ where: { branchId: BRANCH, tenantId: TENANT } }),
  );
  let createdReg = false;
  const originalPartial = reg?.ChargesAndDeductions_AllowPartialBilling;
  const originalDues = reg?.ChargesAndDeductions_AllowOrderWithoutClearingPreviousDues;
  const enableData = {
    ChargesAndDeductions_AllowPartialBilling: true,
    ChargesAndDeductions_AllowOrderWithoutClearingPreviousDues: true,
  };
  if (!reg) {
    reg = await T(() =>
      prisma.registrationSetting.create({
        data: { tenantId: TENANT, branchId: BRANCH, ...enableData },
      }),
    );
    createdReg = true;
  } else {
    await T(() =>
      prisma.registrationSetting.update({ where: { id: reg!.id }, data: enableData }),
    );
  }

  try {
  // ══ PART 1 + 3: Invoice receive-payment Radiology-first + Payments split ══════
  console.log('══ PART 1 — Invoice Receive Payment: Radiology-first, order by order ══');
  const o1 = await mkCombined(false);
  const o2 = await mkCombined(false);
  const c1 = await childrenOf(o1.id);
  const c2 = await childrenOf(o2.id);
  const [d1r, d1d, d2r, d2d] = await Promise.all([
    dueOf(c1.rad.id),
    dueOf(c1.diag.id),
    dueOf(c2.rad.id),
    dueOf(c2.diag.id),
  ]);
  console.log(
    `  dues → O1[rad=${d1r.toFixed(0)} diag=${d1d.toFixed(0)}] O2[rad=${d2r.toFixed(0)} diag=${d2d.toFixed(0)}]`,
  );

  const inv = await invoices.create(TENANT, BRANCH, null, {
    partyType: InvoicePartyType.REFERRED_BY,
    sourceOrderIds: [c1.rad.id, c1.diag.id, c2.rad.id, c2.diag.id],
    invoiceDueDate: new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10),
  });
  console.log(`  invoice ${(inv as any).invoiceNo} gross=${(inv as any).grossAmount}`);

  const receive = (amount: number, ref: string) =>
    invoices.receivePayment(inv.id, TENANT, BRANCH, null, {
      paymentFor: InvoicePaymentFor.INVOICE,
      amount,
      paymentMode: PaymentMode.CASH,
      reference: ref,
    } as never);

  // Receipt 1: exactly order 1's Radiology due → clears ONLY O1 Radiology.
  await receive(Math.round(d1r), 'RCPT-1');
  check('receipt of O1-rad due clears O1 Radiology child', near(await paidOf(c1.rad.id), d1r), `paid=${(await paidOf(c1.rad.id)).toFixed(0)} vs ${d1r.toFixed(0)}`);
  check('O1 Diagnostics still unpaid (Radiology cleared first)', near(await paidOf(c1.diag.id), 0), `paid=${(await paidOf(c1.diag.id)).toFixed(0)}`);
  check('O2 Radiology still unpaid (order 1 not fully cleared yet)', near(await paidOf(c2.rad.id), 0), `paid=${(await paidOf(c2.rad.id)).toFixed(0)}`);

  // Receipt 2: O1 Diagnostics due + O2 Radiology due → clears O1 fully + O2 Radiology.
  await receive(Math.round(d1d + d2r), 'RCPT-2');
  check('O1 Diagnostics now cleared', near(await paidOf(c1.diag.id), d1d), `paid=${(await paidOf(c1.diag.id)).toFixed(0)} vs ${d1d.toFixed(0)}`);
  check('O2 Radiology now cleared (next order, Radiology first)', near(await paidOf(c2.rad.id), d2r), `paid=${(await paidOf(c2.rad.id)).toFixed(0)} vs ${d2r.toFixed(0)}`);
  check('O2 Diagnostics STILL outstanding', near(await paidOf(c2.diag.id), 0), `paid=${(await paidOf(c2.diag.id)).toFixed(0)}`);

  console.log('\n══ PART 3 — Finance → Payments: invoice receipt split by section ══');
  const invNo = (inv as any).invoiceNo as string;
  const paySummary = (section: string | undefined) =>
    T(() => payments.getSummary(TENANT, { branchId: BRANCH, search: invNo, section } as never));
  const all = (await paySummary(undefined)) as any;
  const radS = (await paySummary('RADIOLOGY')) as any;
  const diagS = (await paySummary('DIAGNOSTICS')) as any;
  const receivedRad = Math.round(d1r) + Math.round(d2r); // both orders' radiology
  const receivedDiag = Math.round(d1d); // only order 1's diagnostics so far
  check('Payments: Radiology cash + Diagnostics cash == All cash (reconciles)', near(Number(radS.cash) + Number(diagS.cash), Number(all.cash)), `${radS.cash} + ${diagS.cash} vs ${all.cash}`);
  check('Payments: Radiology cash == radiology allocated so far', near(Number(radS.cash), receivedRad), `${radS.cash} vs ${receivedRad}`);
  check('Payments: Diagnostics cash == diagnostics allocated so far', near(Number(diagS.cash), receivedDiag), `${diagS.cash} vs ${receivedDiag}`);

  const invRows = (await T(() =>
    payments.findAll(TENANT, { branchId: BRANCH, search: invNo, type: 'INVOICE', section: 'RADIOLOGY', page: 1, limit: 50 } as never),
  )) as any;
  const invRowSum = invRows.data.reduce((s: number, r: any) => s + Number(r.amount), 0);
  check('Payments: invoice rows under RADIOLOGY sum to the radiology share', near(invRowSum, receivedRad), `rows=${invRows.data.length} sum=${invRowSum} vs ${receivedRad}`);

  // ══ PART 2: Settlement settle Radiology-first + per-section breakdown ══════════
  console.log('\n══ PART 2 — Settlement Settle: Radiology-first breakdown ══');
  const s1 = await mkCombined(true);
  const s2 = await mkCombined(true);
  const sc1 = await childrenOf(s1.id);
  const sc2 = await childrenOf(s2.id);
  const collectPayments = (childIds: string[]) =>
    T(() =>
      prisma.paymentDetails.findMany({
        where: {
          orderId: { in: childIds },
          tenantId: TENANT,
          deletedAt: null,
          revertedAt: null,
          entryType: PaymentEntryType.PAYMENT,
          paidAmount: { gt: 0 },
          invoicePaymentId: null,
        },
        select: { id: true, orderId: true },
      }),
    );
  const payRows = await collectPayments([sc1.rad.id, sc1.diag.id, sc2.rad.id, sc2.diag.id]);
  check('each combined-order child has its own collection payment', payRows.length === 4, `found ${payRows.length}`);

  const settlement = await settlements.create(TENANT, BRANCH, null, {
    partyType: SettlementPartyType.REFERRED_BY,
    sourcePaymentIds: payRows.map((p) => p.id),
  });
  await settlements.approve(settlement.id, TENANT, null, {} as never);
  const approved = settlement.approvedAmount;
  console.log(`  settlement ${(settlement as any).settlementNo} approved=${approved}`);

  // Settle exactly order 1's Radiology collected → clears S1 Radiology only.
  await settlements.settle(settlement.id, TENANT, BRANCH, null, {
    amount: radPrice,
    payoutMode: PaymentMode.CASH,
    reference: 'PAYOUT-1',
  } as never);
  let view = await settlements.getOne(settlement.id, TENANT);
  const bySection = (v: any, sec: string) => v.allocation.sections.find((s: any) => s.section === sec);
  const srcOrder = (v: any, i: number) => v.allocation.sources[i];

  check('allocation orders sources Radiology-first within each order', srcOrder(view, 0).section === 'RADIOLOGY' && srcOrder(view, 1).section === 'DIAGNOSTICS' && srcOrder(view, 2).section === 'RADIOLOGY', view.allocation.sources.map((s: any) => s.section).join(','));
  check('first source (O1 Radiology) fully settled', near(srcOrder(view, 0).settled, radPrice) && srcOrder(view, 0).outstanding === 0, `settled=${srcOrder(view, 0).settled}`);
  check('second source (O1 Diagnostics) still outstanding', srcOrder(view, 1).settled === 0, `settled=${srcOrder(view, 1).settled}`);
  check('section total: Radiology settled == radPrice, Diagnostics settled == 0', near(bySection(view, 'RADIOLOGY').settled, radPrice) && bySection(view, 'DIAGNOSTICS').settled === 0, `rad=${bySection(view, 'RADIOLOGY').settled} diag=${bySection(view, 'DIAGNOSTICS').settled}`);

  // Settle order 1's Diagnostics + order 2's Radiology → S1 full, S2 Radiology.
  await settlements.settle(settlement.id, TENANT, BRANCH, null, {
    amount: labPrice + radPrice,
    payoutMode: PaymentMode.CASH,
    reference: 'PAYOUT-2',
  } as never);
  view = await settlements.getOne(settlement.id, TENANT);
  check('after 2nd payout: O1 Diagnostics cleared', srcOrder(view, 1).outstanding === 0, `outstanding=${srcOrder(view, 1).outstanding}`);
  check('after 2nd payout: O2 Radiology cleared', srcOrder(view, 2).outstanding === 0, `outstanding=${srcOrder(view, 2).outstanding}`);
  check('after 2nd payout: O2 Diagnostics STILL outstanding', srcOrder(view, 3).outstanding > 0, `outstanding=${srcOrder(view, 3).outstanding}`);
  const secSettled = view.allocation.sections.reduce((s: number, x: any) => s + x.settled, 0);
  check('per-section settled reconciles to the settlement settledAmount', near(secSettled, view.settledAmount), `${secSettled} vs ${view.settledAmount}`);
  const secTarget = view.allocation.sections.reduce((s: number, x: any) => s + x.target, 0);
  check('per-section targets reconcile to the approved amount', near(secTarget, approved), `${secTarget} vs ${approved}`);

    console.log(`\n${failed === 0 ? '✅ ALL PASSED' : '❌ FAILURES'} — ${passed} passed, ${failed} failed`);
  } finally {
    // Restore the branch's partial-billing setting exactly as it was.
    if (createdReg) {
      await T(() => prisma.registrationSetting.delete({ where: { id: reg!.id } }));
    } else {
      await T(() =>
        prisma.registrationSetting.update({
          where: { id: reg!.id },
          data: {
            ChargesAndDeductions_AllowPartialBilling: originalPartial,
            ChargesAndDeductions_AllowOrderWithoutClearingPreviousDues: originalDues,
          },
        }),
      );
    }
    await app.close();
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('VERIFY FAILED:', e);
  process.exit(1);
});
