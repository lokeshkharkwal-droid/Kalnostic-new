import {
  definitionFingerprint,
  type DefinitionFingerprintParam,
} from './definition-fingerprint.util';

/**
 * W8 — the stale-screen fingerprint covers exactly the parameter fields that change what a typed value means or how it is
 * stored, and nothing else (a push patches every matched parameter every time, so anything broader would misfire).
 */
const p = (
  id: string,
  over: Partial<DefinitionFingerprintParam> = {},
): DefinitionFingerprintParam => ({
  id,
  parameterCode: id.toUpperCase(),
  parameterType: 'MEASURED',
  resultType: 'QUANTITATIVE',
  calculationFormula: null,
  decimalPlaces: 2,
  ...over,
});

describe('definitionFingerprint', () => {
  const base = [p('a'), p('b'), p('c')];

  it('is stable for the same definition and does not depend on the order of the list', () => {
    expect(definitionFingerprint(base)).toBe(
      definitionFingerprint([base[2]!, base[0]!, base[1]!]),
    );
  });

  it('is a 32-character hex string', () => {
    expect(definitionFingerprint(base)).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each<[string, Partial<DefinitionFingerprintParam>]>([
    ['parameterCode', { parameterCode: 'RENAMED' }],
    ['parameterType (measured to calculated)', { parameterType: 'CALCULATED' }],
    ['resultType (quantitative to qualitative)', { resultType: 'QUALITATIVE' }],
    ['calculationFormula', { calculationFormula: 'A * 2' }],
    ['decimalPlaces', { decimalPlaces: 0 }],
  ])('changes when %s changes', (_label, over) => {
    const changed = [base[0]!, p('b', over), base[2]!];
    expect(definitionFingerprint(changed)).not.toBe(
      definitionFingerprint(base),
    );
  });

  it('changes when a parameter is added, retired or replaced by another id', () => {
    expect(definitionFingerprint([...base, p('d')])).not.toBe(
      definitionFingerprint(base),
    );
    expect(definitionFingerprint([base[0]!, base[1]!])).not.toBe(
      definitionFingerprint(base),
    );
    expect(definitionFingerprint([base[0]!, base[1]!, p('c2')])).not.toBe(
      definitionFingerprint(base),
    );
  });

  it('ignores a blank formula versus none, and surrounding spaces in a formula', () => {
    const none = [p('a', { calculationFormula: null })];
    expect(definitionFingerprint(none)).toBe(
      definitionFingerprint([p('a', { calculationFormula: '' })]),
    );
    expect(definitionFingerprint(none)).toBe(
      definitionFingerprint([p('a', { calculationFormula: '   ' })]),
    );
    expect(
      definitionFingerprint([p('a', { calculationFormula: ' B * 2 ' })]),
    ).toBe(definitionFingerprint([p('a', { calculationFormula: 'B * 2' })]));
  });

  it('ignores fields outside the definition (the input object may carry extra columns)', () => {
    const extra = base.map((x) => ({
      ...x,
      parameterName: 'Renamed',
      reportingUnit: 'mmol/L',
      method: 'new method',
      sortOrder: 99,
      notes: 'a note',
      defaultValue: '5',
    }));
    expect(definitionFingerprint(extra)).toBe(definitionFingerprint(base));
  });

  it('an empty list has its own stable value', () => {
    expect(definitionFingerprint([])).toBe(definitionFingerprint([]));
    expect(definitionFingerprint([])).not.toBe(definitionFingerprint(base));
  });
});
