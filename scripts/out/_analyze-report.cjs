const r = require('./ezht-lab-meta-report.423.json');
const bucket = (detail) => {
  const d = detail.toLowerCase();
  if (d.includes('reference range skipped (overlaps')) return 'range-skip: overlap';
  if (d.includes('reference range skipped (invalid age')) return 'range-skip: invalid age band';
  if (d.includes('reference range skipped (lower')) return 'range-skip: lower>upper';
  if (d.startsWith('formula ')) return 'formula dropped';
  if (d.startsWith('classification ')) return 'primary_category dropped';
  if (d.includes('(report rich-text) has no target')) return 'sample rich-text dropped';
  if (d.includes('age category') && d.includes('ignored')) return 'age-category ignored (numeric wins)';
  if (d.includes('sample_meta json was malformed')) return 'malformed sample_meta';
  return 'other: ' + detail.slice(0, 50);
};

const byLevel = { generated: 0, inferred: 0, approximated: 0, dropped: 0 };
const dropped = {}, approx = {}, inferred = {};
let testsWithRangeSkip = 0, totalRangeSkips = 0, testsWithParams = 0, totalParams = 0;
const noParamTests = [];

for (const t of r.tests) {
  let rangeSkipThisTest = 0;
  const codes = new Set();
  for (const n of t.notes) {
    byLevel[n.level]++;
    const b = bucket(n.detail);
    if (n.level === 'dropped') { dropped[b] = (dropped[b] || 0) + 1; if (b.startsWith('range-skip')) { totalRangeSkips++; rangeSkipThisTest++; } }
    if (n.level === 'approximated') { approx[b] = (approx[b] || 0) + 1; }
    if (n.level === 'inferred' && n.path.endsWith('.resultType')) { const m = n.detail.match(/result type (\w+)/); if (m) inferred[m[1]] = (inferred[m[1]] || 0) + 1; }
    if (n.path.includes('parameterCode')) codes.add(n.path);
  }
  if (rangeSkipThisTest) testsWithRangeSkip++;
  if (codes.size) { testsWithParams++; totalParams += codes.size; } else noParamTests.push(t.testCode);
}

const sort = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]);
console.log('TOTALS:', JSON.stringify(r.totals));
console.log('NOTE LEVELS:', JSON.stringify(byLevel));
console.log('\nPARAMS: ' + totalParams + ' across ' + testsWithParams + ' tests; ' + noParamTests.length + ' tests with 0 params');
console.log('\nRESULT TYPE (per param):', JSON.stringify(inferred));
console.log('\nRANGE SKIPS (client #7): ' + totalRangeSkips + ' ranges skipped across ' + testsWithRangeSkip + ' tests');
console.log('\nDROPPED breakdown:'); sort(dropped).forEach(([k, v]) => console.log('  ' + v + '  ' + k));
console.log('\nAPPROXIMATED breakdown:'); sort(approx).forEach(([k, v]) => console.log('  ' + v + '  ' + k));
console.log('\nTests with 0 params (first 15 codes): ' + noParamTests.slice(0, 15).join(', '));
