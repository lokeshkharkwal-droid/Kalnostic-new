import { LabTest } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';
import {
  LabTestListView,
  LabTestVersionEntry,
} from './entities/lab-test.entity';
import { LabTestService } from './lab-test.service';
import { sampleMasterStub } from '../sample-master/sample-master.stub';

/**
 * The Master Data listing's Version Control tab showed a raw `Person.id` in
 * "Modified By": `versionHistory` stores the actor's person id, and the
 * VERSION_CONTROL projection passed it through unchanged. The row's
 * `modifiedBy` and every `versionHistory[]` entry's `modifiedBy`/`approvedBy`
 * are now resolved to the person's name (one batched lookup per page). An id
 * with no person, or a person with a blank name, becomes null ("—" in the
 * grid). The stored history is not changed.
 */
describe('LabTestService list views — VERSION_CONTROL shows names', () => {
  const ALICE = '11111111-1111-4111-8111-111111111111';
  const BOB = '22222222-2222-4222-8222-222222222222';
  const CAROL = '33333333-3333-4333-8333-333333333333';
  const BLANK = '44444444-4444-4444-8444-444444444444';
  const GONE = '99999999-9999-4999-8999-999999999999';

  const prisma = { person: { findMany: jest.fn() } };
  const service = new LabTestService(
    prisma as unknown as PrismaService,
    {} as MasterDataService,
    {} as never,
    {} as never,
    {} as never,
    sampleMasterStub(),
  );
  const project = (tests: LabTest[]) =>
    (
      service as unknown as {
        projectListRows: (
          v: LabTestListView,
          tenantId: string,
          tests: LabTest[],
        ) => Promise<Array<Record<string, unknown>>>;
      }
    ).projectListRows(LabTestListView.VERSION_CONTROL, 't1', tests);

  const entry = (
    version: number,
    modifiedBy: string | null,
    effectiveTo: string | null,
    approvedBy: string | null = null,
  ): LabTestVersionEntry => ({
    version,
    effectiveFrom: `2026-12-0${version}`,
    effectiveTo,
    modifiedBy,
    approvedBy,
  });

  const test = (id: string, history: unknown): LabTest =>
    ({ id, testName: `Test ${id}`, versionHistory: history }) as LabTest;

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.person.findMany.mockResolvedValue([
      { id: ALICE, firstName: 'Local', middleName: null, lastName: 'Admin' },
      { id: BOB, firstName: 'Shivanshu', middleName: '', lastName: 'rawat' },
      { id: CAROL, firstName: 'Meera', middleName: 'K', lastName: 'Kapoor' },
      { id: BLANK, firstName: '  ', middleName: null, lastName: null },
    ]);
  });

  it('shows the name of whoever made the current version, per test', async () => {
    const rows = await project([
      test('a', [entry(1, ALICE, null)]),
      test('b', [entry(1, BOB, null)]),
    ]);
    expect(rows.map((r) => [r.id, r.modifiedBy])).toEqual([
      ['a', 'Local Admin'],
      ['b', 'Shivanshu rawat'],
    ]);
  });

  it('names every entry of an old + current history, current = open entry', async () => {
    const [row] = await project([
      test('multi', [
        entry(1, ALICE, '2026-12-01'),
        entry(2, BOB, '2026-12-02', CAROL),
        entry(3, CAROL, null),
      ]),
    ]);
    expect(row?.currentVersion).toBe(3);
    expect(row?.effectiveFrom).toBe('2026-12-03');
    expect(row?.modifiedBy).toBe('Meera K Kapoor');
    expect(row?.versionHistory).toEqual([
      entry(1, 'Local Admin', '2026-12-01'),
      entry(2, 'Shivanshu rawat', '2026-12-02', 'Meera K Kapoor'),
      entry(3, 'Meera K Kapoor', null),
    ]);
  });

  it('gives null (never the id) for a null, unknown or blank-named person', async () => {
    const rows = await project([
      test('none', [entry(1, null, null)]),
      test('gone', [entry(1, GONE, null, GONE)]),
      test('blank', [entry(1, BLANK, null)]),
    ]);
    expect(rows.map((r) => r.modifiedBy)).toEqual([null, null, null]);
    const gone = rows[1]?.versionHistory as LabTestVersionEntry[];
    expect(gone[0]).toMatchObject({ modifiedBy: null, approvedBy: null });
    expect(JSON.stringify(rows)).not.toContain(GONE);
    expect(JSON.stringify(rows)).not.toContain(BLANK);
  });

  it('keeps a test with no history as an empty, unnamed row', async () => {
    const rows = await project([test('empty', []), test('bad', null)]);
    expect(rows).toEqual([
      {
        id: 'empty',
        testName: 'Test empty',
        currentVersion: null,
        effectiveFrom: null,
        modifiedBy: null,
        versionHistory: [],
      },
      {
        id: 'bad',
        testName: 'Test bad',
        currentVersion: null,
        effectiveFrom: null,
        modifiedBy: null,
        versionHistory: [],
      },
    ]);
  });

  it('looks people up once per page, with each id only once', async () => {
    await project([
      test('a', [entry(1, ALICE, '2026-12-01'), entry(2, BOB, null, ALICE)]),
      test('b', [entry(1, BOB, null)]),
      test('c', [entry(1, null, null)]),
    ]);
    expect(prisma.person.findMany).toHaveBeenCalledTimes(1);
    const [[arg]] = prisma.person.findMany.mock.calls as [
      [{ where: { id: { in: string[] } } }],
    ];
    expect([...arg.where.id.in].sort()).toEqual([ALICE, BOB].sort());
  });

  it('skips the lookup when no entry names anyone', async () => {
    const rows = await project([test('a', [entry(1, null, null)])]);
    expect(prisma.person.findMany).not.toHaveBeenCalled();
    expect(rows[0]?.modifiedBy).toBeNull();
  });

  it('does not change the stored history it read', async () => {
    const stored = [entry(1, ALICE, '2026-12-01'), entry(2, BOB, null)];
    const snapshot: unknown = JSON.parse(JSON.stringify(stored));
    await project([test('a', stored)]);
    expect(stored).toEqual(snapshot);
  });
});
