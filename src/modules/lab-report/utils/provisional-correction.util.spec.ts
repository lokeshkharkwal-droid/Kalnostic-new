import { ResultValueSource } from '@prisma/client';
import {
  AuditedReading,
  PrintReading,
  collectEditsAfterValidation,
  collectPrintChoiceChanges,
  describeTextCorrection,
  provisionalCorrectionWording,
  readingsNeedingNewSnapshot,
} from './result-edit-after-validation.util';

/** CR-04 v4.0 "Update Results": the pure rules behind the correction's audit lines and its snapshot refresh. */
const print = (over: Partial<PrintReading> = {}): PrintReading => ({
  id: 'rv1',
  resultParamId: 'p1',
  observed1: '9.0',
  observed2: null,
  unit: 'g/dL',
  flagOption: 'DEFAULT',
  highlightLogic: null,
  referenceRangeId: 'range1',
  ...over,
});
const audited = (over: Partial<AuditedReading> = {}): AuditedReading => ({
  resultParamId: 'p1',
  observed1: '9.0',
  observed2: null,
  unit: 'g/dL',
  methodology: null,
  referenceDisplay: '12 - 16',
  source: ResultValueSource.MANUAL,
  ...over,
});

describe('readingsNeedingNewSnapshot', () => {
  it('is empty when nothing that decides the print changed (spaces and null vs empty are not changes)', () => {
    expect(
      readingsNeedingNewSnapshot(
        [print({ observed2: null })],
        [print({ observed1: ' 9.0 ', observed2: '' })],
      ),
    ).toEqual([]);
  });

  it.each([
    ['the value', { observed1: '12.0' }],
    ['the second value', { observed2: '3' }],
    ['the unit', { unit: 'g/L' }],
    ['the Highlight choice', { flagOption: 'HIGHLIGHT' }],
    ['the Highlight style', { highlightLogic: 'BOLD' }],
    ['the range', { referenceRangeId: 'range2' }],
  ])('picks the reading when %s changed', (_label, over) => {
    expect(readingsNeedingNewSnapshot([print()], [print(over)])).toEqual([
      'rv1',
    ]);
  });

  it('picks a reading that did not exist before, and leaves the untouched one alone', () => {
    const untouched = print({ id: 'rv2', resultParamId: 'p2' });
    const created = print({ id: 'rv3', resultParamId: 'p3' });
    expect(
      readingsNeedingNewSnapshot([untouched], [untouched, created]),
    ).toEqual(['rv3']);
  });

  it('picks a reading whose row was replaced (a different id for the same parameter)', () => {
    expect(
      readingsNeedingNewSnapshot([print()], [print({ id: 'rv9' })]),
    ).toEqual(['rv9']);
  });
});

describe('collectPrintChoiceChanges', () => {
  const name = () => 'Hemoglobin';

  it('writes one line per changed choice, old to new, naming the version', () => {
    expect(
      collectPrintChoiceChanges(
        [print()],
        [print({ flagOption: 'HIGHLIGHT', highlightLogic: 'BOLD_RED' })],
        name,
        2,
      ),
    ).toEqual([
      'Print choice corrected on v2 (Update Results) — Hemoglobin: Default → Highlight (BOLD_RED)',
    ]);
    expect(
      collectPrintChoiceChanges(
        [print({ flagOption: 'HIGHLIGHT' })],
        [print({ flagOption: 'NOT_HIGHLIGHT' })],
        name,
        1,
      ),
    ).toEqual([
      'Print choice corrected on v1 (Update Results) — Hemoglobin: Highlight → Not Highlight',
    ]);
  });

  it('writes nothing when the choice is the same, or the reading is new (its value line covers it)', () => {
    expect(collectPrintChoiceChanges([print()], [print()], name, 1)).toEqual(
      [],
    );
    expect(
      collectPrintChoiceChanges(
        [],
        [print({ flagOption: 'HIGHLIGHT' })],
        name,
        1,
      ),
    ).toEqual([]);
  });
});

describe('describeTextCorrection', () => {
  it('writes the old and the new text, naming the version', () => {
    expect(
      describeTextCorrection('Note', 'Hb', 1, 'Old note', 'New note'),
    ).toBe('Note corrected on v1 (Update Results) — Hb: Old note → New note');
  });

  it('shows (none) for an empty text, strips tags and shortens a long text', () => {
    expect(describeTextCorrection('Overall Result', 'Hb', 3, null, '')).toBe(
      'Overall Result corrected on v3 (Update Results) — Hb: (none) → (none)',
    );
    expect(
      describeTextCorrection(
        'Overall Result',
        'Hb',
        1,
        '<p>No <b>growth</b></p>',
        'x',
      ),
    ).toContain('No growth → x');
    const long = describeTextCorrection('Note', 'Hb', 1, 'a'.repeat(500), 'b');
    expect(long).toContain(`${'a'.repeat(200)}…`);
    expect(long).not.toContain('a'.repeat(201));
  });
});

describe('collectEditsAfterValidation with the correction wording', () => {
  it('says "corrected on v1 (Update Results)" for a changed value and "added" for a first value', () => {
    const wording = provisionalCorrectionWording(1);
    expect(
      collectEditsAfterValidation(
        [audited()],
        [audited({ observed1: '12.0' })],
        () => 'Hemoglobin',
        new Set(),
        wording,
      ),
    ).toEqual([
      'Result corrected on v1 (Update Results) — Hemoglobin: 9.0 g/dL → 12.0 g/dL',
    ]);
    expect(
      collectEditsAfterValidation(
        [],
        [audited({ observed1: '5' })],
        () => 'Hemoglobin',
        new Set(),
        wording,
      ),
    ).toEqual(['Result added on v1 (Update Results) — Hemoglobin: 5 g/dL']);
  });

  it('keeps the old wording when none is given (an edit after validation)', () => {
    expect(
      collectEditsAfterValidation(
        [audited()],
        [audited({ observed1: '12.0' })],
        () => 'Hemoglobin',
      ),
    ).toEqual([
      'Result edited after validation — Hemoglobin: 9.0 g/dL → 12.0 g/dL',
    ]);
  });
});
