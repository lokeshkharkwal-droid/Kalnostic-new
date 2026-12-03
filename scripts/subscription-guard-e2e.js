// Ad-hoc E2E for SubscriptionActiveGuard: TRIALING -> 200, SUSPENDED -> 403,
// auth/subscription bypass, then restore. Mints a self-contained business JWT
// (HS256) with crypto; the 'jwt' strategy does no DB lookup so this is valid.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const BASE = 'http://localhost:3000/api/v1';
const TENANT_ID = process.argv[2] || '8b2a2cbc-7ef6-425b-98b7-2c90dd4d4d98';

function readEnv(key) {
  const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const line = env.split(/\r?\n/).find((l) => l.startsWith(key + '='));
  if (!line) throw new Error(key + ' not found in .env');
  return line.slice(key.length + 1).trim();
}
const b64url = (buf) =>
  Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

function signJwt(payload, secret, expSeconds = 3600) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + expSeconds };
  const data = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac('sha256', secret).update(data).digest());
  return data + '.' + sig;
}

async function call(method, route, token) {
  const r = await fetch(BASE + route, {
    method,
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  let body;
  try { body = await r.json(); } catch { body = null; }
  const code = body && body.error ? body.error.code : body && body.success ? 'OK' : '';
  return { status: r.status, code };
}

(async () => {
  const prisma = new PrismaClient();
  const secret = readEnv('JWT_SECRET');
  const t = await prisma.tenant.findUnique({
    where: { id: TENANT_ID },
    select: { id: true, name: true, subscriptionStatus: true },
  });
  if (!t) throw new Error('tenant not found: ' + TENANT_ID);
  const original = t.subscriptionStatus;
  console.log(`Tenant: ${t.name} (${t.id})  original status: ${original}`);

  const token = signJwt(
    {
      person_id: '00000000-0000-0000-0000-000000000001',
      tenant_id: t.id,
      active_branch_id: null,
      active_branch_type: null,
      active_profile_key: 'business_admin',
      is_patient_context: false,
      profiles: [
        {
          branch_id: null, branch_name: null, branch_type: null,
          profile_key: 'business_admin', profile_label: 'Business Admin', is_default: true,
        },
      ],
      is_patient: false,
      platform_mrn: null,
      referral_panel_id: null,
    },
    secret,
  );

  const results = [];
  const step = async (label, expectStatus, fn) => {
    const r = await fn();
    const ok = r.status === expectStatus;
    results.push(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  -> ${r.status} ${r.code}  (expected ${expectStatus})`);
  };

  const setStatus = (s) =>
    prisma.tenant.update({ where: { id: t.id }, data: { subscriptionStatus: s } });

  try {
    await setStatus('TRIALING');
    await step('TRIALING  GET /branches', 200, () => call('GET', '/branches', token));

    await setStatus('ACTIVE');
    await step('ACTIVE    GET /branches', 200, () => call('GET', '/branches', token));

    await setStatus('GRACE_PERIOD');
    await step('GRACE     GET /branches (still operational)', 200, () => call('GET', '/branches', token));

    await setStatus('SUSPENDED');
    await step('SUSPENDED GET /branches (blocked)', 403, () => call('GET', '/branches', token));
    await step('SUSPENDED GET /auth/me (AllowSuspended bypass)', 200, () => call('GET', '/auth/me', token));
    const sub = await call('GET', '/subscription', token);
    const subBypassed = sub.code !== 'BUSINESS_SUBSCRIPTION_INACTIVE';
    results.push(subBypassed);
    console.log(`${subBypassed ? 'PASS' : 'FAIL'}  SUSPENDED GET /subscription (AllowSuspended bypass) -> ${sub.status} ${sub.code} (must NOT be guard-blocked)`);

    await setStatus('CANCELLED');
    await step('CANCELLED GET /branches (blocked)', 403, () => call('GET', '/branches', token));

    await setStatus('TRIALING');
    await step('RESTORED  GET /branches', 200, () => call('GET', '/branches', token));
  } finally {
    await setStatus(original);
    console.log(`Restored tenant status to: ${original}`);
    await prisma.$disconnect();
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n==== ${passed}/${results.length} checks passed ====`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
