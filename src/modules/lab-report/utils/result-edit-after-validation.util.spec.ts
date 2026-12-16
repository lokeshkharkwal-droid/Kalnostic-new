import { ResultValueSource } from '@prisma/client';
import {
  AuditedReading,
  collectEditsAfterValidation,
} from './result-edit-after-validation.util';

const reading = (over: Partial<AuditedReading> = {}): AuditedReading => ({
  resultParamId: 'p1',
  observed1: '9.0',
  observed2: null,
  unit: 'g/dL',
  methodology: null,
  referenceDisplay: '12 - 16',
  source: ResultValueSource.MANUAL,
  ...over,
});
const nameOf = (id: string) => (id === 'p1' ? 'Hemoglobin' : `Param ${id}`);
const run = (
  before: AuditedReading[],
  after: AuditedReading[],
  skip: string[] = [],
) => collectEditsAfterValidation(before, after, nameOf, new Set(skip));

describe('collectEditsAfterValidation', () => {
  it('the Hemoglobin 9.0 -> 12.0 example: one line with old and new value', () => {
    expect(run([reading()], [reading({ observed1: '12.0' })])).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL → 12.0 g/dL',
    ]);
  });

  it('nothing changed = no line', () => {
    expect(run([reading()], [reading()])).toEqual([]);
  });

  it('spaces around a value are not an edit', () => {
    expect(run([reading()], [reading({ observed1: ' 9.0 ' })])).toEqual([]);
  });

  it('null and empty text are the same', () => {
    expect(
      run([reading({ observed2: null })], [reading({ observed2: '' })]),
    ).toEqual([]);
  });

  it('a unit change is a change', () => {
    expect(run([reading()], [reading({ unit: 'g/L' })])).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL → 9.0 g/L',
    ]);
  });

  it('Observed 2 is shown when it exists', () => {
    expect(
      run(
        [reading({ observed2: '9.2' })],
        [reading({ observed1: '12.0', observed2: '12.1' })],
      ),
    ).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 / 9.2 g/dL → 12.0 / 12.1 g/dL',
    ]);
  });

  it('a changed reference text is written with old and new', () => {
    expect(
      run(
        [reading()],
        [reading({ observed1: '12.0', referenceDisplay: '13 - 17' })],
      ),
    ).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL → 12.0 g/dL; reference 12 - 16 → 13 - 17',
    ]);
  });

  it('only the reference changed: the value is shown as kept', () => {
    expect(
      run([reading()], [reading({ referenceDisplay: '13 - 17' })]),
    ).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL kept; reference 12 - 16 → 13 - 17',
    ]);
  });

  it('a changed method is written', () => {
    expect(run([reading()], [reading({ methodology: 'Colorimetry' })])).toEqual(
      [
        'Result edited after validation — Hemoglobin: 9.0 g/dL kept; method (none) → Colorimetry',
      ],
    );
  });

  it('a re-derived calculated value is marked (recalculated)', () => {
    expect(
      run(
        [reading({ source: ResultValueSource.CALCULATED })],
        [reading({ observed1: '4.0', source: ResultValueSource.CALCULATED })],
      ),
    ).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL → 4.0 g/dL (recalculated)',
    ]);
  });

  it('a first value on a parameter that had none is "added"', () => {
    expect(run([], [reading({ resultParamId: 'p2', observed1: '5' })])).toEqual(
      ['Result added after validation — Param p2: 5 g/dL'],
    );
  });

  it('an empty row that was merely created writes nothing', () => {
    expect(
      run(
        [],
        [reading({ resultParamId: 'p2', observed1: null, observed2: null })],
      ),
    ).toEqual([]);
  });

  it('a value cleared on a validated report is written as (empty)', () => {
    expect(run([reading()], [reading({ observed1: '' })])).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL → (empty) g/dL',
    ]);
  });

  it('skips a parameter that already has its own entry (analyzer overwrite): never twice', () => {
    expect(run([reading()], [reading({ observed1: '12.0' })], ['p1'])).toEqual(
      [],
    );
  });

  it('one line per changed parameter only, in the order of the new readings', () => {
    const before = [
      reading(),
      reading({ resultParamId: 'p2', observed1: '1' }),
      reading({ resultParamId: 'p3', observed1: '2' }),
    ];
    const after = [
      reading({ observed1: '12.0' }),
      reading({ resultParamId: 'p2', observed1: '1' }),
      reading({ resultParamId: 'p3', observed1: '3' }),
    ];
    const lines = run(before, after);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Hemoglobin');
    expect(lines[1]).toContain('Param p3');
  });
});
