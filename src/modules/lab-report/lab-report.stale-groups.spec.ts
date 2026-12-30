import { LabReportService } from './lab-report.service';
import {
  LabReportGroupRenamedException,
  LabReportStaleGroupSelectionException,
} from './exceptions/lab-report.exceptions';

/**
 * CR-04 v4.0 group tick box, option C: a tick stored by group NAME that matches no group any more (renamed or removed in Master
 * Data) must be caught before the group it was meant to hide prints again. The pure rule is tested in
 * utils/group-selection.util.spec.ts; here the service reads the report, its test's parameters and the frozen print looks.
 */
const T = 't1';
const ID = 'r1';

/** The text the client receives: `{ success, error: { code, message } }` is the exception's response body. */
const messageOf = (e: unknown): string =>
  (e as { getResponse(): { error: { message: string } } }).getResponse().error
    .message;

/** A valid version-1 print snapshot with the given frozen group name. */
const frozen = (group: string) => ({
  v: 1,
  o1: { style: null, label: null, abnormal: false },
  o2: { style: null, label: null, abnormal: false },
  name: 'x',
  group,
  order: 1,
  type: 'QUANTITATIVE',
  note: null,
});

function build(opts: {
  ticks: string[];
  params: Array<{ id: string; groupName: string | null }>;
  readings?: Array<{
    resultParamId: string;
    printSnapshot: unknown;
    id?: string;
    observed1?: string;
  }>;
}) {
  const db = {
    labReport: {
      findFirst: jest.fn().mockResolvedValue({
        unprintedGroups: opts.ticks,
        labTestId: 'lt1',
        orderItemId: 'oi1',
      }),
    },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue(opts.params) },
    labReportResultValue: {
      findMany: jest.fn(({ where }: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          where.id
            ? (opts.readings ?? [])
                .filter((r) => where.id!.in.includes(r.id ?? ''))
                .map((r) => ({ observed1: '9', ...r }))
            : (opts.readings ?? []),
        ),
      ),
    },
    branchLabPanelTest: { findMany: jest.fn() },
    branchLabTest: { findMany: jest.fn() },
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = db;
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const s = service as unknown as {
    assertNoStaleGroupSelection(
      d: unknown,
      t: string,
      id: string,
    ): Promise<void>;
    staleGroupSelectionsOf(
      d: unknown,
      t: string,
      id: string,
    ): Promise<string[]>;
    assertNoGroupRenamedSinceReleased(
      d: unknown,
      t: string,
      id: string,
      changed: string[],
      before: unknown[],
      overridden: Set<string>,
    ): Promise<Map<string, string>>;
  };
  return { db, s };
}

describe('assertNoStaleGroupSelection (Submit, Validate, Update Results)', () => {
  it('passes when no group is unticked, and reads nothing but the report', async () => {
    const { db, s } = build({
      ticks: [],
      params: [{ id: 'p1', groupName: 'A' }],
    });
    await expect(
      s.assertNoStaleGroupSelection(db, T, ID),
    ).resolves.toBeUndefined();
    expect(db.labTestResultParam.findMany).not.toHaveBeenCalled();
    expect(db.labReportResultValue.findMany).not.toHaveBeenCalled();
  });

  it('passes when the unticked group still exists', async () => {
    const { db, s } = build({
      ticks: ['Second 24H'],
      params: [
        { id: 'p1', groupName: 'First 24H' },
        { id: 'p2', groupName: 'Second 24H' },
      ],
    });
    await expect(
      s.assertNoStaleGroupSelection(db, T, ID),
    ).resolves.toBeUndefined();
  });

  it('refuses a group renamed in Master Data, naming it, with a readable message', async () => {
    const { db, s } = build({
      ticks: ['Second 24H'],
      params: [
        { id: 'p1', groupName: 'First 24H' },
        { id: 'p2', groupName: '48 Hour' },
      ],
    });
    const err = await s
      .assertNoStaleGroupSelection(db, T, ID)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LabReportStaleGroupSelectionException);
    expect(messageOf(err)).toContain('"Second 24H"');
    expect(messageOf(err)).toMatch(/renamed or removed/);
    expect((err as { getStatus(): number }).getStatus()).toBe(409);
  });

  it('refuses a group whose parameters were all removed', async () => {
    const { db, s } = build({
      ticks: ['Gone'],
      params: [{ id: 'p1', groupName: 'First 24H' }],
    });
    await expect(
      s.assertNoStaleGroupSelection(db, T, ID),
    ).rejects.toBeInstanceOf(LabReportStaleGroupSelectionException);
  });

  it('a rename made AFTER Validate is fine: the frozen name still matches the tick', async () => {
    const { db, s } = build({
      ticks: ['Second 24H'],
      params: [{ id: 'p2', groupName: '48 Hour' }],
      readings: [{ resultParamId: 'p2', printSnapshot: frozen('Second 24H') }],
    });
    await expect(s.staleGroupSelectionsOf(db, T, ID)).resolves.toEqual([]);
  });

  it('a reading with no frozen look uses the live name (a reopened report)', async () => {
    const { db, s } = build({
      ticks: ['Second 24H'],
      params: [{ id: 'p2', groupName: '48 Hour' }],
      readings: [{ resultParamId: 'p2', printSnapshot: null }],
    });
    await expect(s.staleGroupSelectionsOf(db, T, ID)).resolves.toEqual([
      'Second 24H',
    ]);
  });

  it('an unreadable frozen look is ignored (the live name decides)', async () => {
    const { db, s } = build({
      ticks: ['Second 24H'],
      params: [{ id: 'p2', groupName: 'Second 24H' }],
      readings: [
        { resultParamId: 'p2', printSnapshot: { v: 99, group: 'Other' } },
      ],
    });
    await expect(s.staleGroupSelectionsOf(db, T, ID)).resolves.toEqual([]);
  });

  it('answers empty for a report that does not exist', async () => {
    const { db, s } = build({ ticks: ['A'], params: [] });
    db.labReport.findFirst.mockResolvedValue(null);
    await expect(s.staleGroupSelectionsOf(db, T, ID)).resolves.toEqual([]);
  });

  it('lists at most three names in the message', async () => {
    const { db, s } = build({
      ticks: ['A', 'B', 'C', 'D', 'E'],
      params: [{ id: 'p1', groupName: 'Other' }],
    });
    const err = (await s
      .assertNoStaleGroupSelection(db, T, ID)
      .catch((e: unknown) => e)) as Error;
    expect(messageOf(err)).toContain('and 2 more');
  });
});

describe('assertNoGroupRenamedSinceReleased (Update Results)', () => {
  it('refuses to freeze a changed reading under a new group name', async () => {
    const { db, s } = build({
      ticks: [],
      params: [{ id: 'p2', groupName: '48 Hour' }],
      readings: [
        {
          id: 'v2',
          resultParamId: 'p2',
          observed1: '9',
          printSnapshot: frozen('Second 24H'),
        },
      ],
    });
    const err = await s
      .assertNoGroupRenamedSinceReleased(db, T, ID, ['v2'], [], new Set())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LabReportGroupRenamedException);
    expect(messageOf(err)).toContain('"Second 24H" to "48 Hour"');
    expect((err as { getStatus(): number }).getStatus()).toBe(409);
  });

  it('allows it when the changed reading sits in an unchanged group', async () => {
    const { db, s } = build({
      ticks: [],
      params: [
        { id: 'p1', groupName: 'First 24H' },
        { id: 'p2', groupName: '48 Hour' },
      ],
      readings: [
        { id: 'v1', resultParamId: 'p1', printSnapshot: frozen('First 24H') },
        { id: 'v2', resultParamId: 'p2', printSnapshot: frozen('Second 24H') },
      ],
    });
    // Only p1 changed: the renamed group of p2 is not re-frozen, so nothing prints under two names.
    await expect(
      s.assertNoGroupRenamedSinceReleased(db, T, ID, ['v1'], [], new Set()),
    ).resolves.toEqual(new Map());
  });

  it('does nothing when no reading changed, and reads nothing', async () => {
    const { db, s } = build({ ticks: [], params: [] });
    await expect(
      s.assertNoGroupRenamedSinceReleased(db, T, ID, [], [], new Set()),
    ).resolves.toEqual(new Map());
    expect(db.labReport.findFirst).not.toHaveBeenCalled();
  });

  it('allows a changed reading that had no frozen look (a new value)', async () => {
    const { db, s } = build({
      ticks: [],
      params: [{ id: 'p2', groupName: '48 Hour' }],
      readings: [{ id: 'v2', resultParamId: 'p2', printSnapshot: null }],
    });
    await expect(
      s.assertNoGroupRenamedSinceReleased(db, T, ID, ['v2'], [], new Set()),
    ).resolves.toEqual(new Map());
  });
});

describe('assertNoGroupRenamedSinceReleased: a first value in a renamed group (D-06)', () => {
  const renamed = () =>
    build({
      ticks: ['Second 24H'],
      params: [
        { id: 'p0', groupName: 'First 24H' },
        { id: 'p1', groupName: '48 Hour' },
        { id: 'p2', groupName: '48 Hour' },
      ],
      readings: [
        { id: 'v0', resultParamId: 'p0', printSnapshot: frozen('First 24H') },
        { id: 'v1', resultParamId: 'p1', printSnapshot: frozen('Second 24H') },
        { id: 'v2', resultParamId: 'p2', printSnapshot: null },
      ],
    });

  it('refuses it, naming the rename', async () => {
    const { db, s } = renamed();
    (db.labReportResultValue.findMany as jest.Mock).mockImplementation(
      (args: { where: { id?: unknown } }) =>
        Promise.resolve(
          args.where.id
            ? [{ id: 'v2', resultParamId: 'p2', observed1: '9' }]
            : [
                { resultParamId: 'p0', printSnapshot: frozen('First 24H') },
                { resultParamId: 'p1', printSnapshot: frozen('Second 24H') },
                { resultParamId: 'p2', printSnapshot: null },
              ],
        ),
    );
    const err = await s
      .assertNoGroupRenamedSinceReleased(db, T, ID, ['v2'], [], new Set())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LabReportGroupRenamedException);
    expect(messageOf(err)).toContain('"Second 24H" to "48 Hour"');
  });
});
