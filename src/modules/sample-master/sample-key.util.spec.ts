import { sampleKey, tidySampleName } from './sample-key.util';

describe('sampleKey - which spellings are the same entry', () => {
  it.each([
    ['Serum-Gel', 'serum gel'],
    ['Serum (Plain)', 'Serum-Plain'],
    ['  WB  EDTA ', 'WB-EDTA'],
    ['Pleural\u00a0Fluid', 'pleural fluid'],
    ['Blood (EDTA)', 'blood/edta'],
  ])('%p = %p', (a, b) => expect(sampleKey(a)).toBe(sampleKey(b)));

  it.each([
    ['Serum', 'Serum-Gel'],
    ['Whole Blood (EDTA)', 'Blood (EDTA)'],
    ['WB-EDTA', 'WBEDTA'],
    ['Sérum', 'Serum'],
  ])('%p and %p stay two entries (never merged by guessing)', (a, b) =>
    expect(sampleKey(a)).not.toBe(sampleKey(b)),
  );

  it('is empty for a blank value or one without a letter or digit', () => {
    for (const v of [null, undefined, '', '  ', '-', '( )'])
      expect(sampleKey(v)).toBe('');
  });
});

it('tidySampleName keeps the typed text, with single spaces', () => {
  expect(tidySampleName('  Serum \u00a0 (Plain) ')).toBe('Serum (Plain)');
});
