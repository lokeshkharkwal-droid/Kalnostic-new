import { LabReportService } from './lab-report.service';
import { LabReportGroupNotCheckedException } from './exceptions/lab-report.exceptions';
import type { UpsertResultValuesDto } from './dto/upsert-result-values.dto';

/**
 * The Check box (CR-04 v4.0, change of 2026-12-21): a group that is not checked is locked. A save that would change one of its
 * values, or Clear Results on it, is refused with 409 LAB_REPORT_GROUP_NOT_CHECKED and nothing is written. The rule itself is tested in
 * utils/group-selection.util.spec.ts; here the service is driven with an unchecked group.
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';

const PARAMS = [
  {
    id: P1,
    parameterName: 'Growth 24h',
    groupName: 'First 24H',
    parameterType: 'MEASURED',
  },
  {
    id: P2,
    parameterName: 'Colonies 48h',
    groupName: 'Second 24H',
    parameterType: 'MEASURED',
  },
  {
    id: P3,
    parameterName: 'Total',
    groupName: 'Second 24H',
    parameterType: 'CALCULATED',
  },
];

function build(unchecked: string[], stored: Array<Record<string, unknown>>) {
  const labReportResultValue = {
    findMany: jest.fn().mockResolvedValue(stored),
    update: jest.fn().mockResolvedValue({}),
    upsert: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    createMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const labReportHistory = { create: jest.fn().mockResolvedValue({}) };
  const reportRow = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status: 'SAVED',
    unprintedGroups: unchecked,
    validatedAt: null,
  };
  const labReportFindFirst = jest.fn(
    ({ where }: { where?: { orderItem?: unknown } }) =>
      Promise.resolve(where?.orderItem ? null : reportRow),
  );
  const labReportUpdate = jest.fn().mockResolvedValue({});
  const tx = {
    labReportResultValue,
    labReportHistory,
    labAdapter: { findMany: jest.fn().mockResolvedValue([]) },
    labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    labReport: { findFirst: labReportFindFirst, update: labReportUpdate },
  };
  const prisma = {
    labReport: { findFirst: labReportFindFirst },
    orderSampleTest: { findFirst: jest.fn().mockResolvedValue({ id: 's' }) },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    labReportResultValue: { findMany: jest.fn().mockResolvedValue([]) },
    labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
    withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  deps[7] = { getLocale: jest.fn().mockResolvedValue({ timezone: 'UTC' }) };
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.getResultParams = jest.fn().mockResolvedValue(PARAMS);
  internals.recomputeCalculatedValues = jest.fn().mockResolvedValue(undefined);
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  return { service, labReportResultValue, labReportUpdate };
}

const stored = (resultParamId: string, observed1: string) => ({
  resultParamId,
  observed1,
  observed2: null,
  source: 'MANUAL',
  unit: null,
  enteredBy: ACTOR,
  enteredAt: new Date('2026-12-20T10:00:00Z'),
  updatedAt: new Date('2026-12-20T10:00:00Z'),
  deletedAt: null,
});

const save = (
  m: ReturnType<typeof build>,
  dto: Partial<UpsertResultValuesDto> & {
    values: UpsertResultValuesDto['values'];
  },
) =>
  m.service.upsertResultValues('r1', T, B, dto as UpsertResultValuesDto, ACTOR);

describe('upsertResultValues — an unchecked group is locked', () => {
  it('refuses a changed value in an unchecked group (409) and writes nothing', async () => {
    const m = build(['First 24H'], [stored(P1, '5')]);
    const err = await save(m, {
      values: [{ resultParamId: P1, observed1: '6' }],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LabReportGroupNotCheckedException);
    expect(
      (err as { getResponse(): { error: { code: string } } }).getResponse()
        .error.code,
    ).toBe('LAB_REPORT_GROUP_NOT_CHECKED');
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
    expect(m.labReportResultValue.update).not.toHaveBeenCalled();
  });

  it('accepts the same value once the group is checked again in the same save (checking is applied first)', async () => {
    const m = build(['First 24H'], [stored(P1, '5')]);
    await save(m, {
      values: [{ resultParamId: P1, observed1: '6' }],
      tickGroups: ['First 24H'],
    });
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
  });

  it('accepts a row of an unchecked group that is sent unchanged, and a change in a checked group', async () => {
    const m = build(['First 24H'], [stored(P1, '5'), stored(P2, '7')]);
    await save(m, {
      values: [
        { resultParamId: P1, observed1: '5' },
        { resultParamId: P2, observed1: '8' },
      ],
    });
    expect(m.labReportResultValue.upsert).toHaveBeenCalled();
  });

  it('a calculated value that moves in an unchecked group is not refused (the system computes it)', async () => {
    const m = build(['Second 24H'], [stored(P3, '1')]);
    await save(m, {
      values: [{ resultParamId: P3, observed1: '2' }],
    });
    expect(m.labReportResultValue.upsert).toHaveBeenCalled();
  });

  it('typing in a group and unchecking it in the same save works: the value is kept, then the group is locked', async () => {
    const m = build([], [stored(P1, '5')]);
    await save(m, {
      values: [{ resultParamId: P1, observed1: '6' }],
      untickGroups: ['First 24H'],
    });
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
    // The choice is stored and the typed value is not refused (the save goes through).
    expect(m.labReportUpdate).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { unprintedGroups: ['First 24H'] },
    });
  });

  it('checked, edited and unchecked again before saving (tick and untick of the same group) is kept, and the group ends unchecked', async () => {
    // The group was unchecked when the screen loaded; the technician checked it to edit it and unchecked it again, so the screen
    // sends both lists. The edit goes through, nothing about the stored choice changes.
    const m = build(['First 24H'], [stored(P1, '5')]);
    await save(m, {
      values: [{ resultParamId: P1, observed1: '6' }],
      tickGroups: ['First 24H'],
      untickGroups: ['First 24H'],
    });
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
    expect(m.labReportUpdate).not.toHaveBeenCalled(); // still unchecked: no change to store
  });

  it('only the group the save checks is opened: a second unchecked group in the same save stays locked', async () => {
    const m = build(['First 24H', 'Second 24H'], [stored(P1, '5'), stored(P2, '7')]);
    const err = await save(m, {
      values: [
        { resultParamId: P1, observed1: '6' },
        { resultParamId: P2, observed1: '8' },
      ],
      tickGroups: ['First 24H'],
      untickGroups: ['First 24H'],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LabReportGroupNotCheckedException);
    expect(
      (err as { getResponse(): { error: { message: string } } }).getResponse()
        .error.message,
    ).toContain('Second 24H');
    expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  });

  it('a screen that went stale (sends no check) is still refused when the group was unchecked meanwhile', async () => {
    const m = build(['First 24H'], [stored(P1, '5')]);
    await expect(
      save(m, { values: [{ resultParamId: P1, observed1: '6' }] }),
    ).rejects.toBeInstanceOf(LabReportGroupNotCheckedException);
  });
});

describe('clearGroupResults — an unchecked group is locked', () => {
  it('refuses Clear Results on an unchecked group and writes nothing', async () => {
    const m = build(['Second 24H'], [stored(P2, '7')]);
    await expect(
      m.service.clearGroupResults(
        'r1',
        T,
        B,
        { groupName: 'Second 24H' },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(LabReportGroupNotCheckedException);
    expect(m.labReportResultValue.updateMany).not.toHaveBeenCalled();
    expect(m.labReportResultValue.createMany).not.toHaveBeenCalled();
  });

  it('clears a checked group as before', async () => {
    const m = build(['First 24H'], [stored(P2, '7')]);
    await m.service.clearGroupResults(
      'r1',
      T,
      B,
      { groupName: 'Second 24H' },
      ACTOR,
    );
    expect(m.labReportResultValue.updateMany).toHaveBeenCalledTimes(1);
  });
});
