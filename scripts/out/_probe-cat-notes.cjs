const mysql = require('mysql2/promise');
const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
(async () => {
  const c = await mysql.createConnection({
    host: 'localhost', port: 3306, user: 'root', password: 'Lokesh@123',
    database: 'ezhealthtrackv2_business3',
  });
  const [rows] = await c.query(
    "SELECT id, sample_meta FROM lab_test WHERE tenant_id IN (0,423,721) AND status=1 AND sample_meta IS NOT NULL AND LENGTH(sample_meta) > 50",
  );
  let catRefs = 0, catWithNumericAge = 0, notesRefs = 0, totalRefs = 0;
  const catExamples = [], noteExamples = [];
  for (const row of rows) {
    let meta; try { meta = JSON.parse(row.sample_meta); } catch { continue; }
    if (!Array.isArray(meta)) continue;
    for (const s of meta) for (const r of (s.results || [])) for (const ref of (r.references || [])) {
      totalRefs++;
      const go = (ref.gender_option || '').toLowerCase();
      const isCat = ['adult', 'child', 'infant', 'newborn'].includes(go);
      if (isCat) {
        catRefs++;
        const hasNumAge = isNum(ref.age_range_min) || isNum(ref.age_range_max);
        if (hasNumAge) {
          catWithNumericAge++;
          if (catExamples.length < 4) catExamples.push({ id: row.id, go, ageMin: ref.age_range_min, ageMax: ref.age_range_max, minType: ref.age_range_min_type, ageOpt: ref.age_range_option });
        }
      }
      if ((ref.notes || '').trim() !== '') {
        notesRefs++;
        if (noteExamples.length < 5) noteExamples.push({ id: row.id, notes: String(ref.notes).slice(0, 120) });
      }
    }
  }
  console.log(JSON.stringify({ totalRefs, catRefs, catWithNumericAge, notesRefs }, null, 2));
  console.log('CAT+NUMERIC-AGE examples:'); catExamples.forEach((e) => console.log('  ' + JSON.stringify(e)));
  console.log('REF-NOTES examples:'); noteExamples.forEach((e) => console.log('  ' + JSON.stringify(e)));
  await c.end();
})().catch((e) => { console.error(e); process.exit(1); });
