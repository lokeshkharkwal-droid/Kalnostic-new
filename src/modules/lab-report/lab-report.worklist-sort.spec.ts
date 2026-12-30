import 'reflect-metadata';
import { LabReportStatus, SampleStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { WorklistBranchScope } from './access/worklist-branch-scope';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import type { WorklistTat } from './entities/lab-report.entity';
import { LabReportService } from './lab-report.service';
import { TatService } from './tat.service';
import {
  WORKLIST_SORT_KEYS,
  type WorklistSortKey,
} from './utils/worklist-sort.util';

/**
 * Sorting the Reporting Worklist (`sortBy` / `sortOrder`): over every matching report before the page
 * is cut, by the value the row shows. Mocked database.
 */
const A = 'branch-A';
const B = 'branch-B';
const day = (n: number) => new Date(`2026-11-0${n}T10:00:00.000Z`);

interface Seed {
  id: string;
  orderCode: string;
  /** Orders are newest first by this day when nothing else separates them. */
  day: number;
  patient: [string, string | null];
  status?: LabReportStatus;
  branchId?: string;
  test?: string;
  /** A panel member: its name comes from its own entry, not the order line. */
  member?: { entryId: string; name: string };
  doctor?: string;
  panel?: string;
  departmentId?: string | null;
  /** The entry of the branch the report was sent to: its department wins, even an empty one. */
  performing?: { departmentId: string | null };
  /** `[branch, barcode, status, sent by]` */
  samples?: Array<[string, string | null, SampleStatus, string?]>;
  tat?: { net: number; max: number };
}

const SEEDS: Seed[] = [
  {
    id: 'r1',
    orderCode: 'ORD-2',
    day: 1,
    patient: ['ravi', 'Zed'],
    status: LabReportStatus.APPROVED,
    test: 'Urea',
    doctor: 'Meera',
    panel: 'Zen Labs',
    departmentId: 'd-bio',
    samples: [[A, '200', SampleStatus.ACCEPTED]],
    tat: { net: 50, max: 60 },
  },
  {
    id: 'r2',
    orderCode: 'ORD-10',
    day: 2,
    patient: ['Asha', null],
    status: LabReportStatus.PROVISIONAL,
    member: { entryId: 'm1', name: 'Albumin' },
    departmentId: 'd-haem',
    samples: [[A, '1000', SampleStatus.STORED]],
    tat: { net: 200, max: 60 },
  },
  {
    // sent A -> B: B holds the report; A's own sample is "Sent", B's copy "Accepted"
    id: 'r3',
    orderCode: 'ORD-1',
    day: 3,
    patient: ['Bina', 'Rao'],
    status: LabReportStatus.PENDING,
    branchId: B,
    test: 'CBC',
    doctor: 'Arun',
    panel: 'apex',
    departmentId: 'd-haem',
    performing: { departmentId: null },
    samples: [
      [A, '300', SampleStatus.SENT_INTERNAL],
      [B, '100', SampleStatus.ACCEPTED, A],
    ],
  },
];

function build(seeds: Seed[] = SEEDS) {
  const matchRow = (s: Seed) => ({
    id: s.id,
    createdAt: day(s.day),
    branchId: s.branchId ?? A,
    orderItem: {
      orderId: `o-${s.id}`,
      order: { createdAt: day(s.day) },
    },
  });
  const sortRow = (s: Seed) => ({
    id: s.id,
    status: s.status ?? LabReportStatus.PENDING,
    branchId: s.branchId ?? A,
    departmentId: s.departmentId ?? null,
    labTestId: `lt-${s.id}`,
    memberBranchLabTestId: s.member?.entryId ?? null,
    orderItemId: `oi-${s.id}`,
    // a finished report: its TAT is read from the frozen columns
    approvedAt: day(s.day),
    isNablTat: false,
    tatBand: null,
    tatNetMinutes: s.tat?.net ?? null,
    tatMaxMinutes: s.tat?.max ?? null,
    tatStartAt: null,
    performingEntry: s.performing ?? null,
    orderItem: {
      id: `oi-${s.id}`,
      direct: null,
      order: {
        orderCode: s.orderCode,
        orderDate: day(s.day),
        patient: {
          firstName: s.patient[0],
          middleName: null,
          lastName: s.patient[1],
        },
        referredByDoctor: s.doctor
          ? { firstName: s.doctor, middleName: null, lastName: null }
          : null,
        referralPanel: s.panel ? { name: s.panel } : null,
      },
      branchLabTest: s.test ? { id: `t-${s.id}`, testName: s.test } : null,
      branchLabPanel: s.member ? { id: 'p1', panelName: 'Zzz Panel' } : null,
    },
  });
  const samples = seeds.flatMap((s) =>
    (s.samples ?? []).map(([branchId, barcode, status, sentBy], i) => ({
      id: `s-${s.id}-${i}`,
      branchId,
      barcode,
      status,
      createdAt: day(i + 1),
      sourceTransferId: sentBy ? `tr-${sentBy}` : null,
      orderItemId: `oi-${s.id}`,
      labTestId: `lt-${s.id}`,
    })),
  );
  const names: Record<string, string> = {
    [A]: 'Alpha Lab',
    [B]: 'Beta Lab',
    'd-bio': 'Biochemistry',
    'd-haem': 'Haematology',
  };
  const byId = () =>
    jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
      Promise.resolve(where.id.in.map((id) => ({ id, name: names[id] }))),
    );

  type ReportQuery = {
    where: { id?: { in: string[] } };
    select: Record<string, unknown>;
  };
  const labReportFindMany = jest.fn(({ where, select }: ReportQuery) =>
    Promise.resolve(
      'status' in select
        ? seeds.filter((s) => where.id!.in.includes(s.id)).map(sortRow)
        : seeds.map(matchRow),
    ),
  );
  const prisma = {
    labReport: { findMany: labReportFindMany },
    orderSample: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(samples.filter((s) => where.id.in.includes(s.id))),
      ),
    },
    orderSampleTest: {
      findMany: jest.fn(
        ({ where }: { where: { orderItemId: { in: string[] } } }) =>
          Promise.resolve(
            samples
              .filter((s) => where.orderItemId.in.includes(s.orderItemId))
              .map((s) => ({
                orderItemId: s.orderItemId,
                labTestId: s.labTestId,
                sample: s,
              })),
          ),
      ),
    },
    sampleTransfer: {
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in.map((id) => ({ id, branchId: id.replace('tr-', '') })),
        ),
      ),
    },
    branchLabTest: {
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          seeds
            .filter((s) => s.member && where.id.in.includes(s.member.entryId))
            .map((s) => ({ id: s.member!.entryId, testName: s.member!.name })),
        ),
      ),
    },
    branch: { findMany: byId() },
    department: { findMany: byId() },
  };
  const service = new LabReportService(
    ...(Array(11).fill(undefined) as ConstructorParameters<
      typeof LabReportService
    >),
  );
  Object.assign(service, {
    prisma,
    tatService: new TatService(prisma as never),
  });

  const page = (
    sort?: {
      sortBy: WorklistSortKey;
      dir: 'asc' | 'desc';
      viewerBranchId?: string | null;
    },
    pageNo = 1,
    limit = 25,
    scope: WorklistBranchScope = {
      rules: [{ branchId: A, statuses: 'ALL', senderLinked: true }],
      ownBranchId: A,
    },
  ) =>
    (
      service as unknown as {
        pageWorklistReportIds: (
          ...args: unknown[]
        ) => Promise<{ pageIds: string[]; total: number }>;
      }
    ).pageWorklistReportIds(
      't1',
      scope,
      {},
      pageNo,
      limit,
      sort && { viewerBranchId: A, ...sort },
    );
  return { page, prisma, labReportFindMany };
}

describe('LabReportService - worklist sort', () => {
  it('without a sort the list is newest first and asks for nothing more', async () => {
    const { page, labReportFindMany } = build();
    expect(await page()).toEqual({ pageIds: ['r3', 'r2', 'r1'], total: 3 });
    expect(labReportFindMany).toHaveBeenCalledTimes(1);
  });

  // r1 / r2 / r3, by the value each row shows
  it.each<[WorklistSortKey, string[], string[]]>([
    // ORD-1, ORD-2, ORD-10: by number, not letter by letter
    ['orderCode', ['r3', 'r1', 'r2'], ['r2', 'r1', 'r3']],
    ['orderDate', ['r1', 'r2', 'r3'], ['r3', 'r2', 'r1']],
    ['patientName', ['r2', 'r3', 'r1'], ['r1', 'r3', 'r2']],
    // r2's order has no doctor and no panel: last both ways
    ['referredBy', ['r3', 'r1', 'r2'], ['r1', 'r3', 'r2']],
    ['referralPanel', ['r3', 'r1', 'r2'], ['r1', 'r3', 'r2']],
    // r2 is a panel member: "Albumin", its own name, not "Zzz Panel"
    ['testName', ['r2', 'r3', 'r1'], ['r1', 'r3', 'r2']],
    // Pending, Provisional, Approved: workflow order, not the enum's (Provisional is declared last)
    ['reportStatus', ['r3', 'r2', 'r1'], ['r1', 'r2', 'r3']],
    // r3 is worked with B's entry, which has no department: last both ways
    ['department', ['r1', 'r2', 'r3'], ['r2', 'r1', 'r3']],
    // r2 is overdue by 140 minutes, r1 has 10 left, r3 has no TAT
    ['tat', ['r2', 'r1', 'r3'], ['r1', 'r2', 'r3']],
  ])('sorts by %s', async (sortBy, asc, desc) => {
    const { page } = build();
    expect((await page({ sortBy, dir: 'asc' })).pageIds).toEqual(asc);
    expect((await page({ sortBy, dir: 'desc' })).pageIds).toEqual(desc);
  });

  it("Barcode and Sample Status read the viewer's own sample of a transferred test", async () => {
    const { page } = build();
    // branch A sees r3 as barcode 300 / Sent; branch B sees it as 100 / Accepted
    const ids = async (
      sortBy: WorklistSortKey,
      viewerBranchId: string | null,
    ) => (await page({ sortBy, dir: 'asc', viewerBranchId })).pageIds;
    expect(await ids('barcode', A)).toEqual(['r1', 'r3', 'r2']);
    expect(await ids('barcode', B)).toEqual(['r3', 'r1', 'r2']);
    // Accepted before Stored / Sent in the sample workflow; equal ones stay newest first
    expect((await ids('sampleStatus', A))[0]).toBe('r1');
    expect((await ids('sampleStatus', B)).slice(0, 2)).toEqual(['r3', 'r1']);
  });

  it('Branch sorts by the name the row shows: who sent the copy, not who holds the report', async () => {
    const both: WorklistBranchScope = {
      rules: [{ branchId: B, statuses: 'ALL' }],
    };
    const seeds: Seed[] = [
      // held by B, collected at B: shows "Beta Lab"
      {
        id: 'own',
        orderCode: 'O1',
        day: 5,
        patient: ['P', null],
        branchId: B,
        samples: [[B, '1', SampleStatus.ACCEPTED]],
      },
      // held by B, sent by A: shows "Alpha Lab"
      {
        id: 'received',
        orderCode: 'O2',
        day: 1,
        patient: ['Q', null],
        branchId: B,
        samples: [[B, '2', SampleStatus.ACCEPTED, A]],
      },
    ];
    const { page } = build(seeds);
    const ids = async (dir: 'asc' | 'desc') =>
      (await page({ sortBy: 'branch', dir, viewerBranchId: B }, 1, 25, both))
        .pageIds;
    expect(await ids('asc')).toEqual(['received', 'own']);
    expect(await ids('desc')).toEqual(['own', 'received']);
  });

  it('sorts first and cuts the page after: pages never repeat or skip a report, ties stay newest first', async () => {
    const seeds: Seed[] = Array.from({ length: 23 }, (_, i) => ({
      id: `r${String(i).padStart(2, '0')}`,
      orderCode: `O${i}`,
      day: (i % 9) + 1,
      patient: [['Asha', 'Bina', 'Chand'][i % 3]!, null],
    }));
    const { page } = build(seeds);
    const sort = { sortBy: 'patientName', dir: 'asc' } as const;
    const all = (await page(sort, 1, 200)).pageIds;
    const paged: string[] = [];
    for (let p = 1; p <= 3; p++) {
      const r = await page(sort, p, 10);
      expect(r.total).toBe(23);
      paged.push(...r.pageIds);
    }
    expect(paged).toEqual(all);
    expect(new Set(paged).size).toBe(23);
    const unsorted = (await page(undefined, 1, 200)).pageIds;
    const ashas = unsorted.filter((id) => Number(id.slice(1)) % 3 === 0);
    expect(all.slice(0, ashas.length)).toEqual(ashas);
  });

  it('a page past the end is empty, and an empty list stays empty', async () => {
    const sort = { sortBy: 'tat', dir: 'asc' } as const;
    expect(await build().page(sort, 9, 10)).toEqual({ pageIds: [], total: 3 });
    expect(await build([]).page(sort)).toEqual({ pageIds: [], total: 0 });
  });

  it('reads a very wide list in parts, so the database limit is never exceeded', async () => {
    const seeds: Seed[] = Array.from({ length: 5001 }, (_, i) => ({
      id: `r${i}`,
      orderCode: `O${i}`,
      day: 1,
      patient: ['P', null],
    }));
    const { page, labReportFindMany } = build(seeds);
    const r = await page({ sortBy: 'orderCode', dir: 'desc' }, 1, 2);
    expect(r).toEqual({ pageIds: ['r5000', 'r4999'], total: 5001 });
    const sizes = labReportFindMany.mock.calls
      .map(([q]) => q.where.id?.in.length)
      .filter((n) => n !== undefined);
    expect(sizes).toEqual([5000, 1]);
  });
});

describe('TatService - exact and shown figures', () => {
  it('the screen gets whole minutes, the sort the exact ones, of the same report', async () => {
    const svc = new TatService({} as never);
    const exact: WorklistTat = {
      band: null,
      netMinutes: 12.6,
      maxTatMinutes: 60,
      isFinal: false,
      computable: true,
    };
    jest.spyOn(svc, 'computeExactForReports').mockResolvedValue(
      new Map([
        ['r1', exact],
        ['r2', { ...exact, netMinutes: null }],
      ]),
    );
    const shown = await svc.computeBandsForReports('t1', A, []);
    expect(shown.get('r1')).toEqual({ ...exact, netMinutes: 13 });
    expect(shown.get('r2')!.netMinutes).toBeNull();
  });
});

describe('ListLabReportsDto - sort', () => {
  const errorsOf = async (q: Record<string, unknown>) =>
    (await validate(plainToInstance(ListLabReportsDto, q))).map(
      (e) => e.property,
    );

  it('accepts every column, both directions, and no sort at all', async () => {
    for (const sortBy of WORKLIST_SORT_KEYS) {
      expect(await errorsOf({ sortBy, sortOrder: 'asc' })).toEqual([]);
      expect(await errorsOf({ sortBy, sortOrder: 'desc' })).toEqual([]);
    }
    expect(await errorsOf({})).toEqual([]);
  });

  it('refuses an unknown column or direction', async () => {
    expect(await errorsOf({ sortBy: 'password' })).toEqual(['sortBy']);
    expect(await errorsOf({ sortBy: 'tat', sortOrder: 'up' })).toEqual([
      'sortOrder',
    ]);
  });
});
