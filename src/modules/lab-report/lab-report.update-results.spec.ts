/* eslint-disable @typescript-eslint/no-unsafe-assignment -- jest matchers (expect.any / expect.anything) are typed any */
import { LabReportService } from './lab-report.service';
import {
  AUDITED_READING_SELECT,
  PRINT_READING_SELECT,
  PROVISIONAL_VERSION_UPDATED_ACTION,
  RESULT_EDITED_AFTER_VALIDATION_ACTION,
} from './utils/result-edit-after-validation.util';
import {
  LabReportNoValueInPrintedGroupException,
  LabReportResultsNotEditableException,
  LabReportUpdateResultsNotAllowedException,
  ProvisionalUpdateConflictException,
} from './exceptions/lab-report.exceptions';

/**
 * CR-04 v4.0 "Update Results": a Provisionally Approved report is corrected in place (same status, same version, no new
 * release). Two layers are tested here: the save itself (`upsertResultValues` with `provisionalCorrection`) and the
 * orchestration around it (`updateProvisionalResults`, `replaceProvisionalCopy`).
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

const audited = (over: Record<string, unknown> = {}) => ({
  resultParamId: P1,
  observed1: '9.0',
  observed2: null,
  unit: 'g/dL',
  methodology: null,
  referenceDisplay: '12 - 16',
  source: 'MANUAL',
  ...over,
});
const print = (over: Record<string, unknown> = {}) => ({
  id: 'rv1',
  resultParamId: P1,
  observed1: '9.0',
  observed2: null,
  unit: 'g/dL',
  flagOption: 'DEFAULT',
  highlightLogic: null,
  referenceRangeId: 'range1',
  ...over,
});

function buildSave(opts: {
  status?: string;
  lockedStatus?: string;
  before: { audited: unknown[]; print: unknown[] };
  after: { audited: unknown[]; print: unknown[] };
  inTransaction?: jest.Mock;
  /** The stored values the "value in a printed group" probe sees (default: one value on P1). */
  stored?: Array<{ resultParamId: string; observed1: string | null }>;
  /** The parameters' groups (default: no group). */
  groups?: Array<{ id: string; groupName: string | null }>;
  /** The report's unticked groups (default: none). */
  unprintedGroups?: string[];
}) {
  let auditedCalls = 0;
  let printCalls = 0;
  const labReportResultValue = {
    findMany: jest.fn(({ select }: { select?: unknown }) => {
      if (select === AUDITED_READING_SELECT) {
        auditedCalls += 1;
        return Promise.resolve(
          auditedCalls === 1 ? opts.before.audited : opts.after.audited,
        );
      }
      if (select === PRINT_READING_SELECT) {
        printCalls += 1;
        return Promise.resolve(
          printCalls === 1 ? opts.before.print : opts.after.print,
        );
      }
      // The "is there a value in a printed group" probe of Update Results reads both value fields of every stored reading.
      const picked = select as Record<string, boolean> | undefined;
      if (picked?.observed1 && picked.observed2 && picked.resultParamId) {
        return Promise.resolve(
          opts.stored ?? [{ resultParamId: P1, observed1: '9.0' }],
        );
      }
      return Promise.resolve([]);
    }),
    update: jest.fn().mockResolvedValue({}),
    upsert: jest.fn().mockResolvedValue({}),
  };
  const status = opts.status ?? 'PROVISIONAL';
  const reportRow = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status,
    validatedAt: new Date('2026-12-14T09:00:00Z'),
  };
  const lockedRow = {
    ...reportRow,
    status: opts.lockedStatus ?? status,
    unprintedGroups: opts.unprintedGroups ?? [],
  };
  const labReportHistory = { create: jest.fn().mockResolvedValue({}) };
  const tx = {
    labReportResultValue,
    labReportHistory,
    labAdapter: { findMany: jest.fn().mockResolvedValue([]) },
    labTestResultParam: {
      findMany: jest
        .fn()
        .mockResolvedValue(opts.groups ?? [{ id: P1, groupName: null }]),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    labReport: {
      update: jest.fn().mockResolvedValue({}),
      // The write lock probes for a cancelled order with an `orderItem` filter: that probe finds nothing.
      findFirst: jest.fn(({ where }: { where?: { orderItem?: unknown } }) =>
        Promise.resolve(where?.orderItem ? null : lockedRow),
      ),
    },
  };
  const prisma = {
    labReport: {
      findFirst: jest.fn(({ where }: { where?: { orderItem?: unknown } }) =>
        Promise.resolve(where?.orderItem ? null : reportRow),
      ),
    },
    orderSampleTest: { findFirst: jest.fn().mockResolvedValue({ id: 's' }) },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  deps[7] = { getLocale: jest.fn().mockResolvedValue({ timezone: 'UTC' }) };
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.getResultParams = jest.fn().mockResolvedValue([
    {
      id: P1,
      parameterName: 'Hemoglobin',
      parameterCode: 'HGB',
      parameterType: 'MEASURED',
      resultType: 'QUANTITATIVE',
      calculationFormula: null,
      decimalPlaces: 2,
      reportingUnit: 'g/dL',
      abnormalFlagLogic: null,
    },
  ]);
  internals.recomputeCalculatedValues = jest.fn().mockResolvedValue(undefined);
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  internals.freezeReport = jest.fn().mockResolvedValue(undefined);
  // The stale-group checks read the report's test parameters and frozen names: covered in lab-report.stale-groups.spec.ts.
  internals.assertNoStaleGroupSelection = jest
    .fn()
    .mockResolvedValue(undefined);
  internals.assertNoGroupRenamedSinceReleased = jest
    .fn()
    .mockResolvedValue(new Map());
  const inTransaction =
    opts.inTransaction ?? jest.fn().mockResolvedValue([] as string[]);
  const correction = { versionNo: 1, inTransaction };
  return {
    service,
    tx,
    labReportHistory,
    internals,
    inTransaction,
    correction,
  };
}

/** The arguments of every history write: `[{ data: { action, notes, ... } }]`. */
const historyCalls = (m: { labReportHistory: { create: jest.Mock } }) =>
  m.labReportHistory.create.mock.calls as Array<
    [{ data: { action: string; notes: string } }]
  >;

const saveAsCorrection = (
  m: ReturnType<typeof buildSave>,
  observed1 = '12.0',
) =>
  m.service.upsertResultValues(
    'r1',
    T,
    B,
    { values: [{ resultParamId: P1, observed1 }] },
    ACTOR,
    { canChangeAbnormalStyle: false, provisionalCorrection: m.correction },
  );

describe('upsertResultValues as a correction (Update Results)', () => {
  it('writes the old and new value as PROVISIONAL_VERSION_UPDATED, naming the version, not as an edit after validation', async () => {
    const m = buildSave({
      before: { audited: [audited()], print: [print()] },
      after: {
        audited: [audited({ observed1: '12.0' })],
        print: [print({ observed1: '12.0' })],
      },
    });
    await saveAsCorrection(m);
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(m.labReportHistory.create).toHaveBeenCalledWith({
      data: {
        tenantId: T,
        labReportId: 'r1',
        fromStatus: 'PROVISIONAL',
        toStatus: 'PROVISIONAL',
        action: PROVISIONAL_VERSION_UPDATED_ACTION,
        notes:
          'Result corrected on v1 (Update Results) — Hemoglobin: 9.0 g/dL → 12.0 g/dL',
        actorId: ACTOR,
      },
    });
    expect(
      historyCalls(m).some(
        ([a]) => a.data.action === RESULT_EDITED_AFTER_VALIDATION_ACTION,
      ),
    ).toBe(false);
  });

  it('clears the frozen look of the changed reading only, then re-freezes it (keep: nothing else is rewritten)', async () => {
    const m = buildSave({
      before: {
        audited: [audited(), audited({ resultParamId: P2, observed1: '5' })],
        print: [
          print(),
          print({ id: 'rv2', resultParamId: P2, observed1: '5' }),
        ],
      },
      after: {
        audited: [
          audited({ observed1: '12.0' }),
          audited({ resultParamId: P2, observed1: '5' }),
        ],
        print: [
          print({ observed1: '12.0' }),
          print({ id: 'rv2', resultParamId: P2, observed1: '5' }),
        ],
      },
    });
    await saveAsCorrection(m);
    // Group tick box, option C: a stale tick is refused first, and a reading of a renamed group is refused before it is re-frozen.
    expect(m.internals.assertNoStaleGroupSelection).toHaveBeenCalledWith(
      m.tx,
      T,
      'r1',
    );
    expect(m.internals.assertNoGroupRenamedSinceReleased).toHaveBeenCalledWith(
      m.tx,
      T,
      'r1',
      ['rv1'],
      expect.anything(),
      expect.anything(),
    );
    expect(m.tx.$executeRaw).toHaveBeenCalledTimes(1);
    // the tagged-template call: strings first, then the tenant id and the ids of the readings to re-freeze
    const call = m.tx.$executeRaw.mock.calls[0] as unknown[];
    expect(call[1]).toBe(T);
    expect(call[2]).toEqual(['rv1']);
    expect(m.internals.freezeReport).toHaveBeenCalledWith(
      m.tx,
      T,
      'r1',
      'RELEASE_PROVISIONAL',
      'keep',
    );
  });

  it('a save that changes nothing clears no frozen look', async () => {
    const m = buildSave({
      before: { audited: [audited()], print: [print()] },
      after: { audited: [audited()], print: [print()] },
    });
    await saveAsCorrection(m, '9.0');
    expect(m.tx.$executeRaw).not.toHaveBeenCalled();
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('a changed Highlight choice is its own audit line', async () => {
    const m = buildSave({
      before: { audited: [audited()], print: [print()] },
      after: {
        audited: [audited()],
        print: [print({ flagOption: 'HIGHLIGHT', highlightLogic: 'BOLD_RED' })],
      },
    });
    await saveAsCorrection(m, '9.0');
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(historyCalls(m)[0]![0].data.notes).toBe(
      'Print choice corrected on v1 (Update Results) — Hemoglobin: Default → Highlight (BOLD_RED)',
    );
    expect(m.tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('the Notes and Overall Results the caller saved in the same transaction are audited too', async () => {
    const inTransaction = jest
      .fn()
      .mockResolvedValue([
        'Note corrected on v1 (Update Results) — Hemoglobin: (none) → Repeat sample',
      ]);
    const m = buildSave({
      before: { audited: [audited()], print: [print()] },
      after: { audited: [audited()], print: [print()] },
      inTransaction,
    });
    await saveAsCorrection(m, '9.0');
    expect(inTransaction).toHaveBeenCalledWith(m.tx, expect.any(Function));
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(historyCalls(m)[0]![0].data.action).toBe(
      PROVISIONAL_VERSION_UPDATED_ACTION,
    );
  });

  it('is refused (and nothing is written) on a report that is not Provisionally Approved', async () => {
    for (const status of ['SAVED', 'RESULT_DONE', 'APPROVED']) {
      const m = buildSave({
        status,
        before: { audited: [], print: [] },
        after: { audited: [], print: [] },
      });
      await expect(saveAsCorrection(m)).rejects.toBeInstanceOf(
        LabReportUpdateResultsNotAllowedException,
      );
      expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
    }
  });

  it('is refused when the report was approved between the first read and the lock', async () => {
    const m = buildSave({
      lockedStatus: 'APPROVED',
      before: { audited: [], print: [] },
      after: { audited: [], print: [] },
    });
    await expect(saveAsCorrection(m)).rejects.toBeInstanceOf(
      LabReportUpdateResultsNotAllowedException,
    );
    expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
  });

  it('a normal save is still refused on a Provisionally Approved report (Edit Results is the way)', async () => {
    const m = buildSave({
      before: { audited: [], print: [] },
      after: { audited: [], print: [] },
    });
    await expect(
      m.service.upsertResultValues(
        'r1',
        T,
        B,
        { values: [{ resultParamId: P1, observed1: '12' }] },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(LabReportResultsNotEditableException);
  });
});

// ── orchestration ───────────────────────────────────────────────────────────

function buildFlow(
  opts: {
    status?: string;
    lastReleasedVersionId?: string | null;
    version?: { id: string; versionNo: number } | null;
    lockedStatus?: string;
    lockedVersionId?: string;
    stamps?: string[];
    overallEditable?: boolean;
    params?: string[];
  } = {},
) {
  const tx = {
    labReport: {
      findUnique: jest.fn().mockResolvedValue({
        status: opts.lockedStatus ?? 'PROVISIONAL',
        lastReleasedVersionId: opts.lockedVersionId ?? 'v1',
      }),
    },
    labReportVersion: { update: jest.fn().mockResolvedValue({}) },
    labReportParameterNote: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    },
    labReportOverallResult: {
      findFirst: jest.fn().mockResolvedValue({ content: '<p>old</p>' }),
      upsert: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = {
    labReportVersion: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          opts.version === undefined
            ? { id: 'v1', versionNo: 1 }
            : opts.version,
        ),
    },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const stamps = [...(opts.stamps ?? ['s1', 's1'])];
  const internals = service as unknown as Record<string, jest.Mock>;
  // The stale-group checks read the report's test parameters and frozen names: covered in lab-report.stale-groups.spec.ts.
  internals.assertNoStaleGroupSelection = jest
    .fn()
    .mockResolvedValue(undefined);
  internals.assertNoGroupRenamedSinceReleased = jest
    .fn()
    .mockResolvedValue(new Map());
  internals.requireReport = jest.fn().mockResolvedValue({
    id: 'r1',
    status: opts.status ?? 'PROVISIONAL',
    lastReleasedVersionId:
      opts.lastReleasedVersionId === undefined
        ? 'v1'
        : opts.lastReleasedVersionId,
    orderItemId: 'oi1',
    labTestId: 'lt1',
  });
  internals.getResultParams = jest
    .fn()
    .mockResolvedValue((opts.params ?? [P1]).map((id) => ({ id })));
  internals.upsertResultValues = jest.fn().mockResolvedValue({ id: 'r1' });
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  internals.lockReportForWrite = jest.fn().mockResolvedValue(undefined);
  internals.buildPrintContext = jest.fn().mockResolvedValue({
    variables: { test_name: 'Culture' },
    sections: { results: [{ parameter_name: 'Hb', observed1: '12' }] },
  });
  internals.missingResultParameters = jest.fn().mockResolvedValue([]);
  internals.personDisplayName = jest.fn().mockResolvedValue('Dr A Kumar');
  internals.workingCopyStamp = jest
    .fn()
    .mockImplementation(() => Promise.resolve(stamps.shift() ?? 'last'));
  Object.assign(service, {
    requireBranch: (b: string | null) => b,
    technicianSettingsService: {
      getForBranch: jest.fn().mockResolvedValue({
        isOverallResultEditable: opts.overallEditable ?? true,
      }),
    },
  });
  return { service, tx, prisma, internals };
}

const update = (
  m: ReturnType<typeof buildFlow>,
  dto: Record<string, unknown> = {
    values: [{ resultParamId: P1, observed1: '12.0' }],
  },
  access: (s: string) => Promise<void> = () => Promise.resolve(),
) =>
  m.service.updateProvisionalResults(
    'r1',
    T,
    B,
    ACTOR,
    dto as never,
    { canChangeAbnormalStyle: true },
    access,
  );

describe('updateProvisionalResults', () => {
  it.each([
    'SAVED',
    'RESULT_DONE',
    'APPROVED',
    'PUBLISHED',
    'VALIDATION_PENDING',
  ])(
    'is refused on a %s report, before anything is read or written',
    async (status) => {
      const m = buildFlow({ status });
      await expect(update(m)).rejects.toBeInstanceOf(
        LabReportUpdateResultsNotAllowedException,
      );
      expect(m.internals.upsertResultValues).not.toHaveBeenCalled();
    },
  );

  it('is refused when the report has no current released version', async () => {
    const m = buildFlow({ lastReleasedVersionId: null });
    await expect(update(m)).rejects.toBeInstanceOf(
      LabReportUpdateResultsNotAllowedException,
    );
  });

  it('needs the access permission of the Provisionally Approved tab', async () => {
    const m = buildFlow();
    const denied = jest.fn().mockRejectedValue(new Error('403'));
    await expect(update(m, undefined, denied)).rejects.toThrow('403');
    expect(denied).toHaveBeenCalledWith('PROVISIONAL');
    expect(m.internals.upsertResultValues).not.toHaveBeenCalled();
  });

  it('saves as a correction of the CURRENT version, then replaces its copy in place with who and when', async () => {
    const m = buildFlow();
    await update(m);
    const [, , , dto, actor, options] = m.internals.upsertResultValues!.mock
      .calls[0] as [string, string, string, unknown, string, never];
    expect(actor).toBe(ACTOR);
    expect(dto).toEqual({ values: [{ resultParamId: P1, observed1: '12.0' }] });
    expect(
      (options as { provisionalCorrection: { versionNo: number } })
        .provisionalCorrection.versionNo,
    ).toBe(1);
    // the copy is rebuilt from the working copy and written onto the same version row
    expect(m.internals.buildPrintContext).toHaveBeenCalledWith(
      'r1',
      T,
      B,
      false,
      { workingCopy: true },
    );
    expect(m.tx.labReportVersion.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: expect.objectContaining({
        correctedById: ACTOR,
        correctedByName: 'Dr A Kumar',
        correctedAt: expect.any(Date),
        snapshot: expect.anything(),
      }),
    });
  });

  it('creates no version, changes no status and moves no pointer', async () => {
    const m = buildFlow();
    await update(m);
    const updateCall = (
      m.tx.labReportVersion.update.mock.calls as Array<
        [{ data: Record<string, unknown> }]
      >
    )[0]![0];
    expect(Object.keys(updateCall.data).sort()).toEqual([
      'correctedAt',
      'correctedById',
      'correctedByName',
      'snapshot',
    ]);
    expect((m.tx as Record<string, unknown>).labReport).toEqual({
      findUnique: expect.any(Function),
    });
  });

  it('refuses a Note or Overall Result for a parameter that is not on this report', async () => {
    const m = buildFlow({ params: [P1] });
    await expect(
      update(m, {
        values: [{ resultParamId: P1, observed1: '1' }],
        parameterNotes: [{ resultParamId: P2, content: 'x' }],
      }),
    ).rejects.toThrow();
    expect(m.internals.upsertResultValues).not.toHaveBeenCalled();
  });

  describe('the Notes and Overall Results saved with the values', () => {
    const runHook = async (m: ReturnType<typeof buildFlow>) => {
      const options = (
        m.internals.upsertResultValues!.mock.calls as unknown[][]
      )[0]![5] as {
        provisionalCorrection: {
          inTransaction: (
            tx: unknown,
            nameOf: (id: string) => string,
          ) => Promise<string[]>;
        };
      };
      return options.provisionalCorrection.inTransaction(m.tx, () => 'Hb');
    };

    it('writes a changed Note and Overall Result and returns their audit lines (old to new)', async () => {
      const m = buildFlow();
      await update(m, {
        values: [{ resultParamId: P1, observed1: '1' }],
        parameterNotes: [{ resultParamId: P1, content: 'Repeat sample' }],
        overallResults: [{ resultParamId: P1, content: '<p>new</p>' }],
      });
      const lines = await runHook(m);
      expect(m.tx.labReportParameterNote.upsert).toHaveBeenCalledTimes(1);
      expect(m.tx.labReportOverallResult.upsert).toHaveBeenCalledTimes(1);
      expect(lines).toEqual([
        'Note corrected on v1 (Update Results) — Hb: (none) → Repeat sample',
        'Overall Result corrected on v1 (Update Results) — Hb: old → new',
      ]);
    });

    it('skips a text that did not change', async () => {
      const m = buildFlow();
      m.tx.labReportParameterNote.findFirst.mockResolvedValue({
        content: 'same ',
      });
      await update(m, {
        values: [{ resultParamId: P1, observed1: '1' }],
        parameterNotes: [{ resultParamId: P1, content: 'same' }],
      });
      const lines = await runHook(m);
      expect(lines).toEqual([]);
      expect(m.tx.labReportParameterNote.upsert).not.toHaveBeenCalled();
    });

    it('leaves Overall Results alone when the branch setting makes them read-only', async () => {
      const m = buildFlow({ overallEditable: false });
      await update(m, {
        values: [{ resultParamId: P1, observed1: '1' }],
        overallResults: [{ resultParamId: P1, content: '<p>new</p>' }],
      });
      const lines = await runHook(m);
      expect(lines).toEqual([]);
      expect(m.tx.labReportOverallResult.upsert).not.toHaveBeenCalled();
    });
  });
});

describe('replacing the released copy', () => {
  it('builds the copy again when something was written while it was being built', async () => {
    const m = buildFlow({ stamps: ['a', 'b', 'b', 'b'] });
    await update(m);
    // first try: stamp before 'a', under the lock 'b' (changed) -> again: before 'b', under the lock 'b'
    expect(m.internals.buildPrintContext).toHaveBeenCalledTimes(2);
    expect(m.tx.labReportVersion.update).toHaveBeenCalledTimes(1);
  });

  it('gives up with 409 after three tries and replaces nothing', async () => {
    const m = buildFlow({ stamps: ['a', 'b', 'c', 'd', 'e', 'f'] });
    await expect(update(m)).rejects.toBeInstanceOf(
      ProvisionalUpdateConflictException,
    );
    expect(m.tx.labReportVersion.update).not.toHaveBeenCalled();
    expect(m.internals.buildPrintContext).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['approved meanwhile', { lockedStatus: 'APPROVED' }],
    ['edited back to Saved meanwhile', { lockedStatus: 'SAVED' }],
    ['a newer version was released meanwhile', { lockedVersionId: 'v2' }],
  ])('409 when the report was %s', async (_label, over) => {
    const m = buildFlow(over);
    await expect(update(m)).rejects.toBeInstanceOf(
      ProvisionalUpdateConflictException,
    );
    expect(m.tx.labReportVersion.update).not.toHaveBeenCalled();
  });
});

describe('group tick box inside Update Results (CR-04 v4.0)', () => {
  const body = (unprintedGroups?: string[]) => ({
    values: [{ resultParamId: P1, observed1: '12.0' }],
    ...(unprintedGroups ? { unprintedGroups } : {}),
  });
  const run = (m: ReturnType<typeof buildSave>, unprintedGroups?: string[]) =>
    m.service.upsertResultValues('r1', T, B, body(unprintedGroups), ACTOR, {
      canChangeAbnormalStyle: false,
      provisionalCorrection: m.correction,
    });
  const base = {
    before: { audited: [audited()], print: [print()] },
    after: {
      audited: [audited({ observed1: '12.0' })],
      print: [print({ observed1: '12.0' })],
    },
  };

  it('saves the new unticked groups and writes them to the Audit Trail as a correction line', async () => {
    const m = buildSave({
      ...base,
      groups: [{ id: P1, groupName: 'First 24H' }],
      unprintedGroups: ['Second 24H'],
    });
    await run(m, ['Second 24H', 'Third 24H']);
    expect(m.tx.labReport.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { unprintedGroups: ['Second 24H', 'Third 24H'] },
    });
    const line = historyCalls(m).find(([a]) =>
      a.data.notes.includes('Result groups on the printed report changed'),
    );
    expect(line?.[0].data.action).toBe(PROVISIONAL_VERSION_UPDATED_ACTION);
    expect(line?.[0].data.notes).toContain('"Third 24H" unticked');
    expect(line?.[0].data.notes).not.toContain('"Second 24H" unticked');
  });

  it('writes nothing about the groups when the list is omitted or unchanged', async () => {
    const m = buildSave({
      ...base,
      groups: [{ id: P1, groupName: 'First 24H' }],
      unprintedGroups: ['Second 24H'],
    });
    await run(m);
    await run(m, ['Second 24H']);
    expect(m.tx.labReport.update).not.toHaveBeenCalled();
  });

  it('refuses a correction that would leave no value in a printed group, and keeps nothing', async () => {
    const m = buildSave({
      ...base,
      groups: [{ id: P1, groupName: 'First 24H' }],
      unprintedGroups: ['First 24H'],
    });
    await expect(run(m)).rejects.toBeInstanceOf(
      LabReportNoValueInPrintedGroupException,
    );
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('accepts it when the value is in a group that still prints', async () => {
    const m = buildSave({
      ...base,
      groups: [{ id: P1, groupName: 'First 24H' }],
      unprintedGroups: ['Second 24H'],
    });
    await expect(run(m)).resolves.toBeDefined();
  });

  describe("a screen saves only its own tick changes (Finding 1: a colleague's untick must not be reverted)", () => {
    const runDelta = (
      m: ReturnType<typeof buildSave>,
      change: { untickGroups?: string[]; tickGroups?: string[] },
    ) =>
      m.service.upsertResultValues(
        'r1',
        T,
        B,
        { values: [{ resultParamId: P1, observed1: '12.0' }], ...change },
        ACTOR,
        {
          canChangeAbnormalStyle: false,
          provisionalCorrection: m.correction,
        },
      );
    const stored = (unprintedGroups: string[]) =>
      buildSave({
        ...base,
        groups: [{ id: P1, groupName: 'First 24H' }],
        unprintedGroups,
      });

    it("adds an untick to what is stored now, keeping the colleague's untick that this screen never saw", async () => {
      // This screen loaded with nothing unticked; a colleague has since unticked "Second 24H"; this screen unticks "Third 24H".
      const m = stored(['Second 24H']);
      await runDelta(m, { untickGroups: ['Third 24H'] });
      expect(m.tx.labReport.update).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { unprintedGroups: ['Second 24H', 'Third 24H'] },
      });
    });

    it("a screen that changed no tick (sent no tick field) leaves the colleague's untick alone", async () => {
      const m = stored(['Second 24H']);
      await m.service.upsertResultValues(
        'r1',
        T,
        B,
        { values: [{ resultParamId: P1, observed1: '12.0' }] },
        ACTOR,
        { canChangeAbnormalStyle: false, provisionalCorrection: m.correction },
      );
      expect(m.tx.labReport.update).not.toHaveBeenCalled();
    });

    it('removes a tick the screen ticked again, and leaves the others', async () => {
      const m = stored(['Second 24H', 'Third 24H']);
      await runDelta(m, { tickGroups: ['Second 24H'] });
      expect(m.tx.labReport.update).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { unprintedGroups: ['Third 24H'] },
      });
    });

    it('does nothing when the change is already stored (the colleague did the same)', async () => {
      const m = stored(['Second 24H']);
      await runDelta(m, { untickGroups: ['Second 24H'] });
      await runDelta(m, { tickGroups: ['Never unticked'] });
      expect(m.tx.labReport.update).not.toHaveBeenCalled();
    });

    it('a name in both lists ends up unticked (ticks are removed first, then unticks are added)', async () => {
      const m = stored([]);
      await runDelta(m, { tickGroups: ['A'], untickGroups: ['A'] });
      expect(m.tx.labReport.update).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { unprintedGroups: ['A'] },
      });
    });

    it('the changes apply on top of a whole list when an older client sends both', async () => {
      const m = stored(['Old']);
      await m.service.upsertResultValues(
        'r1',
        T,
        B,
        {
          values: [{ resultParamId: P1, observed1: '12.0' }],
          unprintedGroups: ['X', 'Y'],
          tickGroups: ['Y'],
          untickGroups: ['Z'],
        },
        ACTOR,
        { canChangeAbnormalStyle: false, provisionalCorrection: m.correction },
      );
      expect(m.tx.labReport.update).toHaveBeenCalledWith({
        where: { id: 'r1' },
        data: { unprintedGroups: ['X', 'Z'] },
      });
    });

    it('writes a correction audit line naming only what this screen changed', async () => {
      const m = stored(['Second 24H']);
      await runDelta(m, { untickGroups: ['Third 24H'] });
      const line = historyCalls(m).find(([a]) =>
        a.data.notes.includes('Result groups on the printed report changed'),
      );
      expect(line?.[0].data.notes).toContain('"Third 24H" unticked');
      expect(line?.[0].data.notes).not.toContain('"Second 24H"');
    });

    it('the value rule uses the merged choice: unticking the only group with a value is refused', async () => {
      const m = stored([]);
      await expect(
        runDelta(m, { untickGroups: ['First 24H'] }),
      ).rejects.toBeInstanceOf(LabReportNoValueInPrintedGroupException);
      // (the tick write is inside the transaction, so the real database undoes it; nothing is audited)
      expect(m.labReportHistory.create).not.toHaveBeenCalled();
    });
  });
});
