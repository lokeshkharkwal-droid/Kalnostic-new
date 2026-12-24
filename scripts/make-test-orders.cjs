/* eslint-disable */
// Create N sample ORDER rows for a tenant today (by cloning an existing order's
// shape so all required columns/enums are valid), each with a matching PaymentDetails
// row, so they surface in the subscription feature report. Clearly marked E2E orders.
// Usage: node scripts/make-test-orders.cjs [tenantId] [count]
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const T = process.argv[2] || '92f6e838-3779-4a74-a823-c1a8e50e2248';
const N = parseInt(process.argv[3] || '3', 10);

// Unique / identity / relation-owned fields to strip before cloning.
const STRIP = new Set([
  'id', 'orderCode', 'createdAt', 'updatedAt', 'idempotencyKey',
  'externalOrderId', 'barcodeUrl', 'barcode', 'checkedInAt',
]);

(async () => {
  const tpl = await p.order.findFirst({
    where: { tenantId: T, status: 'ORDER', deletedAt: null, branchId: { not: null } },
    orderBy: { createdAt: 'desc' },
  });
  if (!tpl) { console.log('No template order found'); return p.$disconnect(); }
  console.log('Template order', tpl.orderCode, 'branch', tpl.branchId, 'type', tpl.orderType, 'billing', tpl.billingType);

  const made = [];
  for (let i = 0; i < N; i++) {
    const data = {};
    for (const [k, v] of Object.entries(tpl)) {
      if (!STRIP.has(k) && v !== null) data[k] = v;
    }
    const code = 'E2E-' + Date.now().toString(36) + '-' + i;
    Object.assign(data, {
      tenantId: T,
      orderCode: code,
      status: 'ORDER',
      orderDate: new Date(),
      paymentStatus: 'PAID',
      grossAmount: 1000,
      discountAmount: 0,
      netAmount: 1000,
      paidAmount: 1000,
      balanceAmount: 0,
      refundedAmount: 0,
    });
    const o = await p.order.create({ data });
    // Matching ledger row so transaction metrics + bill reflect it.
    await p.paymentDetails.create({
      data: {
        tenantId: T, branchId: o.branchId, orderId: o.id,
        totalAmount: 1000, netAmount: 1000, payableAmount: 1000, paidAmount: 1000,
        paymentMode: 'CASH', entryType: 'PAYMENT', transactionType: 'ORDER',
        paymentDate: new Date(),
      },
    });
    made.push({ id: o.id, code: o.orderCode });
  }
  console.log('Created', made.length, 'orders:', JSON.stringify(made));
  await p.$disconnect();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
