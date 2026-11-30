const path = require('path');
const root = process.cwd();
require(path.join(root, 'node_modules/dotenv')).config({ path: path.join(root, '.env'), quiet: true });
const { PrismaService } = require(path.join(root, 'dist/src/prisma/prisma.service.js'));

const T = process.argv[2];
const P = process.argv[3];
if (!T) { console.error('usage: node rls-check.js <tenantId> [personId]'); process.exit(1); }

(async () => {
  const p = new PrismaService();
  await p.$connect();

  const [who] = await p.$queryRaw`
    select current_user::text as db_user, r.rolsuper, r.rolbypassrls,
           (select relrowsecurity from pg_class where relname='patients') as patients_rls_on,
           (select relforcerowsecurity from pg_class where relname='patients') as patients_rls_forced,
           (select pg_get_userbyid(relowner) from pg_class where relname='patients') as patients_owner
    from pg_roles r where r.rolname = current_user`;
  console.log('RLS_ENABLED env      :', process.env.RLS_ENABLED);
  console.log('DB connection        :', JSON.stringify(who));

  const bypass = who.rolsuper || who.rolbypassrls || (who.patients_owner === who.db_user && !who.patients_rls_forced);
  console.log('RLS bypassed for you?:', bypass ? 'YES  (policies are NOT applied to your connection)' : 'NO   (policies apply)');

  console.log('\n--- patient count for tenant', T, '---');
  const viaRun = await p.runWithTenant(T, () => p.patient.count({ where: { tenantId: T } }));
  const viaWith = await p.withTenant(T, (tx) => tx.patient.count({ where: { tenantId: T } }));
  console.log('runWithTenant (what resolvePatientInTenant uses):', viaRun);
  console.log('withTenant    (interactive tx, sets the GUC)    :', viaWith);

  if (P) {
    const w = { tenantId: T, personId: P, deletedAt: null };
    const a = await p.runWithTenant(T, () => p.patient.findFirst({ where: w, select: { id: true } }));
    const b = await p.withTenant(T, (tx) => tx.patient.findFirst({ where: w, select: { id: true } }));
    console.log('\n--- patient for person', P, '---');
    console.log('runWithTenant:', JSON.stringify(a));
    console.log('withTenant   :', JSON.stringify(b));
  }

  console.log('\nVerdict:',
    viaRun === viaWith
      ? 'runWithTenant == withTenant here -> works (RLS bypassed or extension applies the GUC correctly).'
      : 'runWithTenant != withTenant -> the extension is NOT applying the tenant GUC while RLS is enforced. This is the bug.');
  await p.$disconnect();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
