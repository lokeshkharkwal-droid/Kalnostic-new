import { LabReportFreezeSource } from '@prisma/client';
import {
  FrozenContentRecord,
  printedTestNameOf,
  resolveFrozenSections,
  resolveLiveContent,
} from './frozen-content.util';

const none = {
  usefulFor: null,
  interpretationOfResults: null,
  limitations: null,
  remarks: null,
  references: null,
};
const frozen = (
  over: Partial<FrozenContentRecord> = {},
): FrozenContentRecord => ({
  testName: 'Glucose',
  ...none,
  src: LabReportFreezeSource.VALIDATE,
  frozenAt: new Date('2026-12-15T06:30:00Z'),
  ...over,
});

describe('printedTestNameOf', () => {
  it('prefers the test, then the panel, then the free-text direct name, then empty', () => {
    expect(
      printedTestNameOf({
        direct: 'D',
        branchLabTest: { testName: 'T' },
        branchLabPanel: { panelName: 'P' },
      }),
    ).toBe('T');
    expect(
      printedTestNameOf({
        direct: 'D',
        branchLabTest: null,
        branchLabPanel: { panelName: 'P' },
      }),
    ).toBe('P');
    expect(printedTestNameOf({ direct: 'D' })).toBe('D');
    expect(printedTestNameOf({ direct: null })).toBe('');
  });
});

describe('resolveLiveContent (what a report shows now, and what it freezes)', () => {
  const master = {
    usefulFor: 'm1',
    interpretationOfResults: 'm2',
    limitations: 'm3',
    remarks: 'm4',
    references: 'm5',
  };
  it("the technician's own text wins over the master, field by field", () => {
    expect(
      resolveLiveContent(
        { ...none, usefulFor: 'mine', remarks: 'mine too' },
        master,
      ),
    ).toEqual({ ...master, usefulFor: 'mine', remarks: 'mine too' });
  });
  it('no override: the master text', () => {
    expect(resolveLiveContent(none, master)).toEqual(master);
  });
  it('no master test: empty (null), not an error', () => {
    expect(resolveLiveContent(none, null)).toEqual(none);
  });
  it('an empty-string override still wins (the technician cleared the text on purpose)', () => {
    expect(
      resolveLiveContent({ ...none, limitations: '' }, master).limitations,
    ).toBe('');
  });
});

describe('resolveFrozenSections (what a FROZEN report shows)', () => {
  it('shows the frozen text and never anything from the master', () => {
    const s = resolveFrozenSections(
      none,
      frozen({
        usefulFor: 'f1',
        interpretationOfResults: 'f2',
        references: 'f5',
      }),
    );
    expect(s).toEqual({
      usefulFor: 'f1',
      interpretation: 'f2',
      limitations: null,
      remarks: null,
      references: 'f5',
    });
  });
  it('a text that was empty at validation stays empty', () => {
    expect(resolveFrozenSections(none, frozen()).limitations).toBeNull();
  });
  it("the report's own text still wins over the frozen one", () => {
    expect(
      resolveFrozenSections(
        { ...none, remarks: 'mine' },
        frozen({ remarks: 'frozen' }),
      ).remarks,
    ).toBe('mine');
  });
  it('maps interpretationOfResults to the screen field `interpretation`', () => {
    expect(
      resolveFrozenSections(none, frozen({ interpretationOfResults: 'x' }))
        .interpretation,
    ).toBe('x');
  });
});
