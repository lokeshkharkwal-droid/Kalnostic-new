// Cross-app expiry E2E: drive suspension through the REAL changeBusinessStatus
// API (as the subscription auto-suspend cron does), then confirm the kalnostics
// guard blocks the tenant, reactivate, and confirm access is restored.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const BASE = 'http://localhost:3000';
const BIZ = 805;
const TENANT_ID = '92f6e838-3779-4a74-a823-c1a8e50e2248';
const KEY = 'kalnostic_com';
const SECRET = 'ZXpfbXNnQDEyMyE=';

const b64url = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
function readEnv(k) {
  const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const l = env.split(/\r?\n/).find((x) => x.startsWith(k + '='));
  return l.slice(k.length + 1).trim();
}
function signJwt(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64url(JSON.stringify({ ...payload, iat: now, exp: now + 3600 }));
  return h + '.' + p + '.' + b64url(crypto.createHmac('sha256', secret).update(h + '.' + p).digest());
}
async function changeStatus(action) {
  const r = await fetch(`${BASE}/subscription/api/changeBusinessStatus?business_id=${BIZ}&action=${action}&grace_period=15`, {
    headers: { key: KEY, secret: SECRET },
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function callBranches(token) {
  const r = await fetch(`${BASE}/api/v1/branches`, { headers: { authorization: 'Bearer ' + token } });
  const b = await r.json().catch(() => null);
  return { status: r.status, code: b && b.error ? b.error.code : b && b.success ? 'OK' : '' };
}

(async () => {
  const prisma = new PrismaClient();
  const secret = readEnv('JWT_SECRET');
  const orig = (await prisma.tenant.findUnique({ where: { id: TENANT_ID }, select: { subscriptionStatus: true } })).subscriptionStatus;
  const token = signJwt({
    person_id: '00000000-0000-0000-0000-000000000001', tenant_id: TENANT_ID,
    active_branch_id: null, active_branch_type: null, active_profile_key: 'business_admin',
    is_patient_context: false, profiles: [{ branch_id: null, branch_name: null, branch_type: null, profile_key: 'business_admin', profile_label: 'Business Admin', is_default: true }],
    is_patient: false, platform_mrn: null, referral_panel_id: null,
  }, secret);
  const readStatus = async () => (await prisma.tenant.findUnique({ where: { id: TENANT_ID }, select: { subscriptionStatus: true } })).subscriptionStatus;

  try {
    console.log(`Tenant ${TENANT_ID} (biz ${BIZ}) original status: ${orig}\n`);

    console.log('1) Access while active:');
    console.log('   GET /branches ->', JSON.stringify(await callBranches(token)));

    console.log('\n2) Suspend via subscription changeBusinessStatus API:');
    const s = await changeStatus('suspend');
    console.log('   api ->', s.status, JSON.stringify(s.body));
    console.log('   tenant status now:', await readStatus());
    console.log('   GET /branches ->', JSON.stringify(await callBranches(token)), '(expect 403 BUSINESS_SUBSCRIPTION_INACTIVE)');

    console.log('\n3) Reactivate via changeBusinessStatus API:');
    const a = await changeStatus('active');
    console.log('   api ->', a.status, JSON.stringify(a.body));
    console.log('   tenant status now:', await readStatus());
    console.log('   GET /branches ->', JSON.stringify(await callBranches(token)), '(expect 200 OK)');
  } finally {
    await prisma.tenant.update({ where: { id: TENANT_ID }, data: { subscriptionStatus: orig } });
    console.log(`\nRestored tenant status to: ${orig}`);
    await prisma.$disconnect();
  }
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
