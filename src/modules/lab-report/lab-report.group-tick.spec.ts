import { LabReportService, RESULTS_CLEARED_ACTION } from './lab-report.service';
import {
  LabReportGroupNotFoundException,
  LabReportNoValueInPrintedGroupException,
  LabReportResultsNotEditableException,
  LabReportResultsRequiredException,
} from './exceptions/lab-report.exceptions';

/**
 * CR-04 v4.0 group tick box: Clear Results (`clearGroupResults`) and the Save / Submit rule that a value must sit in a group that
 * prints (`requireAtLeastOneResultValue`). The print rule itself is tested in utils/group-selection.util.spec.ts.
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const P1 = 'p1';
const P2 = 'p2';
const P3 = 'p3';

const PARAMS = [
  { id: P1, parameterName: 'Growth 24h', groupName: 'First 24H' },
  { id: P2, parameterName: 'Colonies 48h', groupName: 'Second 24H' },
  { id: P3, parameterName: 'Organism 48h', groupName: 'Second 24H' },
];

function build(
  opts: {
    status?: string;
    stored?: Array<{
      resultParamId: string;
      observed1: string | null;
      observed2?: string | null;
    }>;
  } = {},
) {
  const status = opts.status ?? 'SAVED';
  const row = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status,
  };
  const labReportHistory = { create: jest.fn().mockResolvedValue({}) };
  const labReportResultValue = {
    findMany: jest.fn().mockResolvedValue(opts.stored ?? []),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    createMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const tx = {
    labReportHistory,
    labReportResultValue,
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    labReport: {
      findFirst: jest.fn(({ where }: { where?: { orderItem?: unknown } }) =>
        Promise.resolve(where?.orderItem ? null : row),
      ),
    },
  };
  const prisma = {
    labReport: {
      findFirst: jest.fn(({ where }: { where?: { orderItem?: unknown } }) =>
        Promise.resolve(
          where?.orderItem ? null : { ...row, unprintedGroups: [] },
        ),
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
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.getResultParams = jest.fn().mockResolvedValue(PARAMS);
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  return { service, tx, labReportHistory, labReportResultValue };
}

const notes = (m: { labReportHistory: { create: jest.Mock } }) =>
  (
    m.labReportHistory.create.mock.calls as Array<
      [{ data: { action: string; notes: string } }]
    >
  ).map(([a]) => a.data);

describe('clearGroupResults (Clear Results)', () => {
  it('empties every parameter of the group and nothing outside it', async () => {
    const m = build({
      stored: [
        { resultParamId: P2, observed1: '12', observed2: null },
        { resultParamId: P3, observed1: 'E. coli', observed2: null },
      ],
    });
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'Second 24H' },
      ACTOR,
    );
    const call = m.labReportResultValue.updateMany.mock.calls[0] as [
      {
        where: { resultParamId: { in: string[] } };
        data: Record<string, unknown>;
      },
    ];
    expect(call[0].where.resultParamId.in).toEqual([P2, P3]);
    expect(call[0].data).toMatchObject({ observed1: '', observed2: '' });
    expect(m.labReportResultValue.createMany).not.toHaveBeenCalled();
  });

  it('writes an explicit empty row for a parameter that had none, so its default value does not return', async () => {
    const m = build({ stored: [{ resultParamId: P2, observed1: '12' }] });
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'Second 24H' },
      ACTOR,
    );
    const created = (
      m.labReportResultValue.createMany.mock.calls[0] as [
        { data: Array<{ resultParamId: string; observed1: string }> },
      ]
    )[0].data;
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ resultParamId: P3, observed1: '' });
  });

  it('logs each cleared value with what it was, as RESULTS_CLEARED', async () => {
    const m = build({
      stored: [
        { resultParamId: P2, observed1: '12', observed2: null },
        { resultParamId: P3, observed1: '', observed2: null },
      ],
    });
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'Second 24H' },
      ACTOR,
    );
    const lines = notes(m);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.action).toBe(RESULTS_CLEARED_ACTION);
    expect(lines[0]!.notes).toBe(
      'Cleared "Colonies 48h" in group "Second 24H": 12 -> (empty)',
    );
  });

  it('logs one line even when the group held nothing', async () => {
    const m = build();
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'First 24H' },
      ACTOR,
    );
    expect(notes(m)[0]!.notes).toBe(
      'Cleared group "First 24H": it had no values',
    );
  });

  it('writes no audit line when a second Clear finds the group already empty (nothing changed)', async () => {
    const m = build({
      stored: [
        { resultParamId: P2, observed1: '', observed2: '' },
        { resultParamId: P3, observed1: '', observed2: null },
      ],
    });
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'Second 24H' },
      ACTOR,
    );
    expect(notes(m)).toHaveLength(0);
    expect(m.labReportResultValue.createMany).not.toHaveBeenCalled();
  });

  it('still logs the clear when a parameter had no stored row yet (a default value is removed)', async () => {
    const m = build({
      stored: [{ resultParamId: P2, observed1: '', observed2: '' }],
    });
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'Second 24H' },
      ACTOR,
    );
    expect(notes(m)).toHaveLength(1);
  });

  it('refuses a group the test does not have, and writes nothing', async () => {
    const m = build();
    await expect(
      m.service.clearGroupResults('r1', T, B, { groupName: 'Nope' }, ACTOR),
    ).rejects.toBeInstanceOf(LabReportGroupNotFoundException);
    expect(m.labReportResultValue.updateMany).not.toHaveBeenCalled();
  });

  it.each(['VALIDATION_PENDING', 'RESULT_DONE', 'PROVISIONAL', 'APPROVED'])(
    'refuses once the values are locked (%s)',
    async (status) => {
      const m = build({ status });
      await expect(
        m.service.clearGroupResults(
          'r1',
          T,
          B,
          { groupName: 'First 24H' },
          ACTOR,
        ),
      ).rejects.toBeInstanceOf(LabReportResultsNotEditableException);
      expect(m.labReportResultValue.updateMany).not.toHaveBeenCalled();
    },
  );
});

describe('Save / Submit need a value in a group that prints', () => {
  const run = (
    stored: Array<{
      resultParamId: string;
      observed1: string | null;
      observed2?: string | null;
    }>,
    unprinted: string[],
    attachment: boolean,
  ) => {
    const prisma = {
      labReportResultValue: { findMany: jest.fn().mockResolvedValue(stored) },
      labTestResultParam: {
        findMany: jest.fn().mockResolvedValue(
          PARAMS.filter((p) =>
            stored.some((s) => s.resultParamId === p.id),
          ).map((p) => ({
            id: p.id,
            groupName: p.groupName,
          })),
        ),
      },
      labReport: {
        findFirst: jest.fn().mockResolvedValue({ unprintedGroups: unprinted }),
      },
      labReportAttachment: {
        findFirst: jest
          .fn()
          .mockResolvedValue(attachment ? { id: 'a1' } : null),
      },
    };
    const deps = Array(11).fill(undefined) as unknown[];
    deps[0] = prisma;
    const service = new LabReportService(
      ...(deps as ConstructorParameters<typeof LabReportService>),
    );
    return (
      service as unknown as {
        requireAtLeastOneResultValue(
          id: string,
          tenantId: string,
        ): Promise<void>;
      }
    ).requireAtLeastOneResultValue('r1', T);
  };

  it('passes with a value in a ticked group', async () => {
    await expect(
      run([{ resultParamId: P1, observed1: 'x' }], ['Second 24H'], false),
    ).resolves.toBeUndefined();
  });

  it('is refused when the only value is in an unticked group', async () => {
    await expect(
      run([{ resultParamId: P1, observed1: 'x' }], ['First 24H'], false),
    ).rejects.toBeInstanceOf(LabReportNoValueInPrintedGroupException);
  });

  it('a value typed only in Observed 2 counts, exactly as the print counts it', async () => {
    await expect(
      run(
        [{ resultParamId: P1, observed1: '', observed2: 'x' }],
        ['Second 24H'],
        false,
      ),
    ).resolves.toBeUndefined();
    await expect(
      run([{ resultParamId: P1, observed1: null, observed2: '7' }], [], false),
    ).resolves.toBeUndefined();
  });

  it('an Observed 2 value in an unticked group does not make the report ready', async () => {
    await expect(
      run(
        [{ resultParamId: P1, observed1: '', observed2: 'x' }],
        ['First 24H'],
        false,
      ),
    ).rejects.toBeInstanceOf(LabReportNoValueInPrintedGroupException);
  });

  it('a reading of only spaces in either field is still not a result', async () => {
    await expect(
      run([{ resultParamId: P1, observed1: '  ', observed2: '\t' }], [], false),
    ).rejects.toBeInstanceOf(LabReportResultsRequiredException);
  });

  it('an uploaded file still makes the report ready', async () => {
    await expect(
      run([{ resultParamId: P1, observed1: 'x' }], ['First 24H'], true),
    ).resolves.toBeUndefined();
  });

  it('keeps the old message for a report with no value at all', async () => {
    await expect(run([], [], false)).rejects.toBeInstanceOf(
      LabReportResultsRequiredException,
    );
  });
});
