import { AppointmentStatus, OpdVisitType } from '@prisma/client';
import { PatientAppointmentsService } from './patient-appointments.service';

const PERSON = 'person-1';
const ALPHA = 'tenant-alpha';
const BETA = 'tenant-beta';
const NOW = new Date('2026-11-25T10:00:00.000Z');

type Loose = Record<string, unknown>;

function orderRow(over: Loose = {}): Loose {
  return {
    id: 'order-1',
    patientId: 'self-a',
    appointmentAt: new Date('2026-11-26T05:00:00.000Z'),
    appointmentType: 'DIAGNOSTIC',
    branchId: 'branch-1',
    netAmount: 500,
    paidAmount: 200,
    balanceAmount: 300,
    branch: { name: 'Main Branch' },
    patient: {
      salutation: null,
      firstName: 'Amit',
      middleName: null,
      lastName: 'Sharma',
    },
    appointment: {
      status: AppointmentStatus.CONFIRMED,
      code: 'APT-00001',
      externalAppointmentId: null,
    },
    diagnostics: { isHomeVisit: false },
    opd: null,
    ...over,
  };
}

interface TenantData {
  name: string;
  timezone?: string;
  scopedIds?: string[];
  ownIds?: string[];
  rows?: Loose[];
  total?: number;
  cutoff?: number | null;
  counts?: [number, number, number, number];
}

function build(tenants: Record<string, TenantData>, enrolled?: string[]) {
  const ids = enrolled ?? Object.keys(tenants);
  const data = (tenantId: string): TenantData =>
    tenants[tenantId] ?? { name: '' };
  const tenantIdOf = (args: unknown): string =>
    (args as { where: { tenantId: string } }).where.tenantId;

  const prisma = {
    runWithTenant: jest
      .fn()
      .mockImplementation((_t: string, work: () => Promise<unknown>) => work()),
    patient: {
      findMany: jest
        .fn()
        .mockImplementation((args: unknown) =>
          Promise.resolve(
            (data(tenantIdOf(args)).ownIds ?? ['self-a']).map((id) => ({ id })),
          ),
        ),
    },
    order: {
      count: jest.fn().mockImplementation((args: unknown) => {
        const d = data(tenantIdOf(args));
        return Promise.resolve(d.total ?? (d.rows ?? []).length);
      }),
      findMany: jest
        .fn()
        .mockImplementation((args: unknown) =>
          Promise.resolve(data(tenantIdOf(args)).rows ?? []),
        ),
    },
  };
  const portal = {
    getEnrolledTenants: jest
      .fn()
      .mockResolvedValue(
        ids.map((tenantId) => ({ tenantId, tenantName: data(tenantId).name })),
      ),
  };
  const scope = {
    resolveScopedPatientIds: jest
      .fn()
      .mockImplementation(
        (tenantId: string, _p: string, requested?: string) => {
          const scoped = data(tenantId).scopedIds ?? ['self-a'];
          return Promise.resolve(
            requested ? scoped.filter((i) => i === requested) : scoped,
          );
        },
      ),
  };
  const tenantService = {
    getLocale: jest.fn().mockImplementation((tenantId: string) =>
      Promise.resolve({
        timezone: data(tenantId).timezone ?? 'Asia/Kolkata',
      }),
    ),
  };
  const settings = {
    resolve: jest
      .fn()
      .mockImplementation(() =>
        Promise.resolve({ cancellationCutoffHours: 2 }),
      ),
  };
  const service = new PatientAppointmentsService(
    prisma as never,
    portal as never,
    scope as never,
    tenantService as never,
    settings as never,
  );
  return { service, prisma, portal, scope, settings };
}

const whereOf = (fn: jest.Mock, call = 0): Record<string, unknown> =>
  ((fn.mock.calls[call] as unknown[])[0] as { where: Record<string, unknown> })
    .where;

describe('PatientAppointmentsService.listAcrossBusinesses', () => {
  it('merges every business soonest first and adds the totals', async () => {
    const { service } = build({
      [ALPHA]: {
        name: 'Alpha Lab',
        rows: [
          orderRow({
            id: 'a1',
            appointmentAt: new Date('2026-11-28T05:00:00.000Z'),
          }),
        ],
      },
      [BETA]: {
        name: 'Beta Lab',
        rows: [
          orderRow({
            id: 'b1',
            appointmentAt: new Date('2026-11-26T05:00:00.000Z'),
          }),
        ],
      },
    });
    const res = await service.listAcrossBusinesses(PERSON, {}, NOW);
    expect(res.data.map((r) => r.orderId)).toEqual(['b1', 'a1']);
    expect(res.total).toBe(2);
    expect(res.data.map((r) => r.tenantName)).toEqual([
      'Beta Lab',
      'Alpha Lab',
    ]);
  });

  it('lists History newest first', async () => {
    const { service } = build({
      [ALPHA]: {
        name: 'Alpha Lab',
        rows: [
          orderRow({
            id: 'old',
            appointmentAt: new Date('2026-10-01T05:00:00.000Z'),
          }),
          orderRow({
            id: 'recent',
            appointmentAt: new Date('2026-11-20T05:00:00.000Z'),
          }),
        ],
      },
    });
    const res = await service.listAcrossBusinesses(
      PERSON,
      { tab: 'history' },
      NOW,
    );
    expect(res.data.map((r) => r.orderId)).toEqual(['recent', 'old']);
  });

  it('defaults to the Upcoming tab, ordered soonest first in the database call', async () => {
    const { service, prisma } = build({ [ALPHA]: { name: 'Alpha Lab' } });
    await service.listAcrossBusinesses(PERSON, {}, NOW);
    const call = prisma.order.findMany.mock.calls[0] as unknown[];
    const args = call[0] as { orderBy: unknown[]; take: number };
    expect(args.orderBy).toEqual([{ appointmentAt: 'asc' }, { id: 'asc' }]);
    expect(args.take).toBe(10);
  });

  it('asks each business for the whole window (page x limit) and cuts the page after merging', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id, i) =>
      orderRow({
        id,
        appointmentAt: new Date(`2026-12-0${i + 1}T05:00:00.000Z`),
      }),
    );
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab', rows, total: 5 },
    });
    const res = await service.listAcrossBusinesses(
      PERSON,
      { page: 2, limit: 2 },
      NOW,
    );
    expect((prisma.order.findMany.mock.calls[0] as unknown[])[0]).toMatchObject(
      { take: 4 },
    );
    expect(res.data.map((r) => r.orderId)).toEqual(['c', 'd']);
    expect(res.total).toBe(5);
    expect(res.page).toBe(2);
    expect(res.limit).toBe(2);
  });

  it('returns an empty page when the person is enrolled nowhere', async () => {
    const { service, prisma } = build({}, []);
    const res = await service.listAcrossBusinesses(PERSON, {}, NOW);
    expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('only reads the business asked for, and only if the person is enrolled in it', async () => {
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab', rows: [orderRow({ id: 'a1' })] },
      [BETA]: { name: 'Beta Lab', rows: [orderRow({ id: 'b1' })] },
    });
    const one = await service.listAcrossBusinesses(
      PERSON,
      { tenantId: BETA },
      NOW,
    );
    expect(one.data.map((r) => r.orderId)).toEqual(['b1']);
    prisma.order.findMany.mockClear();
    const stranger = await service.listAcrossBusinesses(
      PERSON,
      { tenantId: 'someone-elses-lab' },
      NOW,
    );
    expect(stranger.data).toEqual([]);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('shows nothing from a business where the chosen family member is not in scope', async () => {
    const { service } = build({
      [ALPHA]: {
        name: 'Alpha Lab',
        scopedIds: ['self-a', 'riya'],
        rows: [orderRow({ id: 'a1', patientId: 'riya' })],
      },
      [BETA]: {
        name: 'Beta Lab',
        scopedIds: ['self-b'],
        rows: [orderRow({ id: 'b1' })],
      },
    });
    const res = await service.listAcrossBusinesses(
      PERSON,
      { patientId: 'riya' },
      NOW,
    );
    expect(res.data.map((r) => r.orderId)).toEqual(['a1']);
  });

  it('never queries with a patient outside the scope', async () => {
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab', scopedIds: ['self-a'] },
    });
    const res = await service.listAcrossBusinesses(
      PERSON,
      { patientId: 'a-stranger' },
      NOW,
    );
    expect(res.data).toEqual([]);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  describe('a row', () => {
    it('shows a cancelled appointment with a zero balance (it owes nothing) and keeps the balance of a live one', async () => {
      const { service } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          rows: [
            orderRow({
              id: 'live',
              balanceAmount: 300,
              appointment: {
                status: AppointmentStatus.CONFIRMED,
                code: 'APT-1',
                externalAppointmentId: null,
              },
            }),
            orderRow({
              id: 'gone',
              balanceAmount: 300,
              appointment: {
                status: AppointmentStatus.CANCELLED,
                code: 'APT-2',
                externalAppointmentId: null,
              },
            }),
          ],
        },
      });
      const rows = (await service.listAcrossBusinesses(PERSON, {}, NOW)).data;
      const byId = new Map(rows.map((r) => [r.orderId, r]));
      expect(byId.get('live')?.balanceAmount).toBe(300);
      expect(byId.get('gone')?.balanceAmount).toBe(0);
      expect(byId.get('gone')?.netAmount).toBe(500);
      expect(byId.get('gone')?.paidAmount).toBe(200);
    });

    it('names the business, its clock, the cancellation cut-off and the amounts', async () => {
      const { service } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          timezone: 'America/New_York',
          rows: [orderRow()],
        },
      });
      const [row] = (await service.listAcrossBusinesses(PERSON, {}, NOW)).data;
      expect(row).toMatchObject({
        orderId: 'order-1',
        tenantId: ALPHA,
        tenantName: 'Alpha Lab',
        timeZone: 'America/New_York',
        cancellationCutoffHours: 2,
        paidAmount: 200,
        netAmount: 500,
        balanceAmount: 300,
        branchName: 'Main Branch',
        status: AppointmentStatus.CONFIRMED,
        appointmentAt: '2026-11-26T05:00:00.000Z',
      });
    });

    it('shows the external appointment id when there is one, else the code', async () => {
      const { service } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          rows: [
            orderRow({
              id: 'x',
              appointment: {
                status: AppointmentStatus.NEW,
                code: 'APT-00007',
                externalAppointmentId: 'APT-25112026-0021',
              },
            }),
            orderRow({ id: 'y' }),
          ],
        },
      });
      const res = await service.listAcrossBusinesses(PERSON, {}, NOW);
      expect(res.data.map((r) => r.code).sort()).toEqual([
        'APT-00001',
        'APT-25112026-0021',
      ]);
    });

    it('tells the person from a family member', async () => {
      const { service } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          ownIds: ['self-a'],
          scopedIds: ['self-a', 'riya'],
          rows: [
            orderRow({ id: 'mine' }),
            orderRow({
              id: 'hers',
              patientId: 'riya',
              appointmentAt: new Date('2026-11-27T05:00:00.000Z'),
            }),
          ],
        },
      });
      const res = await service.listAcrossBusinesses(PERSON, {}, NOW);
      expect(res.data.map((r) => [r.orderId, r.isSelf])).toEqual([
        ['mine', true],
        ['hers', false],
      ]);
    });

    it('gives the doctor with speciality for an OPD visit, and null for a lab visit', async () => {
      const { service } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          rows: [
            orderRow({
              id: 'opd',
              appointmentType: 'OPD',
              diagnostics: null,
              opd: {
                visitType: OpdVisitType.WALK_IN,
                doctor: {
                  salutation: 'Dr.',
                  firstName: 'Sanity',
                  lastName: 'Doc',
                  category: { name: 'Consultant Physician' },
                },
              },
            }),
            orderRow({
              id: 'lab',
              appointmentAt: new Date('2026-11-30T05:00:00.000Z'),
            }),
          ],
        },
      });
      const res = await service.listAcrossBusinesses(PERSON, {}, NOW);
      const opd = res.data.find((r) => r.orderId === 'opd');
      const lab = res.data.find((r) => r.orderId === 'lab');
      expect(opd?.doctorName).toBe('Dr. Sanity Doc');
      expect(opd?.doctorSpeciality).toBe('Consultant Physician');
      expect(lab?.doctorName).toBeNull();
      expect(lab?.doctorSpeciality).toBeNull();
    });

    it.each([
      ['a lab home collection', { diagnostics: { isHomeVisit: true } }, 'HOME'],
      [
        'an OPD home visit',
        {
          diagnostics: null,
          opd: { visitType: OpdVisitType.HOME_VISIT, doctor: null },
        },
        'HOME',
      ],
      [
        'a teleconsultation',
        {
          diagnostics: null,
          opd: { visitType: OpdVisitType.TELECONSULTATION, doctor: null },
        },
        'TELECONSULTATION',
      ],
      [
        'an OPD walk-in',
        {
          diagnostics: null,
          opd: { visitType: OpdVisitType.WALK_IN, doctor: null },
        },
        'CLINIC',
      ],
      [
        'a lab visit at the centre',
        { diagnostics: { isHomeVisit: false } },
        'CLINIC',
      ],
      ['a radiology visit', { diagnostics: null, opd: null }, 'CLINIC'],
    ])('labels %s correctly', async (_name, over, expected) => {
      const { service } = build({
        [ALPHA]: { name: 'Alpha Lab', rows: [orderRow(over)] },
      });
      const [row] = (await service.listAcrossBusinesses(PERSON, {}, NOW)).data;
      expect(row?.visit).toBe(expected);
    });

    it('keeps the reason empty until its storage is decided', async () => {
      const { service } = build({
        [ALPHA]: { name: 'Alpha Lab', rows: [orderRow()] },
      });
      const [row] = (await service.listAcrossBusinesses(PERSON, {}, NOW)).data;
      expect(row?.reason).toBeNull();
    });

    it('survives odd rows: no appointment record, no time, no patient, no branch', async () => {
      const { service } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          rows: [
            orderRow({
              appointment: null,
              appointmentAt: null,
              patient: null,
              branch: null,
              branchId: null,
            }),
          ],
        },
      });
      const [row] = (await service.listAcrossBusinesses(PERSON, {}, NOW)).data;
      expect(row).toMatchObject({
        code: '',
        status: null,
        appointmentAt: null,
        patientName: '',
        branchName: null,
        cancellationCutoffHours: null,
      });
    });

    it('looks up each branch cut-off once, however many rows share it', async () => {
      const { service, settings } = build({
        [ALPHA]: {
          name: 'Alpha Lab',
          rows: [orderRow({ id: 'a' }), orderRow({ id: 'b' })],
        },
      });
      await service.listAcrossBusinesses(PERSON, {}, NOW);
      expect(settings.resolve).toHaveBeenCalledTimes(1);
    });
  });

  describe('filters', () => {
    it('adds the tab, status, type and visit filters to the query', async () => {
      const { service, prisma } = build({ [ALPHA]: { name: 'Alpha Lab' } });
      await service.listAcrossBusinesses(
        PERSON,
        {
          tab: 'history',
          status: AppointmentStatus.CANCELLED,
          type: 'OPD',
          visit: 'HOME',
        },
        NOW,
      );
      const where = whereOf(prisma.order.findMany);
      const and = where.AND as Loose[];
      expect(where).toMatchObject({
        tenantId: ALPHA,
        status: 'APPOINTMENT',
        deletedAt: null,
      });
      expect(and).toEqual(
        expect.arrayContaining([
          { appointment: { status: AppointmentStatus.CANCELLED } },
          { appointmentType: 'OPD' },
        ]),
      );
      expect(and).toHaveLength(4);
    });

    it('searches the text literally: % and _ are not wildcards', async () => {
      const { service, prisma } = build({ [ALPHA]: { name: 'Alpha Lab' } });
      await service.listAcrossBusinesses(PERSON, { search: '50%_off' }, NOW);
      const and = whereOf(prisma.order.findMany).AND as Array<{
        OR?: Array<{ appointment?: { code?: { contains: string } } }>;
      }>;
      const search = and.find((c) => c.OR?.[0]?.appointment?.code);
      expect(search?.OR?.[0]?.appointment?.code?.contains).toBe('50\\%\\_off');
    });

    it('builds a Clinic filter that is "neither home nor teleconsultation"', async () => {
      const { service, prisma } = build({ [ALPHA]: { name: 'Alpha Lab' } });
      await service.listAcrossBusinesses(PERSON, { visit: 'CLINIC' }, NOW);
      const and = whereOf(prisma.order.findMany).AND as Array<{
        NOT?: unknown;
      }>;
      expect(and.some((c) => c.NOT !== undefined)).toBe(true);
    });
  });
});

describe('PatientAppointmentsService.countsAcrossBusinesses', () => {
  it('sums the four tabs over every business', async () => {
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab' },
      [BETA]: { name: 'Beta Lab' },
    });
    // Each business answers 4 counts in the order upcoming, tentative, confirmed, history.
    const answers = [3, 2, 1, 7, 1, 0, 1, 2];
    let i = 0;
    prisma.order.count.mockImplementation(() =>
      Promise.resolve(answers[i++ % answers.length]),
    );
    const counts = await service.countsAcrossBusinesses(PERSON, {}, NOW);
    expect(counts).toEqual({
      upcoming: 4,
      tentative: 2,
      confirmed: 2,
      history: 9,
    });
  });

  it('counts nothing for a business where the person has no scope', async () => {
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab', scopedIds: [] },
    });
    const counts = await service.countsAcrossBusinesses(PERSON, {}, NOW);
    expect(counts).toEqual({
      upcoming: 0,
      tentative: 0,
      confirmed: 0,
      history: 0,
    });
    expect(prisma.order.count).not.toHaveBeenCalled();
  });

  it('applies the family and business narrowing, and ignores tab and status', async () => {
    const { service, prisma } = build({
      [ALPHA]: { name: 'Alpha Lab', scopedIds: ['self-a', 'riya'] },
      [BETA]: { name: 'Beta Lab' },
    });
    await service.countsAcrossBusinesses(
      PERSON,
      { tenantId: ALPHA, patientId: 'riya' },
      NOW,
    );
    expect(prisma.order.count).toHaveBeenCalledTimes(4);
    expect(whereOf(prisma.order.count)).toMatchObject({
      tenantId: ALPHA,
      patientId: { in: ['riya'] },
    });
  });
});
