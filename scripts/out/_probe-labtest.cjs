const mysql = require('mysql2/promise');
(async () => {
  const c = await mysql.createConnection({
    host: 'localhost', port: 3306, user: 'root', password: 'Lokesh@123',
    database: 'ezhealthtrackv2_business3', dateStrings: true,
  });
  // column list
  const [cols] = await c.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='ezhealthtrackv2_business3' AND table_name='lab_test' ORDER BY ordinal_position",
  );
  console.log('LAB_TEST COLUMNS: ' + cols.map((r) => r.column_name || r.COLUMN_NAME).join(', '));

  // distinct tenant_id values (so we can pick an unused one for the seed)
  const [tids] = await c.query('SELECT tenant_id, COUNT(*) n FROM lab_test GROUP BY tenant_id ORDER BY n DESC LIMIT 10');
  console.log('TENANT_IDS: ' + JSON.stringify(tids));

  // one real row with a rich sample_meta
  const [rows] = await c.query(
    "SELECT id, name, code, tenant_id, item_type, status, primary_category, LENGTH(sample_meta) AS meta_len, sample_meta FROM lab_test WHERE sample_meta IS NOT NULL AND LENGTH(sample_meta) > 400 AND status=1 ORDER BY LENGTH(sample_meta) ASC LIMIT 1",
  );
  if (rows.length) {
    const r = rows[0];
    console.log('SAMPLE ROW id=' + r.id + ' name=' + JSON.stringify(r.name) + ' code=' + JSON.stringify(r.code) + ' item_type=' + JSON.stringify(r.item_type) + ' meta_len=' + r.meta_len);
    console.log('SAMPLE_META:');
    console.log(String(r.sample_meta).slice(0, 2600));
  } else {
    console.log('No rich sample_meta rows found.');
  }
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
