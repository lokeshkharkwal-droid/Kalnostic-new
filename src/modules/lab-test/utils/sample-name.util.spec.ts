import {
  summariseSampleNameNotes,
  type SampleNameNote,
} from './sample-name.util';

describe('summariseSampleNameNotes', () => {
  const custom = (typed: string): SampleNameNote => ({
    typed,
    mappedTo: `${typed}!`,
  });
  const mapped = (typed: string, mappedTo: string): SampleNameNote => ({
    typed,
    mappedTo,
  });

  it('is empty when every name was spelled like the list', () => {
    expect(
      summariseSampleNameNotes(new Map([['Row 2', []]]), new Set()),
    ).toEqual([]);
  });

  it('counts each test once per name, however many of its samples used it', () => {
    const notes = new Map<string, SampleNameNote[]>([
      ['Row 2', [custom('X-Ray'), custom('X-Ray')]],
      ['Row 3', [custom('X-Ray')]],
    ]);
    expect(summariseSampleNameNotes(notes, new Set())).toEqual([
      { name: 'X-Ray', mappedTo: 'X-Ray!', tests: 2 },
    ]);
  });

  it('reports each tidied name with the spelling it was saved under', () => {
    const notes = new Map<string, SampleNameNote[]>([
      ['Row 2', [mapped('Pleural fluid', 'Pleural Fluid'), custom('Urine-R')]],
    ]);
    expect(summariseSampleNameNotes(notes, new Set())).toEqual([
      { name: 'Pleural fluid', mappedTo: 'Pleural Fluid', tests: 1 },
      { name: 'Urine-R', mappedTo: 'Urine-R!', tests: 1 },
    ]);
  });

  it('leaves out a skipped test: nothing it contained was saved', () => {
    const notes = new Map<string, SampleNameNote[]>([
      ['Row 2', [custom('X-Ray')]],
      ['Row 3', [custom('Urine-R')]],
    ]);
    expect(summariseSampleNameNotes(notes, new Set(['Row 2']))).toEqual([
      { name: 'Urine-R', mappedTo: 'Urine-R!', tests: 1 },
    ]);
  });

  it('lists the most used first, then alphabetically', () => {
    const notes = new Map<string, SampleNameNote[]>([
      ['Row 2', [custom('Zeta'), custom('Alpha')]],
      ['Row 3', [custom('Zeta')]],
      ['Row 4', [custom('Beta')]],
    ]);
    expect(
      summariseSampleNameNotes(notes, new Set()).map((n) => n.name),
    ).toEqual(['Zeta', 'Alpha', 'Beta']);
  });
});
