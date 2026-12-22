const mysql = require('mysql2/promise');

(async () => {
  const c = await mysql.createConnection({
    host: 'localhost', port: 3306, user: 'root', password: 'Lokesh@123',
    database: 'ezhealthtrackv2_business3',
  });
  const [rows] = await c.query(
    "SELECT id, sample_meta FROM lab_test WHERE tenant_id IN (0,423,721) AND status=1 AND sample_meta IS NOT NULL AND LENGTH(sample_meta) > 50",
  );

  const valExamples = {}; // keyed by `${minOpt}|${maxOpt}`
  const ageExamples = {}; // keyed by age_range_option
  const pick = (r) => ({
    min: r.range_value_min, minOp: r.range_value_min_option,
    max: r.range_value_max, maxOp: r.range_value_max_option,
    disp: r.display_range, dispRef: r.display_reference_range,
  });
  const pickAge = (r) => ({
    ageMin: r.age_range_min, ageMax: r.age_range_max,
    minType: r.age_range_min_type, maxType: r.age_range_max_type,
    ageOpt: r.age_range_option, disp: r.display_range, dispRef: r.display_reference_range,
    vMin: r.range_value_min, vMax: r.range_value_max,
  });

  for (const row of rows) {
    let meta; try { meta = JSON.parse(row.sample_meta); } catch { continue; }
    if (!Array.isArray(meta)) continue;
    for (const sample of meta) {
      for (const result of (sample.results || [])) {
        for (const r of (result.references || [])) {
          const vk = `${r.range_value_min_option || ''}|${r.range_value_max_option || ''}`;
          // focus on the operator cases of interest
          if (['<', '>', '<=', '>='].includes((r.range_value_min_option || '')) ||
              ['<', '>', '<=', '>='].includes((r.range_value_max_option || ''))) {
            (valExamples[vk] = valExamples[vk] || []);
            if (valExamples[vk].length < 4) valExamples[vk].push({ id: row.id, ...pick(r) });
          }
          const ao = r.age_range_option || '';
          if (['>', '>=', '<', '<='].includes(ao)) {
            (ageExamples[ao] = ageExamples[ao] || []);
            if (ageExamples[ao].length < 4) ageExamples[ao].push({ id: row.id, ...pickAge(r) });
          }
        }
      }
    }
  }

  console.log('=== VALUE OPERATOR EXAMPLES (min_option|max_option) ===');
  for (const k of Object.keys(valExamples).sort()) {
    console.log('--- ' + k + ' ---');
    for (const e of valExamples[k]) console.log('  ' + JSON.stringify(e));
  }
  console.log('\n=== AGE OPERATOR EXAMPLES (age_range_option) ===');
  for (const k of Object.keys(ageExamples).sort()) {
    console.log('--- age_range_option="' + k + '" ---');
    for (const e of ageExamples[k]) console.log('  ' + JSON.stringify(e));
  }
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
