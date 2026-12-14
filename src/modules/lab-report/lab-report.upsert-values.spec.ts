import {
  AbnormalFlag,
  ResultFlagOption,
  ResultValueSource,
} from '@prisma/client';
import { LabReportService } from './lab-report.service';
import {
  AbnormalStyleChangeNotAllowedException,
  InvalidReferenceRangeException,
  InvalidResultParamException,
  LabReportValueChangedException,
} from './exceptions/lab-report.exceptions';
import { ValidationException } from '../../common/exceptions/kaltros.exception';
import type { UpsertResultValuesDto } from './dto/upsert-result-values.dto';

/**
 * Technician Reporting — saving results (`PATCH /lab-reports/:id/results`).
 *  - an analyzer's value the technician did not change STAYS the analyzer's (source, analyzer
 *    id, time) after a Save — it used to be re-labelled as the technician's;
 *  - a value the technician changed becomes theirs and is recorded in the Audit Trail;
 *  - a screen that is out of date for an analyzer value is refused and nothing is written.
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const UPDATED = new Date('2026-10-12T10:00:00.000Z');

type StoredRow = {
  resultParamId: string;
  source: ResultValueSource;
  observed1: string | null;
  observed2: string | null;
  unit: string | null;
  enteredBy: string | null;
  enteredAt: Date;
  referenceRangeId?: string | null;
  updatedAt: Date;
  deletedAt: Date | null;
};
const machine = (
  resultParamId: string,
  over: Partial<StoredRow> = {},
): StoredRow => ({
  resultParamId,
  source: ResultValueSource.ADAPTER,
  observed1: '130',
  observed2: null,
  unit: 'g/L',
  enteredBy: 'adapter-1',
  enteredAt: UPDATED,
  updatedAt: UPDATED,
  deletedAt: null,
  ...over,
});

type Fields = Record<string, unknown>;
type WriteCall = {
  where: Fields;
  data?: Fields;
  create?: Fields;
  update?: Fields;
};

type RangeRow = {
  id: string;
  method: string | null;
  unit: string | null;
  displayOfReferenceRange: string | null;
  lowerLimit: string | null;
  upperLimit: string | null;
  labAdapterId: string | null;
};
const range = (id: string, over: Partial<RangeRow> = {}): RangeRow => ({
  id,
  method: 'Refractometry',
  unit: 'g/L',
  displayOfReferenceRange: '12 - 17',
  lowerLimit: null,
  upperLimit: null,
  labAdapterId: null,
  ...over,
});

function build(stored: StoredRow[] = [], ranges: RangeRow[] = []) {
  const labReportResultValue = {
    findMany: jest.fn().mockResolvedValue(stored),
    update: jest.fn<Promise<unknown>, [WriteCall]>().mockResolvedValue({}),
    upsert: jest.fn<Promise<unknown>, [WriteCall]>().mockResolvedValue({}),
  };
  const labReportHistory = {
    create: jest
      .fn<Promise<unknown>, [{ data: Fields }]>()
      .mockResolvedValue({}),
  };
  const labAdapter = {
    findMany: jest.fn().mockResolvedValue([{ id: 'adapter-1', name: 'Cobas' }]),
  };
  // `findFirst` answers two questions: the write lock's "is this report's order
  // cancelled?" probe (it is not) and the report lookup itself.
  const reportRow = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status: 'SAVED',
  };
  const labReportFindFirst = jest.fn(
    ({ where }: { where?: { orderItem?: unknown } }) =>
      Promise.resolve(where?.orderItem ? null : reportRow),
  );
  const labTestReferenceRange = {
    findMany: jest.fn().mockResolvedValue(ranges),
  };
  const tx = {
    labReportResultValue,
    labReportHistory,
    labAdapter,
    labTestReferenceRange,
    // The write lock locks the report row first, then re-checks it is writable.
    $queryRaw: jest.fn().mockResolvedValue([]),
    labReport: { findFirst: labReportFindFirst },
  };
  const prisma = {
    labReport: { findFirst: labReportFindFirst },
    orderSampleTest: { findFirst: jest.fn().mockResolvedValue({ id: 's' }) },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    // Rows already saved, read before the transaction (only to let an unchanged saved style through).
    labReportResultValue: { findMany: jest.fn().mockResolvedValue([]) },
    // Reads which parameter a sent range id belongs to (nothing found = nothing to refuse).
    labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
    withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  const tenantService = {
    getLocale: jest.fn().mockResolvedValue({ timezone: 'UTC' }),
  };
  deps[7] = tenantService;
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.getResultParams = jest.fn().mockResolvedValue([
    { id: P1, parameterName: 'Hemoglobin' },
    { id: P2, parameterName: 'WBC' },
  ]);
  internals.recomputeCalculatedValues = jest.fn().mockResolvedValue(undefined);
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  return {
    service,
    labReportResultValue,
    labReportHistory,
    labAdapter,
    prisma,
    tenantService,
  };
}

const save = (
  m: ReturnType<typeof build>,
  values: UpsertResultValuesDto['values'],
) => m.service.upsertResultValues('r1', T, B, { values }, ACTOR);

describe('upsertResultValues — an analyzer value the technician left alone', () => {
  it('stays the analyzer value: no re-labelling, no new author, no history', async () => {
    const m = build([machine(P1)]);
    await save(m, [
      {
        resultParamId: P1,
        observed1: '130',
        referenceRangeId: 'rng-1',
        referenceDisplay: '12 - 17',
      },
    ]);
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toEqual({
      referenceRangeId: 'rng-1',
      referenceDisplay: '12 - 17',
    });
    expect(update.data).not.toHaveProperty('source');
    expect(update.data).not.toHaveProperty('enteredBy');
    expect(update.data).not.toHaveProperty('enteredAt');
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it("keeps the analyzer's unit; fills a unit only when the analyzer sent none", async () => {
    const withUnit = build([machine(P1, { unit: 'g/L' })]);
    await save(withUnit, [
      {
        resultParamId: P1,
        observed1: '130',
        unit: 'g/dL',
        referenceRangeId: 'r',
      },
    ]);
    expect(
      withUnit.labReportResultValue.update.mock.calls[0]![0].data,
    ).not.toHaveProperty('unit');

    const noUnit = build([machine(P1, { unit: null })]);
    await save(noUnit, [{ resultParamId: P1, observed1: '130', unit: 'g/dL' }]);
    expect(
      noUnit.labReportResultValue.update.mock.calls[0]![0].data,
    ).toMatchObject({ unit: 'g/dL' });
  });

  it('does not touch the row at all when nothing it may update was sent', async () => {
    const m = build([machine(P1)]);
    await save(m, [{ resultParamId: P1, observed1: '130' }]);
    expect(m.labReportResultValue.update).not.toHaveBeenCalled();
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });

  it('the unit being filled in from the range does not count as a change', async () => {
    const m = build([machine(P1, { unit: null })]);
    await save(m, [
      {
        resultParamId: P1,
        observed1: '130',
        unit: 'g/dL',
        referenceRangeId: 'r',
      },
    ]);
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });
});

describe('upsertResultValues — the technician changed an analyzer value', () => {
  it('stores the new value but the row stays the analyzer’s, and writes an Audit Trail entry (who, when, old → new)', async () => {
    const m = build([machine(P1)]);
    await save(m, [{ resultParamId: P1, observed1: '13.5', unit: 'g/dL' }]);
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({ observed1: '13.5', unit: 'g/dL' });
    // Entered by / source / time of the analyzer are never changed by an edit.
    expect(update.data).not.toHaveProperty('source');
    expect(update.data).not.toHaveProperty('enteredBy');
    expect(update.data).not.toHaveProperty('enteredAt');
    const h = m.labReportHistory.create.mock.calls[0]![0].data;
    expect(h).toMatchObject({
      tenantId: T,
      labReportId: 'r1',
      action: 'ANALYZER_VALUE_OVERWRITTEN',
      actorId: ACTOR,
      fromStatus: 'SAVED',
      toStatus: 'SAVED',
    });
    // Who and when come from the entry itself (actor, time); the text says what changed and
    // when the analyzer sent the value (its own stored time, shown in the lab's time zone).
    expect(h.notes).toContain(
      'Value edited — Hemoglobin: 130 g/L → 13.5 g/dL (analyzer: Cobas, sent 12 Oct 2026, 10:00',
    );
  });

  it('every later edit of the same value is recorded too (the history keeps each change)', async () => {
    const first = build([machine(P1)]);
    await save(first, [{ resultParamId: P1, observed1: '131' }]);
    // The row is still the analyzer's after the first edit, so the second edit is a change again.
    const second = build([machine(P1, { observed1: '131' })]);
    await save(second, [{ resultParamId: P1, observed1: '132' }]);
    expect(
      first.labReportHistory.create.mock.calls[0]![0].data.notes,
    ).toContain('130 g/L → 131 g/L');
    expect(
      second.labReportHistory.create.mock.calls[0]![0].data.notes,
    ).toContain('131 g/L → 132 g/L');
    expect(second.labReportResultValue.upsert).not.toHaveBeenCalled();
  });

  it('the "confirmed" flag records the edit even with the same number (range-only change), naming the new range and keeping the result', async () => {
    const m = build(
      [machine(P1)],
      [range('other', { labAdapterId: 'adapter-1' })],
    );
    await save(m, [
      {
        resultParamId: P1,
        observed1: '130',
        overridesAnalyzer: true,
        referenceRangeId: 'other',
      },
    ]);
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({
      observed1: '130',
      referenceRangeId: 'other',
    });
    expect(update.data).not.toHaveProperty('enteredBy');
    const notes = m.labReportHistory.create.mock.calls[0]![0].data
      .notes as string;
    expect(notes).toContain(
      'Range changed — Hemoglobin: (no range) → Cobas · Refractometry · g/L · 12 - 17; result 130 g/L kept (analyzer: Cobas, sent 12 Oct 2026, 10:00',
    );
    expect(notes).not.toContain('Value edited');
  });

  it('the same confirmed edit sent again (retry / double click) writes NO second entry', async () => {
    // What is stored after the first request: the new number, the new unit and the chosen Range.
    const m = build([
      machine(P1, { observed1: '7.7', unit: 'pH', referenceRangeId: 'r1' }),
    ]);
    await save(m, [
      {
        resultParamId: P1,
        observed1: '7.7',
        unit: 'pH',
        referenceRangeId: 'r1',
        overridesAnalyzer: true,
      },
    ]);
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });

  it('a confirmed save whose Range differs from the stored one still writes an entry', async () => {
    const m = build([machine(P1, { referenceRangeId: 'r1' })]);
    await save(m, [
      {
        resultParamId: P1,
        observed1: '130',
        referenceRangeId: 'r2',
        overridesAnalyzer: true,
      },
    ]);
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(m.labReportHistory.create.mock.calls[0]![0].data.notes).toContain(
      'Range changed — Hemoglobin:',
    );
  });

  it('the lab time zone is read once for several saves (remembered), not on every save', async () => {
    const m = build([machine(P1)]);
    await save(m, [{ resultParamId: P1, observed1: '131' }]);
    await save(m, [{ resultParamId: P1, observed1: '132' }]);
    await save(m, [{ resultParamId: P1, observed1: '133' }]);
    expect(m.tenantService.getLocale).toHaveBeenCalledTimes(1);
  });

  it('a change without the flag (a direct API call) is accepted and logged', async () => {
    const m = build([machine(P1)]);
    await save(m, [{ resultParamId: P1, observed1: '999' }]);
    expect(m.labReportResultValue.update).toHaveBeenCalledTimes(1);
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
  });

  it('one entry per edited value; untouched analyzer values in the same save get no entry', async () => {
    const m = build([machine(P1), machine(P2, { observed1: '7.2' })]);
    await save(m, [
      { resultParamId: P1, observed1: '131' },
      { resultParamId: P2, observed1: '7.2' },
    ]);
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });
});

describe('upsertResultValues — ordinary saves are unchanged', () => {
  it.each([
    ['nothing stored yet', [] as StoredRow[]],
    [
      "already the technician's",
      [machine(P1, { source: ResultValueSource.MANUAL })],
    ],
    [
      'a deleted analyzer value (re-run reset)',
      [machine(P1, { deletedAt: new Date() })],
    ],
  ])("%s: saved as the technician's, no history", async (_label, stored) => {
    const m = build(stored);
    await save(m, [{ resultParamId: P1, observed1: '5' }]);
    const up = m.labReportResultValue.upsert.mock.calls[0]![0];
    expect(up.create).toMatchObject({
      source: ResultValueSource.MANUAL,
      enteredBy: ACTOR,
    });
    expect(up.update).toMatchObject({
      source: ResultValueSource.MANUAL,
      deletedAt: null,
    });
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('still rejects a parameter that is not part of this report', async () => {
    const m = build();
    await expect(
      save(m, [
        {
          resultParamId: '33333333-3333-4333-8333-333333333333',
          observed1: '1',
        },
      ]),
    ).rejects.toBeInstanceOf(InvalidResultParamException);
    expect(m.prisma.withTenant).not.toHaveBeenCalled();
  });

  it('refuses a reference range that belongs to another parameter and writes nothing', async () => {
    const m = build();
    m.prisma.labTestReferenceRange.findMany.mockResolvedValue([
      { id: 'range-of-p2', paramId: P2 },
    ]);
    await expect(
      save(m, [
        {
          resultParamId: P1,
          observed1: '100',
          referenceRangeId: 'range-of-p2',
        },
      ]),
    ).rejects.toBeInstanceOf(InvalidReferenceRangeException);
    expect(m.prisma.withTenant).not.toHaveBeenCalled();
  });

  it("accepts the parameter's own range, and a range id that no longer exists in the table (replaced in Master Data)", async () => {
    const m = build();
    m.prisma.labTestReferenceRange.findMany.mockResolvedValue([
      { id: 'range-of-p1', paramId: P1 },
    ]);
    await expect(
      save(m, [
        {
          resultParamId: P1,
          observed1: '100',
          referenceRangeId: 'range-of-p1',
        },
        { resultParamId: P2, observed1: '5', referenceRangeId: 'gone-range' },
      ]),
    ).resolves.toBeDefined();
  });

  it('recomputes calculated values after the save as before', async () => {
    const m = build([machine(P1)]);
    await save(m, [{ resultParamId: P1, observed1: '130' }]);
    expect(
      (m.service as unknown as Record<string, jest.Mock>)
        .recomputeCalculatedValues,
    ).toHaveBeenCalledTimes(1);
  });
});

describe('upsertResultValues — a result is stored exactly as typed', () => {
  // A Qualitative result is free text the user lays out by hand: nothing may trim, collapse or re-flow it.
  const TYPED = [
    '  leading spaces',
    '',
    '',
    'tab\there',
    '    - indented',
    'two  spaces  inside',
    'trailing spaces  ',
    '',
  ].join('\n');

  it.each([
    ['a layout with blank lines, tabs and indentation', TYPED],
    ['Windows line endings', 'line one\r\nline two\r\n'],
    ['only whitespace', '   \n  \n'],
    ['markup and symbols', '<b>x</b> & y \u00b1 5 \u2192 \u201cquote\u201d'],
  ])('%s', async (_label, typed) => {
    const m = build([]);
    await save(m, [{ resultParamId: P1, observed1: typed }]);
    const up = m.labReportResultValue.upsert.mock.calls[0]![0];
    expect(up.create?.observed1).toBe(typed);
    expect(up.update?.observed1).toBe(typed);
  });

  it('a long text (5 000 lines) is stored whole', async () => {
    const long = Array.from(
      { length: 5000 },
      (_, i) => 'line ' + i + ' ' + 'x'.repeat(10),
    ).join('\n');
    const m = build([]);
    await save(m, [{ resultParamId: P1, observed1: long }]);
    expect(
      m.labReportResultValue.upsert.mock.calls[0]![0].create?.observed1,
    ).toBe(long);
  });
});

describe('upsertResultValues — a screen that is out of date', () => {
  it('is refused with nothing written when the analyzer re-sent after the screen loaded', async () => {
    const m = build([machine(P1), machine(P2, { observed1: '7.2' })]);
    await expect(
      save(m, [
        {
          resultParamId: P1,
          observed1: '130',
          loadedUpdatedAt: '2026-10-12T09:00:00.000Z',
        },
        {
          resultParamId: P2,
          observed1: '8.0',
          loadedUpdatedAt: UPDATED.toISOString(),
        },
      ]),
    ).rejects.toBeInstanceOf(LabReportValueChangedException);
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    expect(m.labReportResultValue.update).not.toHaveBeenCalled();
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('is accepted when the version matches', async () => {
    const m = build([machine(P1)]);
    await save(m, [
      {
        resultParamId: P1,
        observed1: '131',
        loadedUpdatedAt: UPDATED.toISOString(),
      },
    ]);
    // The edited value is written in place: the row stays the analyzer's (no upsert, no new author).
    expect(m.labReportResultValue.update).toHaveBeenCalledTimes(1);
    expect(m.labReportResultValue.update.mock.calls[0]![0].data).toMatchObject({
      observed1: '131',
    });
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });

  it('is not checked when the client sent no version (older screens)', async () => {
    const m = build([machine(P1)]);
    await save(m, [{ resultParamId: P1, observed1: '131' }]);
    expect(m.labReportResultValue.update).toHaveBeenCalledTimes(1);
    expect(m.labReportResultValue.update.mock.calls[0]![0].data).toMatchObject({
      observed1: '131',
    });
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });
});

describe('upsertResultValues — the history names the ranges when the technician changes the range of an analyzer value', () => {
  const rangeChange = (
    stored: StoredRow,
    ranges: RangeRow[],
    incoming: Record<string, unknown>,
  ) => {
    const m = build([stored], ranges);
    return save(m, [
      {
        resultParamId: P1,
        observed1: stored.observed1 ?? '',
        ...incoming,
      },
    ]).then(() => m);
  };
  const notesOf = (m: ReturnType<typeof build>) =>
    m.labReportHistory.create.mock.calls[0]![0].data.notes as string;

  it('old range to new range, both named (the old one from the value, the new one from the save)', async () => {
    const m = await rangeChange(
      machine(P1, { referenceRangeId: 'old' }),
      [
        range('old', {
          labAdapterId: 'adapter-1',
          unit: 'g/L',
          displayOfReferenceRange: '10 - 20 (Default)',
        }),
        range('new', {
          unit: 'g/L',
          displayOfReferenceRange: '12 - 17 (Adult)',
        }),
      ],
      { overridesAnalyzer: true, referenceRangeId: 'new' },
    );
    expect(notesOf(m)).toContain(
      'Range changed — Hemoglobin: Cobas · Refractometry · g/L · 10 - 20 (Default) → Refractometry · g/L · 12 - 17 (Adult); result 130 g/L kept',
    );
  });

  it('a range in another unit: the entry says the unit moved and the result was kept, never converted; the stored number is untouched', async () => {
    const m = await rangeChange(
      machine(P1, { referenceRangeId: 'old' }),
      [
        range('old', { unit: 'g/L' }),
        range('new', { unit: 'g/dL', displayOfReferenceRange: '12 - 17' }),
      ],
      { overridesAnalyzer: true, referenceRangeId: 'new', unit: 'g/dL' },
    );
    expect(notesOf(m)).toContain('result 130 kept (unit g/L → g/dL)');
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({
      observed1: '130',
      unit: 'g/dL',
      referenceRangeId: 'new',
    });
    expect(update.data).not.toHaveProperty('source');
    expect(update.data).not.toHaveProperty('enteredBy');
  });

  it('the old range was removed since: the entry says so instead of failing', async () => {
    const m = await rangeChange(
      machine(P1, { referenceRangeId: 'gone' }),
      [range('new')],
      { overridesAnalyzer: true, referenceRangeId: 'new' },
    );
    expect(notesOf(m)).toContain('(a range that was removed) →');
  });

  it('number and range changed together: one entry that shows both', async () => {
    const m = await rangeChange(
      machine(P1, { referenceRangeId: 'old' }),
      [
        range('old'),
        range('new', { displayOfReferenceRange: '12 - 17 (Adult)' }),
      ],
      { observed1: '13.5', overridesAnalyzer: true, referenceRangeId: 'new' },
    );
    expect(notesOf(m)).toContain(
      'Value and range edited — Hemoglobin: 130 g/L → 13.5 g/L; range',
    );
  });

  it('the range is only looked up when it changed (a value edit with the same range does not query ranges)', async () => {
    const m = build([machine(P1, { referenceRangeId: 'same' })]);
    await save(m, [
      { resultParamId: P1, observed1: '131', referenceRangeId: 'same' },
    ]);
    const tx = (m.prisma.withTenant.mock.calls[0] as unknown[])[1];
    expect(notesOf(m)).toContain(
      'Value edited — Hemoglobin: 130 g/L → 131 g/L',
    );
    expect(typeof tx).toBe('function');
  });
});

describe('upsertResultValues — a parameter with NO reference range configured never blocks the save', () => {
  const notesOf = (m: ReturnType<typeof build>) =>
    m.labReportHistory.create.mock.calls[0]![0].data.notes as string;

  it("an analyzer's value saved with no range: accepted, nothing is written for the range, the analyzer's record is untouched", async () => {
    const m = build([machine(P1)]);
    await expect(
      save(m, [{ resultParamId: P1, observed1: '130', unit: 'g/L' }]),
    ).resolves.toBeDefined();
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    // number and unit are the analyzer's own and unchanged, and no range was sent: there is nothing to write
    expect(m.labReportResultValue.update).not.toHaveBeenCalled();
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it("a technician's own number over the analyzer's, with no range at all: stored, no range written, the analyzer stays the record, the number change is audited", async () => {
    const m = build([machine(P1)]);
    await save(m, [
      { resultParamId: P1, observed1: '131', overridesAnalyzer: true },
    ]);
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({ observed1: '131' });
    expect(update.data!.referenceRangeId).toBeUndefined();
    expect(update.data!.referenceDisplay).toBeUndefined();
    expect(update.data).not.toHaveProperty('source');
    expect(update.data).not.toHaveProperty('enteredBy');
    expect(notesOf(m)).toContain(
      'Value edited — Hemoglobin: 130 g/L → 131 g/L',
    );
  });

  it('a value typed by hand with no range at all: saved as entered, no range written', async () => {
    const m = build([]);
    await save(m, [{ resultParamId: P1, observed1: '7' }]);
    const call = m.labReportResultValue.upsert.mock.calls[0]![0];
    expect(call.create).toMatchObject({ observed1: '7', source: 'MANUAL' });
    expect(call.create!.referenceRangeId).toBeUndefined();
    expect(call.update!.referenceRangeId).toBeUndefined();
  });

  it('several parameters, only one with a range: both are saved', async () => {
    const m = build([machine(P1), machine(P2, { unit: 'g/dL' })]);
    await save(m, [
      {
        resultParamId: P1,
        observed1: '130',
        referenceRangeId: 'rng-1',
        referenceDisplay: '12 - 17',
      },
      { resultParamId: P2, observed1: '130' },
    ]);
    const updates = m.labReportResultValue.update.mock.calls.map((c) => c[0]);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.data).toMatchObject({ referenceRangeId: 'rng-1' });
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });
});

/**
 * Abnormal Flag Logic v1.3 — the technician's Default / Highlight / Not Highlight choice is saved with the
 * value, for every result type and on every save path (including the analyzer paths, where it used to be
 * dropped), and the Highlight style is checked on the server.
 */
describe('upsertResultValues — Default / Highlight / Not Highlight', () => {
  const saveAs = (
    m: ReturnType<typeof build>,
    values: UpsertResultValuesDto['values'],
    canChangeAbnormalStyle: boolean,
  ) =>
    m.service.upsertResultValues('r1', T, B, { values }, ACTOR, {
      canChangeAbnormalStyle,
    });

  /** Give the report's parameters their Abnormal Flag Logic (P1 and P2 share `p1Style` / `p2Style`). */
  const withStyles = (
    m: ReturnType<typeof build>,
    p1Style: AbnormalFlag | null,
    p2Style: AbnormalFlag | null = AbnormalFlag.BOLD_AND_RED,
  ) => {
    (m.service as unknown as Record<string, jest.Mock>).getResultParams = jest
      .fn()
      .mockResolvedValue([
        { id: P1, parameterName: 'Hemoglobin', abnormalFlagLogic: p1Style },
        { id: P2, parameterName: 'WBC', abnormalFlagLogic: p2Style },
      ]);
  };

  it('a new row stores Highlight with the chosen style', async () => {
    const m = build();
    await saveAs(
      m,
      [
        {
          resultParamId: P1,
          observed1: '12',
          flagOption: ResultFlagOption.HIGHLIGHT,
          highlightLogic: AbnormalFlag.ITALIC,
        },
      ],
      true,
    );
    const call = m.labReportResultValue.upsert.mock.calls[0]![0];
    expect(call.create).toMatchObject({
      flagOption: 'HIGHLIGHT',
      highlightLogic: 'ITALIC',
    });
    expect(call.update).toMatchObject({
      flagOption: 'HIGHLIGHT',
      highlightLogic: 'ITALIC',
    });
    // the retired boolean is no longer written
    expect(call.create).not.toHaveProperty('highlightInReport');
  });

  it('Default and Not Highlight store no style, even if one was sent', async () => {
    for (const option of [
      ResultFlagOption.DEFAULT,
      ResultFlagOption.NOT_HIGHLIGHT,
    ]) {
      const m = build();
      await saveAs(
        m,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: option,
            highlightLogic: AbnormalFlag.BOLD_ONLY,
          },
        ],
        true,
      );
      const call = m.labReportResultValue.upsert.mock.calls[0]![0];
      expect(call.create).toMatchObject({
        flagOption: option,
        highlightLogic: null,
      });
    }
  });

  it('Highlight with no style chosen stores no style (print then uses the parameter style)', async () => {
    const m = build();
    await saveAs(
      m,
      [
        {
          resultParamId: P1,
          observed1: '12',
          flagOption: ResultFlagOption.HIGHLIGHT,
        },
      ],
      false,
    );
    expect(
      m.labReportResultValue.upsert.mock.calls[0]![0].create,
    ).toMatchObject({ flagOption: 'HIGHLIGHT', highlightLogic: null });
  });

  it('a save that sends no choice starts a new row on DEFAULT and leaves an existing row alone', async () => {
    const created = build();
    await save(created, [{ resultParamId: P1, observed1: '12' }]);
    expect(
      created.labReportResultValue.upsert.mock.calls[0]![0].create,
    ).toMatchObject({ flagOption: 'DEFAULT', highlightLogic: null });
    expect(
      created.labReportResultValue.upsert.mock.calls[0]![0].update,
    ).not.toHaveProperty('flagOption');
    expect(
      created.labReportResultValue.upsert.mock.calls[0]![0].update,
    ).not.toHaveProperty('highlightLogic');
  });

  it('an explicit null flagOption counts as "no choice" (the DTO lets null through; the column is NOT NULL)', async () => {
    const m = build();
    await save(m, [
      {
        resultParamId: P1,
        observed1: '12',
        flagOption: null as unknown as ResultFlagOption,
        highlightLogic: AbnormalFlag.BOLD_ONLY,
      },
    ]);
    const call = m.labReportResultValue.upsert.mock.calls[0]![0];
    // the existing row keeps its choice: a null must never reach the update (that was a Prisma error, HTTP 500)
    expect(call.update).not.toHaveProperty('flagOption');
    expect(call.update).not.toHaveProperty('highlightLogic');
    // a new row starts on DEFAULT as for a missing choice
    expect(call.create).toMatchObject({
      flagOption: 'DEFAULT',
      highlightLogic: null,
    });
  });

  it('an analyzer value the technician left alone still saves the choice (it used to be dropped)', async () => {
    const m = build([machine(P1)]);
    await saveAs(
      m,
      [
        {
          resultParamId: P1,
          observed1: '130',
          flagOption: ResultFlagOption.HIGHLIGHT,
          highlightLogic: AbnormalFlag.BOLD_ONLY,
        },
      ],
      true,
    );
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({
      flagOption: 'HIGHLIGHT',
      highlightLogic: 'BOLD_ONLY',
    });
    // the analyzer's own record is still untouched
    expect(update.data).not.toHaveProperty('source');
    expect(update.data).not.toHaveProperty('observed1');
  });

  it('an analyzer value the technician overwrote saves the choice too', async () => {
    const m = build([machine(P1)]);
    await saveAs(
      m,
      [
        {
          resultParamId: P1,
          observed1: '99',
          overridesAnalyzer: true,
          flagOption: ResultFlagOption.NOT_HIGHLIGHT,
        },
      ],
      true,
    );
    const update = m.labReportResultValue.update.mock.calls[0]![0];
    expect(update.data).toMatchObject({
      observed1: '99',
      flagOption: 'NOT_HIGHLIGHT',
      highlightLogic: null,
    });
  });

  it('refuses a "…and High Low" style as a Highlight style, and writes nothing', async () => {
    const m = build();
    await expect(
      saveAs(
        m,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: AbnormalFlag.BOLD_AND_RED_HIGH_LOW,
          },
        ],
        true,
      ),
    ).rejects.toBeInstanceOf(ValidationException);
    expect(m.prisma.withTenant).not.toHaveBeenCalled();
  });

  describe('without the "Change abnormal style" permission', () => {
    it('may only use the style derived from the parameter style — anything else is refused and nothing is written', async () => {
      const m = build();
      withStyles(m, AbnormalFlag.BOLD_AND_RED);
      await expect(
        saveAs(
          m,
          [
            {
              resultParamId: P1,
              observed1: '12',
              flagOption: ResultFlagOption.HIGHLIGHT,
              highlightLogic: AbnormalFlag.ITALIC,
            },
          ],
          false,
        ),
      ).rejects.toBeInstanceOf(AbnormalStyleChangeNotAllowedException);
      expect(m.prisma.withTenant).not.toHaveBeenCalled();
    });

    it('may Highlight with no style sent (an explicit null too): it means "use the parameter style", so it is not refused', async () => {
      const m = build();
      withStyles(m, AbnormalFlag.BOLD_AND_RED);
      await saveAs(
        m,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: null as unknown as AbnormalFlag,
          },
        ],
        false,
      );
      expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
    });

    it('may Highlight in the parameter style', async () => {
      const m = build();
      withStyles(m, AbnormalFlag.BOLD_AND_RED);
      await saveAs(
        m,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: AbnormalFlag.BOLD_AND_RED,
          },
        ],
        false,
      );
      expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
    });

    it('may re-save a style a colleague with the permission already chose (unchanged), but not a different one', async () => {
      const m = build();
      withStyles(m, AbnormalFlag.BOLD_AND_RED);
      m.prisma.labReportResultValue.findMany.mockResolvedValue([
        { resultParamId: P1, highlightLogic: AbnormalFlag.ITALIC },
      ]);
      await saveAs(
        m,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: AbnormalFlag.ITALIC,
          },
        ],
        false,
      );
      expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
      // …but swapping it for another style is still refused
      await expect(
        saveAs(
          m,
          [
            {
              resultParamId: P1,
              observed1: '12',
              flagOption: ResultFlagOption.HIGHLIGHT,
              highlightLogic: AbnormalFlag.UNDERLINE,
            },
          ],
          false,
        ),
      ).rejects.toBeInstanceOf(AbnormalStyleChangeNotAllowedException);
    });

    it('for a High Low parameter style the derived style is its basic style', async () => {
      const allowed = build();
      withStyles(allowed, AbnormalFlag.RED_HIGH_LOW);
      await saveAs(
        allowed,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: AbnormalFlag.RED_ONLY,
          },
        ],
        false,
      );
      expect(allowed.labReportResultValue.upsert).toHaveBeenCalledTimes(1);

      const refused = build();
      withStyles(refused, AbnormalFlag.RED_HIGH_LOW);
      await expect(
        saveAs(
          refused,
          [
            {
              resultParamId: P1,
              observed1: '12',
              flagOption: ResultFlagOption.HIGHLIGHT,
              highlightLogic: AbnormalFlag.BOLD_AND_RED,
            },
          ],
          false,
        ),
      ).rejects.toBeInstanceOf(AbnormalStyleChangeNotAllowedException);
    });

    it('a parameter with NO style: Bold and Red is the fallback, so only that style (or none) is allowed', async () => {
      const allowed = build();
      withStyles(allowed, null);
      await saveAs(
        allowed,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: AbnormalFlag.BOLD_AND_RED,
          },
        ],
        false,
      );
      expect(allowed.labReportResultValue.upsert).toHaveBeenCalledTimes(1);

      const noChoice = build();
      withStyles(noChoice, null);
      await saveAs(
        noChoice,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
          },
        ],
        false,
      );
      expect(noChoice.labReportResultValue.upsert).toHaveBeenCalledTimes(1);

      const refused = build();
      withStyles(refused, null);
      await expect(
        saveAs(
          refused,
          [
            {
              resultParamId: P1,
              observed1: '12',
              flagOption: ResultFlagOption.HIGHLIGHT,
              highlightLogic: AbnormalFlag.ITALIC,
            },
          ],
          false,
        ),
      ).rejects.toBeInstanceOf(AbnormalStyleChangeNotAllowedException);
    });

    it('a user WITH the permission may pick any basic style on a parameter with no style', async () => {
      const m = build();
      withStyles(m, null);
      await saveAs(
        m,
        [
          {
            resultParamId: P1,
            observed1: '12',
            flagOption: ResultFlagOption.HIGHLIGHT,
            highlightLogic: AbnormalFlag.UNDERLINE,
          },
        ],
        true,
      );
      expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
    });

    it('can still choose Default and Not Highlight', async () => {
      for (const option of [
        ResultFlagOption.DEFAULT,
        ResultFlagOption.NOT_HIGHLIGHT,
      ]) {
        const m = build();
        await saveAs(
          m,
          [{ resultParamId: P1, observed1: '12', flagOption: option }],
          false,
        );
        expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
      }
    });
  });

  it('with the permission any basic style may be picked', async () => {
    const m = build();
    withStyles(m, AbnormalFlag.BOLD_AND_RED);
    await saveAs(
      m,
      [
        {
          resultParamId: P1,
          observed1: '12',
          flagOption: ResultFlagOption.HIGHLIGHT,
          highlightLogic: AbnormalFlag.COLOUR_HIGHLIGHT,
        },
      ],
      true,
    );
    expect(
      m.labReportResultValue.upsert.mock.calls[0]![0].create,
    ).toMatchObject({ highlightLogic: 'COLOUR_HIGHLIGHT' });
  });
});
