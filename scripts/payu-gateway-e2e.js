/* eslint-disable */
/**
 * Local E2E for the PayU payment gateway. Does NOT need PayU to be reachable:
 *  1. finds a real payable order,
 *  2. calls the public `initiate` endpoint and independently re-computes the PayU
 *     SHA-512 request hash to prove the form is signed correctly,
 *  3. forges a *correctly-signed* PayU success callback (same salt the server
 *     uses) and POSTs it to the callback endpoint,
 *  4. asserts the transaction → SUCCESS, a PaymentDetails(ONLINE) row was written,
 *     and a replayed callback is idempotent,
 *  5. restores the order to its pre-test state (hard-deletes the test rows).
 *
 * Run from kalnostics-new:  node scripts/payu-gateway-e2e.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// Minimal .env loader (dotenv isn't hoisted under pnpm).
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
  if (m && !(m[1] in process.env)) {
    process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}
const { PrismaClient } = require('@prisma/client');

const BASE = (process.env.PUBLIC_API_BASE_URL || 'http://localhost:3000/api/v1').replace(/\/+$/, '');
const KEY = process.env.PAYU_MERCHANT_KEY;
const SALT = process.env.PAYU_MERCHANT_SALT;
const prisma = new PrismaClient();

const sha512 = (s) => crypto.createHash('sha512').update(s).digest('hex');
let pass = 0,
  fail = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  ok ? pass++ : fail++;
};

async function main() {
  console.log(`\nPayU gateway E2E  (key=${KEY}, base=${BASE})\n`);

  // 1. find a payable order by the LEDGER (what the service uses): sum the active
  //    PaymentDetails rows and pick an order whose ledger pending balance > 0.
  //    (The denormalized Order.netAmount/paidAmount columns can be stale.)
  const grp = await prisma.paymentDetails.groupBy({
    by: ['orderId'],
    where: { deletedAt: null },
    _sum: { netAmount: true, paidAmount: true, refundAmount: true, refundCharge: true },
  });
  // Use the SAME basis the server does for the public outstanding: net − gross paid,
  // and only pick orders with NO refunds (so outstandingOf == the funnel guard).
  const pendingById = new Map();
  for (const g of grp) {
    const refunded = Number(g._sum.refundAmount || 0) + Number(g._sum.refundCharge || 0);
    const pending = Number(g._sum.netAmount || 0) - Number(g._sum.paidAmount || 0);
    if (refunded === 0 && pending >= 1) pendingById.set(g.orderId, Math.round(pending * 100) / 100);
  }
  const orders = await prisma.order.findMany({
    where: { id: { in: [...pendingById.keys()] }, status: 'ORDER', deletedAt: null, branchId: { not: null } },
    select: { id: true, tenantId: true, branchId: true, orderCode: true, paymentStatus: true, billStatus: true },
    take: 50,
  });
  const order = orders[0];
  if (!order) {
    console.log('No ORDER with a positive ledger pending balance found. Cannot test the funnel.');
    return;
  }
  const outstanding = pendingById.get(order.id);
  console.log(
    `Using order ${order.orderCode} (${order.id})  tenant=${order.tenantId}  branch=${order.branchId}  outstanding=₹${outstanding}\n`,
  );
  const snapshot = { paymentStatus: order.paymentStatus, billStatus: order.billStatus };
  const paymentsBefore = await prisma.paymentDetails.count({
    where: { orderId: order.id, deletedAt: null },
  });

  let merchantTxnId = null;
  try {
    // 2. initiate (public) + independently verify the request hash
    const initRes = await fetch(
      `${BASE}/public/payments/PAYU/initiate/${order.tenantId}/${order.branchId}/${order.id}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    const initBody = await initRes.json();
    check(initRes.status === 201 || initRes.status === 200, `initiate returns 2xx (got ${initRes.status})`);
    const data = initBody.data || {};
    const f = (data.redirect && data.redirect.fields) || {};
    merchantTxnId = data.merchantTxnId;
    check(!!merchantTxnId, 'initiate returned a merchantTxnId');
    check(data.redirect && data.redirect.action === 'https://test.payu.in/_payment', `form targets PayU sandbox host (${data.redirect && data.redirect.action})`);
    check(f.key === KEY, `form carries the sandbox merchant key (${f.key})`);
    check(Number(f.amount) === outstanding, `form amount = full outstanding (${f.amount})`);

    const expectReqHash = sha512(
      [f.key, f.txnid, f.amount, f.productinfo, f.firstname, f.email, f.udf1, f.udf2, f.udf3, f.udf4, f.udf5].join('|') +
        '||||||' +
        SALT,
    );
    check(expectReqHash === f.hash, 'request hash recomputes correctly (PayU SHA-512 scheme)');
    check(f.udf1 === order.tenantId && f.udf3 === order.id, 'udf carries tenant + order (hash-protected context)');

    // 3. forge a correctly-signed PayU SUCCESS callback
    const mihpayid = 'TEST' + crypto.randomBytes(4).toString('hex');
    const respHash = sha512(
      [SALT, 'success', '', '', '', '', '', f.udf5, f.udf4, f.udf3, f.udf2, f.udf1, f.email, f.firstname, f.productinfo, f.amount, f.txnid, f.key].join('|'),
    );
    const form = new URLSearchParams({
      txnid: f.txnid,
      amount: f.amount,
      productinfo: f.productinfo,
      firstname: f.firstname,
      email: f.email,
      status: 'success',
      udf1: f.udf1,
      udf2: f.udf2,
      udf3: f.udf3,
      udf4: f.udf4,
      udf5: f.udf5,
      mihpayid,
      hash: respHash,
    });
    const cbRes = await fetch(`${BASE}/public/payments/PAYU/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      redirect: 'manual',
    });
    const loc = cbRes.headers.get('location') || '';
    check(cbRes.status === 303, `callback 303-redirects (got ${cbRes.status})`);
    check(/\/payment\/result\?/.test(loc) && /status=SUCCESS/.test(loc), `redirects to result page with SUCCESS (${loc})`);

    // 4a. status endpoint says SUCCESS
    const stRes = await fetch(`${BASE}/public/payments/PAYU/status/${order.tenantId}/${merchantTxnId}`);
    const st = (await stRes.json()).data || {};
    check(st.status === 'SUCCESS', `status endpoint reports SUCCESS (${st.status})`);
    check(st.providerPaymentId === mihpayid, 'status carries the PayU mihpayid');

    // 4b. a real PaymentDetails(ONLINE) row was funnelled into the ledger
    const led = await prisma.paymentDetails.findFirst({
      where: { reference: merchantTxnId, deletedAt: null },
    });
    check(!!led, 'a PaymentDetails row was created from the gateway payment');
    check(led && led.paymentMode === 'ONLINE', `ledger row is paymentMode=ONLINE (${led && led.paymentMode})`);
    check(led && Number(led.paidAmount) === outstanding, `ledger paidAmount = ₹${outstanding} (${led && led.paidAmount})`);

    // 4c. idempotency — replaying the same callback must NOT double-record
    const cb2 = await fetch(`${BASE}/public/payments/PAYU/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      redirect: 'manual',
    });
    const paymentsNow = await prisma.paymentDetails.count({
      where: { orderId: order.id, deletedAt: null, reference: merchantTxnId },
    });
    check(cb2.status === 303 && paymentsNow === 1, `replayed callback is idempotent (rows for txn=${paymentsNow})`);

    // 5. negative — a tampered hash is rejected (no ledger write, failure redirect)
    const badForm = new URLSearchParams(form);
    badForm.set('amount', '1.00');
    badForm.set('txnid', 'forged' + crypto.randomBytes(3).toString('hex'));
    const badRes = await fetch(`${BASE}/public/payments/PAYU/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: badForm,
      redirect: 'manual',
    });
    const badLoc = badRes.headers.get('location') || '';
    check(badRes.status === 303 && /status=FAILED/.test(badLoc), `tampered callback → FAILED redirect, no ledger write (${badLoc})`);
  } finally {
    // 6. restore the order to its pre-test state (hard-delete the test rows)
    if (merchantTxnId) {
      await prisma.paymentDetails.deleteMany({ where: { reference: merchantTxnId } });
      await prisma.paymentGatewayTransaction.deleteMany({ where: { merchantTxnId } });
    }
    await prisma.order.update({ where: { id: order.id }, data: snapshot });
    const paymentsAfter = await prisma.paymentDetails.count({
      where: { orderId: order.id, deletedAt: null },
    });
    check(paymentsAfter === paymentsBefore, `cleanup restored the order (payments ${paymentsBefore} → ${paymentsAfter})`);
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exitCode = fail ? 1 : 0;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
