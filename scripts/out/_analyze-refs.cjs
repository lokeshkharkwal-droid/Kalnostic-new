const mysql = require('mysql2/promise');

function tally(map, key) { const k = key === '' ? '(empty)' : String(key); map[k] = (map[k] || 0) + 1; }
function isNum(v) { return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)); }

(async () => {
  const c = await mysql.createConnection({
    host: 'localhost', port: 3306, user: 'root', password: 'Lokesh@123',
    database: 'ezhealthtrackv2_business3',
  });
  const [rows] = await c.query(
    "SELECT id, sample_meta FROM lab_test WHERE tenant_id IN (0,423,721) AND status=1 AND sample_meta IS NOT NULL AND LENGTH(sample_meta) > 50",
  );

  const stats = {
    tests: rows.length, testsWithRefs: 0, params: 0, paramsWithRefs: 0,
    refs: 0, criticalRefs: 0, refsWithAdapters: 0,
    plainNumericRefs: 0, operatorRefs: 0, noLimitRefs: 0,
    minOption: {}, maxOption: {}, ageMinType: {}, ageMaxType: {},
    ageRangeOption: {}, gender: {}, genderOption: {}, style: {}, normalRangeOption: {},
  };
  const examples = { adapters: null, pmOperator: null, categoricalAge: null, critical: null };

  for (const row of rows) {
    let meta; try { meta = JSON.parse(row.sample_meta); } catch { continue; }
    if (!Array.isArray(meta)) continue;
    let testHasRef = false;
    for (const sample of meta) {
      for (const result of (sample.results || [])) {
        stats.params++;
        const refs = result.references || [];
        const crits = result.critical_references || [];
        if (refs.length) { stats.paramsWithRefs++; testHasRef = true; }
        stats.criticalRefs += crits.length;
        if (crits.length && !examples.critical) examples.critical = { id: row.id, crit: crits[0] };
        for (const r of [...refs, ...crits]) {
          stats.refs++;
          tally(stats.minOption, r.range_value_min_option);
          tally(stats.maxOption, r.range_value_max_option);
          tally(stats.ageMinType, r.age_range_min_type);
          tally(stats.ageMaxType, r.age_range_max_type);
          tally(stats.ageRangeOption, r.age_range_option);
          tally(stats.gender, r.gender);
          tally(stats.genderOption, r.gender_option);
          tally(stats.style, r.reference_style_option);
          tally(stats.normalRangeOption, r.normal_range_option);
          const adapters = Array.isArray(r.adapters) ? r.adapters : [];
          if (adapters.length) { stats.refsWithAdapters++; if (!examples.adapters) examples.adapters = { id: row.id, ref: r }; }
          const mo = r.range_value_min_option || '', xo = r.range_value_max_option || '';
          const plain = (o) => o === '' || o === '-' || o === '=';
          if (!isNum(r.range_value_min) && !isNum(r.range_value_max)) stats.noLimitRefs++;
          else if (plain(mo) && plain(xo)) stats.plainNumericRefs++;
          else { stats.operatorRefs++; if (!examples.pmOperator) examples.pmOperator = { id: row.id, ref: r }; }
          const ao = (r.age_range_option || '').toLowerCase();
          if (['adult', 'child', 'infant', 'newborn'].includes(ao) && !examples.categoricalAge) examples.categoricalAge = { id: row.id, ref: r };
        }
      }
    }
    if (testHasRef) stats.testsWithRefs++;
  }

  const top = (m) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 12);
  console.log('=== COUNTS ===');
  console.log(JSON.stringify({
    tests: stats.tests, testsWithRefs: stats.testsWithRefs, params: stats.params, paramsWithRefs: stats.paramsWithRefs,
    totalRefs: stats.refs, criticalRefs: stats.criticalRefs, refsWithAdapters: stats.refsWithAdapters,
    plainNumericRefs: stats.plainNumericRefs, operatorRefs: stats.operatorRefs, noLimitRefs: stats.noLimitRefs,
  }, null, 2));
  console.log('=== range_value_min_option ==='); console.log(top(stats.minOption));
  console.log('=== range_value_max_option ==='); console.log(top(stats.maxOption));
  console.log('=== age_range_min_type ==='); console.log(top(stats.ageMinType));
  console.log('=== age_range_option ==='); console.log(top(stats.ageRangeOption));
  console.log('=== gender ==='); console.log(top(stats.gender));
  console.log('=== gender_option ==='); console.log(top(stats.genderOption));
  console.log('=== reference_style_option ==='); console.log(top(stats.style));
  console.log('=== normal_range_option ==='); console.log(top(stats.normalRangeOption));
  console.log('=== EXAMPLE: adapters ==='); console.log(JSON.stringify(examples.adapters, null, 2));
  console.log('=== EXAMPLE: operator range ==='); console.log(JSON.stringify(examples.pmOperator, null, 2));
  console.log('=== EXAMPLE: categorical age ==='); console.log(JSON.stringify(examples.categoricalAge, null, 2));
  console.log('=== EXAMPLE: critical ref ==='); console.log(JSON.stringify(examples.critical, null, 2));
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
