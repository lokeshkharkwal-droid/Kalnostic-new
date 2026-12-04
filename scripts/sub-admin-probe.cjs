/* eslint-disable */
// Probe the business-admin subscription endpoints for a tenant (as business_admin).
// Usage: node scripts/sub-admin-probe.cjs [tenantId] [billId]
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BASE = 'http://localhost:3000/api/v1';
const TENANT_ID = process.argv[2] || '92f6e838-3779-4a74-a823-c1a8e50e2248';
const BILL_ID = process.argv[3] || null;

function readEnv(k) {
  const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const l = env.split(/\r?\n/).find((x) => x.startsWith(k + '='));
  if (!l) throw new Error(k + ' not in .env');
  return l.slice(k.length + 1).trim();
}
const b64url = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
function signJwt(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64url(JSON.stringify({ ...payload, iat: now, exp: now + 3600 }));
  return h + '.' + p + '.' + b64url(crypto.createHmac('sha256', secret).update(h + '.' + p).digest());
}
async function get(route, token) {
  const r = await fetch(BASE + route, { headers: { authorization: 'Bearer ' + token } });
  let body;
  try { body = await r.json(); } catch { body = await r.text().catch(() => null); }
  return { status: r.status, body };
}

(async () => {
  const secret = readEnv('JWT_SECRET');
  const token = signJwt({
    person_id: '00000000-0000-0000-0000-000000000001', tenant_id: TENANT_ID,
    active_branch_id: null, active_branch_type: null, active_profile_key: 'business_admin',
    is_patient_context: false,
    profiles: [{ branch_id: null, branch_name: null, branch_type: null, profile_key: 'business_admin', profile_label: 'Business Admin', is_default: true }],
    is_patient: false, platform_mrn: null, referral_panel_id: null,
  }, secret);

  console.log(`\n== business-admin subscription probe  tenant=${TENANT_ID} ==\n`);

  const sub = await get('/subscription', token);
  console.log('GET /subscription ->', sub.status);
  console.log('   ', JSON.stringify(sub.body).slice(0, 600));

  const bills = await get('/subscription/bills', token);
  console.log('\nGET /subscription/bills ->', bills.status);
  const list = bills.body && bills.body.data;
  if (Array.isArray(list)) {
    console.log(`    ${list.length} bills:`);
    for (const b of list) console.log('    -', JSON.stringify({ id: b.id, ref: b.reference_number, period: b.bill_period, status: b.bill_status, pay: b.payment_status, net: b.net_payable, bal: b.balance_amount, payable: b.is_payable }));
  } else {
    console.log('    ', JSON.stringify(bills.body).slice(0, 600));
  }

  const billId = BILL_ID || (Array.isArray(list) && list[0] && list[0].id);
  if (billId) {
    const one = await get(`/subscription/bills/${billId}`, token);
    console.log(`\nGET /subscription/bills/${billId} ->`, one.status);
    console.log('   ', JSON.stringify(one.body && one.body.data ? one.body.data : one.body).slice(0, 700));

    const payurl = await get(`/subscription/bills/${billId}/payment-url?redirect=${encodeURIComponent('http://localhost:8080/business-admin/subscription')}`, token);
    console.log(`\nGET /subscription/bills/${billId}/payment-url ->`, payurl.status);
    console.log('   ', JSON.stringify(payurl.body).slice(0, 600));
  }
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
