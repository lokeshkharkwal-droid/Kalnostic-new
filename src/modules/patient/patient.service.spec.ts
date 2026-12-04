import { EventEmitter2 } from '@nestjs/event-emitter';
import { ExternalIdFormat, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import { CreatePatientDto } from './dto/create-patient.dto';
import {
  PatientEmailConflictException,
  PatientMobileConflictException,
  PatientUmIdRequiredException,
  PatientWriteConflictException,
} from './exceptions/patient.exceptions';

/**
 * Unit coverage for `findAllForTenant`'s scoping. Search Existing Patient must be
 * **tenant-wide** — the query is scoped by `tenantId` (+ `deletedAt: null`) and
 * only narrows to a branch when a `branchId` filter is explicitly supplied. This
 * locks the tenant-scoped (not branch-scoped) behaviour the frontend relies on.
 */
/** The shape of the `findMany` argument we assert against. */
type FindManyArg = {
  where: Record<string, unknown> & { AND?: Array<{ OR: unknown[] }> };
};

describe('PatientService.findAllForTenant scoping', () => {
  let prismaMock: {
    patient: { findMany: jest.Mock; count: jest.Mock };
  };
  let service: PatientService;

  const firstFindManyArg = (): FindManyArg => {
    const calls = prismaMock.patient.findMany.mock.calls as FindManyArg[][];
    return calls[0]?.[0] as FindManyArg;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock = {
      patient: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      {} as unknown as EventEmitter2,
      {
        ensureLoginCredentials: jest
          .fn()
          .mockResolvedValue({ loginIdentifier: 'PTL-TEST01' }),
      } as unknown as PatientCredentialService,
    );
  });

  it('scopes to the tenant only (no branchId) when none is supplied', async () => {
    await service.findAllForTenant('t1', 1, 20, { search: '9876543210' });

    const arg = firstFindManyArg();
    expect(arg.where).toMatchObject({ tenantId: 't1', deletedAt: null });
    expect(arg.where).not.toHaveProperty('branchId');
    // Search matches name OR mobile across the whole tenant.
    expect(arg.where.AND?.[0]?.OR).toEqual(
      expect.arrayContaining([
        { mobile: { contains: '9876543210', mode: 'insensitive' } },
      ]),
    );
  });

  it('narrows to a branch only when a branchId filter is explicitly passed', async () => {
    await service.findAllForTenant('t1', 1, 20, { branchId: 'b1' });

    const arg = firstFindManyArg();
    expect(arg.where).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      branchId: 'b1',
    });
  });

  it('without includeFamily, still lists family members as plain matches', async () => {
    await service.findAllForTenant('t1', 1, 10, { search: '8919441487' });

    const arg = firstFindManyArg();
    expect(arg.where.AND).toHaveLength(1);
    expect(arg.where.AND?.[0]?.OR).toHaveLength(4);
  });

  it('splits a full-name search into tokens that must ALL match some field', async () => {
    await service.findAllForTenant('t1', 1, 20, { search: '  Rajesh   Dega ' });

    const fields = (t: string) => [
      { firstName: { contains: t, mode: 'insensitive' } },
      { middleName: { contains: t, mode: 'insensitive' } },
      { lastName: { contains: t, mode: 'insensitive' } },
      { mobile: { contains: t, mode: 'insensitive' } },
    ];
    expect(firstFindManyArg().where.AND).toEqual([
      { OR: fields('Rajesh') },
      { OR: fields('Dega') },
    ]);
    // count uses the same filter, so pagination totals stay consistent.
    expect(prismaMock.patient.count).toHaveBeenCalledWith({
      where: firstFindManyArg().where,
    });
  });
});

/**
 * Behaviour coverage for the family-aware search (`includeFamily` + `search`,
 * the Create Order dropdown) against an in-memory patient/link store. Locks the
 * failure modes found in review: household members as separate rows, deleted
 * anchors hiding their family, link cycles / self-links / deep chains making
 * patients unfindable, and members with several anchors.
 */
describe('PatientService.findAllForTenant — family-aware search', () => {
  type Row = {
    id: string;
    tenantId: string;
    firstName: string;
    middleName: string | null;
    lastName: string | null;
    mobile: string;
    age: number | null;
    umId: string | null;
    gender: string | null;
    isFamilyMember: boolean;
    createdAt: Date;
    deletedAt: Date | null;
  };
  type Link = {
    id: string;
    tenantId: string;
    patientId: string;
    memberId: string;
    relationship: string;
    createdAt: Date;
    deletedAt: Date | null;
  };
  type Args = {
    where: {
      tenantId: string;
      id?: { in: string[] };
      memberId?: { in: string[] };
      AND?: Array<{ OR: Array<Record<string, { contains: string }>> }>;
    };
    take?: number;
    include?: unknown;
    select?: Record<string, boolean>;
  };

  let patients: Row[];
  let links: Link[];
  let seq: number;
  let service: PatientService;

  const add = (
    id: string,
    mobile: string,
    opts: { family?: boolean; deleted?: boolean; name?: string } = {},
  ): void => {
    seq += 1;
    patients.push({
      id,
      tenantId: 't1',
      firstName: opts.name ?? id,
      middleName: null,
      lastName: null,
      mobile,
      age: 30,
      umId: null,
      gender: 'MALE',
      isFamilyMember: opts.family ?? false,
      createdAt: new Date(2026, 0, seq),
      deletedAt: opts.deleted ? new Date() : null,
    });
  };
  const link = (anchor: string, member: string): void => {
    seq += 1;
    links.push({
      id: `${anchor}->${member}`,
      tenantId: 't1',
      patientId: anchor,
      memberId: member,
      relationship: 'SON',
      createdAt: new Date(2026, 0, seq),
      deletedAt: null,
    });
  };
  const byId = (id: string): Row | undefined =>
    patients.find((p) => p.id === id);
  const alive = (id: string): boolean => byId(id)?.deletedAt === null;
  const pick = (row: Row, select: Record<string, boolean>): Partial<Row> =>
    Object.fromEntries(
      Object.keys(select).map((k) => [k, row[k as keyof Row]]),
    );

  const search = (term: string, page = 1, limit = 10) =>
    service.findAllForTenant('t1', page, limit, {
      search: term,
      includeFamily: true,
    });

  beforeEach(() => {
    patients = [];
    links = [];
    seq = 0;
    const prismaMock = {
      patient: {
        findMany: jest.fn((args: Args) => {
          const w = args.where;
          let rows = patients.filter(
            (p) => p.tenantId === w.tenantId && p.deletedAt === null,
          );
          if (w.id) rows = rows.filter((p) => w.id?.in.includes(p.id));
          if (w.AND) {
            rows = rows.filter((p) =>
              (w.AND ?? []).every(({ OR }) =>
                OR.some((c) =>
                  Object.entries(c).some(([k, v]) =>
                    String(p[k as keyof Row] ?? '')
                      .toLowerCase()
                      .includes(v.contains.toLowerCase()),
                  ),
                ),
              ),
            );
          }
          rows = [...rows].sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
          );
          if (args.take) rows = rows.slice(0, args.take);
          if (args.include) {
            return Promise.resolve(
              rows.map((p) => ({
                ...p,
                familyLinks: links
                  .filter(
                    (l) =>
                      l.patientId === p.id && !l.deletedAt && alive(l.memberId),
                  )
                  .map((l) => ({ ...l, member: byId(l.memberId) })),
                familyMemberOf: links
                  .filter(
                    (l) =>
                      l.memberId === p.id && !l.deletedAt && alive(l.patientId),
                  )
                  .map((l) => ({ ...l, patient: byId(l.patientId) })),
              })),
            );
          }
          const select = args.select;
          return Promise.resolve(
            select ? rows.map((r) => pick(r, select)) : rows,
          );
        }),
        count: jest.fn(),
      },
      patientFamilyLink: {
        findMany: jest.fn((args: Args) =>
          Promise.resolve(
            links
              .filter(
                (l) =>
                  l.tenantId === args.where.tenantId &&
                  !l.deletedAt &&
                  (args.where.memberId?.in ?? []).includes(l.memberId) &&
                  alive(l.patientId),
              )
              .map((l) => ({ patientId: l.patientId, memberId: l.memberId })),
          ),
        ),
      },
    };
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      {} as unknown as EventEmitter2,
      {
        ensureLoginCredentials: jest
          .fn()
          .mockResolvedValue({ loginIdentifier: 'PTL-TEST01' }),
      } as unknown as PatientCredentialService,
    );
  });

  const ids = (rows: Array<{ id: string }>): string[] =>
    rows.map((r) => r.id).sort();

  it('returns a shared-mobile household as ONE main patient with members nested', async () => {
    add('A', '8919441487');
    add('B', '8919441487', { family: true });
    add('C', '8919441487', { family: true });
    link('A', 'B');
    link('A', 'C');

    const res = await search('8919441487');

    expect(ids(res.data)).toEqual(['A']);
    expect(res.total).toBe(1);
    const [a] = res.data;
    expect((a?.familyMembers ?? []).map((f) => f.member.id).sort()).toEqual([
      'B',
      'C',
    ]);
    expect([...(a?.matchedMemberIds ?? [])].sort()).toEqual(['B', 'C']);
    expect(a?.indirectMatches).toEqual([]);
  });

  it('matches a full-name search across first + last name (any case/order/spacing)', async () => {
    add('R', '9000000007', { name: 'Rajesh' });
    add('X', '9000000008', { name: 'Rajeshwar' });
    (byId('R') as Row).lastName = 'Dega';
    (byId('X') as Row).lastName = 'Rao';

    expect(ids((await search('rajesh dega')).data)).toEqual(['R']);
    expect(ids((await search('  Rajesh   DEGA ')).data)).toEqual(['R']);
    expect(ids((await search('dega rajesh')).data)).toEqual(['R']);
    expect(ids((await search('dega')).data)).toEqual(['R']);
    expect(ids((await search('rajesh')).data)).toEqual(['R', 'X']);
    expect((await search('rajesh smith')).data).toEqual([]);
  });

  it('surfaces the main patient when only a member matches (by name)', async () => {
    add('A', '9000000001', { name: 'Suresh' });
    add('B', '9000000001', { family: true, name: 'Ravi' });
    link('A', 'B');

    const res = await search('ravi');

    expect(ids(res.data)).toEqual(['A']);
    expect(res.data[0]?.matchedMemberIds).toEqual(['B']);
  });

  it('returns a patient without family unchanged', async () => {
    add('S', '9111111111');

    const res = await search('9111111111');

    expect(ids(res.data)).toEqual(['S']);
    expect(res.data[0]?.familyMembers).toEqual([]);
    expect(res.data[0]?.matchedMemberIds).toEqual([]);
  });

  it('does not hide members whose anchor was soft-deleted', async () => {
    add('D', '9222222222', { deleted: true });
    add('E', '9222222222', { family: true });
    add('F', '9222222222', { family: true });
    link('D', 'E');
    link('D', 'F');

    const res = await search('9222222222');

    expect(ids(res.data)).toEqual(['E', 'F']);
    // The deleted anchor is not listed as a relative either.
    expect(res.data.flatMap((r) => r.familyMembers ?? [])).toEqual([]);
  });

  it('returns exactly one patient for a two-way link cycle (not zero)', async () => {
    add('G', '9333333333');
    add('H', '9333333333', { family: true });
    link('G', 'H');
    link('H', 'G');

    const res = await search('9333333333');

    // Non-flagged patient wins; the other is nested once (not duplicated).
    expect(ids(res.data)).toEqual(['G']);
    expect(res.data[0]?.familyMembers?.map((f) => f.member.id)).toEqual(['H']);
  });

  it('ignores a self-link', async () => {
    add('I', '9444444444');
    link('I', 'I');

    const res = await search('9444444444');

    expect(ids(res.data)).toEqual(['I']);
    expect(res.data[0]?.familyMembers).toEqual([]);
  });

  it('reports a match deeper than a direct link as an indirect match', async () => {
    add('X', '9555555551');
    add('A2', '9555555552', { family: true });
    add('B2', '9555555553', { family: true });
    add('D2', '9555555554', { family: true });
    link('X', 'A2');
    link('A2', 'B2');
    link('B2', 'D2');

    const res = await search('9555555554');

    expect(ids(res.data)).toEqual(['X']);
    expect(res.data[0]?.matchedMemberIds).toEqual(['D2']);
    expect(res.data[0]?.indirectMatches?.map((m) => m.id)).toEqual(['D2']);
  });

  it('lists a member with two anchors under both', async () => {
    add('P1', '9666666661');
    add('P2', '9666666662');
    add('K', '9666666669', { family: true });
    link('P1', 'K');
    link('P2', 'K');

    const res = await search('9666666669');

    expect(ids(res.data)).toEqual(['P1', 'P2']);
  });

  it('paginates over main patients, not raw matches', async () => {
    for (const h of ['1', '2', '3']) {
      add(`M${h}`, '9777777777');
      add(`M${h}-kid`, '9777777777', { family: true });
      link(`M${h}`, `M${h}-kid`);
    }

    const first = await search('9777777777', 1, 2);
    const second = await search('9777777777', 2, 2);

    expect(first.total).toBe(3);
    expect(first.data).toHaveLength(2);
    expect(second.data).toHaveLength(1);
    expect(ids([...first.data, ...second.data])).toEqual(['M1', 'M2', 'M3']);
  });
});

/**
 * `remove()` must unlink the patient's family on both sides, so an active link
 * to a deleted patient can't keep relatives out of family-aware search.
 */
describe('PatientService.remove — family links', () => {
  it('soft-deletes the patient AND its family links in one transaction', async () => {
    const tx = {
      medicalHistory: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      patientFamilyLink: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      patient: { update: jest.fn().mockResolvedValue({ id: 'A' }) },
    };
    const prismaMock = {
      patient: { findFirst: jest.fn().mockResolvedValue({ id: 'A' }) },
      withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    };
    const service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      {} as unknown as EventEmitter2,
      {
        ensureLoginCredentials: jest
          .fn()
          .mockResolvedValue({ loginIdentifier: 'PTL-TEST01' }),
      } as unknown as PatientCredentialService,
    );

    await service.remove('A', 't1');

    expect(tx.patientFamilyLink.updateMany).toHaveBeenCalledWith({
      where: {
        tenantId: 't1',
        deletedAt: null,
        OR: [{ patientId: 'A' }, { memberId: 'A' }],
      },
      data: { deletedAt: expect.any(Date) as unknown },
    });
    expect(tx.patient.update).toHaveBeenCalled();
  });
});

describe('PatientService.create — manual UMID branch', () => {
  let txMock: {
    patient: { create: jest.Mock };
    medicalHistory: { createMany: jest.Mock; findMany: jest.Mock };
  };
  let prismaMock: { withTenant: jest.Mock };
  let externalIdServiceMock: { getConfiguredFormat: jest.Mock };
  let service: PatientService;

  const baseDto: CreatePatientDto = {
    firstName: 'Jane',
    mobile: '9876543210',
  };
  // `isFamilyMember: true` short-circuits person-identity resolution to
  // `{ mode: 'none' }`, keeping this test focused on the UMID branch alone.
  const ctx = { branchId: 'b1', actorId: 'u1', isFamilyMember: true };

  const createdUmId = (): unknown => {
    const calls = txMock.patient.create.mock.calls as {
      data: { umId: unknown };
    }[][];
    return calls[0]?.[0]?.data.umId;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    txMock = {
      patient: { create: jest.fn().mockResolvedValue({ id: 'p1' }) },
      medicalHistory: {
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    prismaMock = {
      withTenant: jest.fn((_tenantId: string, fn: (tx: unknown) => unknown) =>
        fn(txMock),
      ),
    };
    externalIdServiceMock = {
      getConfiguredFormat: jest.fn().mockResolvedValue(ExternalIdFormat.NONE),
    };
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      externalIdServiceMock as unknown as ExternalIdService,
      // `create` fires `patient.created` after the commit, so the emitter needs `emitAsync`.
      {
        emitAsync: jest.fn().mockResolvedValue([]),
      } as unknown as EventEmitter2,
      {
        ensureLoginCredentials: jest
          .fn()
          .mockResolvedValue({ loginIdentifier: 'PTL-TEST01' }),
      } as unknown as PatientCredentialService,
    );
  });

  it('throws PatientUmIdRequiredException when no umId is given and auto-UMID is not allowed', async () => {
    await expect(service.create('t1', baseDto, ctx)).rejects.toBeInstanceOf(
      PatientUmIdRequiredException,
    );
    expect(txMock.patient.create).not.toHaveBeenCalled();
  });

  it('auto-generates a fallback UMID when allowAutoUmId is true and none is given', async () => {
    await service.create('t1', baseDto, ctx, { allowAutoUmId: true });

    expect(txMock.patient.create).toHaveBeenCalledTimes(1);
    expect(createdUmId()).toMatch(/^PAT-QT-[0-9A-F]{8}$/);
  });

  it('still uses the manually-supplied umId as-is when one is given, regardless of allowAutoUmId', async () => {
    await service.create('t1', { ...baseDto, umId: 'MANUAL-1' }, ctx, {
      allowAutoUmId: true,
    });

    expect(createdUmId()).toBe('MANUAL-1');
  });

  describe('a unique violation on the patient write', () => {
    const p2002 = (target: string[]): Prisma.PrismaClientKnownRequestError =>
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target },
      });
    const dto = { ...baseDto, umId: 'MANUAL-1' };

    it('reports the Person.phone index (two registrations of one new number racing) as a mobile conflict', async () => {
      txMock.patient.create.mockRejectedValue(p2002(['phone']));

      await expect(service.create('t1', dto, ctx)).rejects.toBeInstanceOf(
        PatientMobileConflictException,
      );
    });

    it('still reports the per-tenant mobile index as a mobile conflict', async () => {
      txMock.patient.create.mockRejectedValue(p2002(['mobile']));

      await expect(service.create('t1', dto, ctx)).rejects.toBeInstanceOf(
        PatientMobileConflictException,
      );
    });

    it('still reports an unrecognised index as the generic write conflict', async () => {
      txMock.patient.create.mockRejectedValue(p2002(['some_other_column']));

      await expect(service.create('t1', dto, ctx)).rejects.toBeInstanceOf(
        PatientWriteConflictException,
      );
    });
  });
});

/**
 * A patient with a usable email but no valid phone (typically a B2B patient registered
 * on a Referral Panel order without a mobile) must still get her own identity, so the
 * automatic login step can create an email login. Nothing is ever attached to an
 * existing person by email: an email another person already holds is refused.
 */
describe('PatientService.create — email-only patient (no valid phone)', () => {
  let txMock: {
    patient: { create: jest.Mock };
    person: { create: jest.Mock };
    medicalHistory: { createMany: jest.Mock; findMany: jest.Mock };
  };
  let prismaMock: {
    withTenant: jest.Mock;
    person: { findFirst: jest.Mock };
    personCredentials: { findFirst: jest.Mock };
  };
  let emitAsync: jest.Mock;
  let service: PatientService;

  // A manual UMID keeps these tests on the identity decision alone.
  const base: CreatePatientDto = { firstName: 'Mehta', umId: 'MANUAL-1' };
  const ctx = { branchId: 'b1', actorId: 'u1' };

  const personData = (): Record<string, unknown> =>
    (
      txMock.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
  const patientData = (): Record<string, unknown> =>
    (
      txMock.patient.create.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;

  beforeEach(() => {
    jest.clearAllMocks();
    txMock = {
      patient: { create: jest.fn().mockResolvedValue({ id: 'p1' }) },
      person: { create: jest.fn().mockResolvedValue({ id: 'person-new' }) },
      medicalHistory: {
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    prismaMock = {
      withTenant: jest.fn((_tenantId: string, fn: (tx: unknown) => unknown) =>
        fn(txMock),
      ),
      person: { findFirst: jest.fn().mockResolvedValue(null) },
      personCredentials: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    emitAsync = jest.fn().mockResolvedValue([]);
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {
        getConfiguredFormat: jest.fn().mockResolvedValue(ExternalIdFormat.NONE),
      } as unknown as ExternalIdService,
      { emitAsync } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  it('creates a Person with just the email (no phone) and links the patient to it', async () => {
    await service.create('t1', { ...base, email: 'mehta@example.com' }, ctx);

    expect(txMock.person.create).toHaveBeenCalledTimes(1);
    expect(personData()).toMatchObject({
      phone: null,
      email: 'mehta@example.com',
      isPatient: true,
      ownerTenantId: 't1',
    });
    expect(patientData()).toMatchObject({ personId: 'person-new' });
    // the automatic login step is still triggered after the commit
    expect(emitAsync).toHaveBeenCalledWith(
      'patient.created',
      expect.objectContaining({ tenantId: 't1', patientId: 'p1' }),
    );
  });

  it('does the same when the mobile is present but not a valid number (for example a foreign number)', async () => {
    await service.create(
      't1',
      { ...base, mobile: '441234567890', email: 'mehta@example.com' },
      ctx,
    );

    expect(personData()).toMatchObject({
      phone: null,
      email: 'mehta@example.com',
    });
    expect(patientData()).toMatchObject({ personId: 'person-new' });
  });

  it('refuses an email another person already holds, and creates nothing (never attaches by email)', async () => {
    prismaMock.person.findFirst.mockResolvedValue({ id: 'someone-else' });

    await expect(
      service.create('t1', { ...base, email: 'mehta@example.com' }, ctx),
    ).rejects.toBeInstanceOf(PatientEmailConflictException);
    expect(txMock.person.create).not.toHaveBeenCalled();
    expect(txMock.patient.create).not.toHaveBeenCalled();
  });

  it('gives a patient with neither a valid phone nor an email no identity', async () => {
    await service.create('t1', base, ctx);

    expect(txMock.person.create).not.toHaveBeenCalled();
    expect(patientData()).toMatchObject({ personId: null });
  });

  it('never gives a family member an identity here, even with an email', async () => {
    await service.create(
      't1',
      { ...base, email: 'mehta@example.com' },
      {
        ...ctx,
        isFamilyMember: true,
      },
    );

    expect(txMock.person.create).not.toHaveBeenCalled();
    expect(patientData()).toMatchObject({ personId: null });
  });

  it('never gives a migrated row an identity here, even with an email', async () => {
    await service.create(
      't1',
      { ...base, email: 'mehta@example.com' },
      {
        ...ctx,
        legacyPatientId: 42,
      },
    );

    expect(txMock.person.create).not.toHaveBeenCalled();
    expect(patientData()).toMatchObject({ personId: null });
  });

  it('still uses the phone for a patient with a valid mobile (unchanged)', async () => {
    await service.create(
      't1',
      { ...base, mobile: '9876543210', email: 'mehta@example.com' },
      ctx,
    );

    expect(personData()).toMatchObject({
      phone: '9876543210',
      email: 'mehta@example.com',
    });
  });
});

/**
 * Symptoms are per-visit on the Registration Create pages, so those pages omit
 * `richHistory.symptoms`. An omitted list must never wipe the patient's stored
 * symptoms (JSON or flat `has*` columns); an explicit list still replaces them.
 */
describe('PatientService medical-history symptoms', () => {
  /** The `data` argument of a medicalHistory write. */
  type WriteArg = { data: Record<string, unknown> };

  let prismaMock: {
    patient: { findFirst: jest.Mock };
    medicalHistory: {
      findFirst: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
    };
  };
  let service: PatientService;

  const stored = {
    id: 'mh1',
    richHistory: {
      entries: { medical: [] },
      symptoms: ['Cough', 'Fever'],
    },
  };
  const medicalEntry = { condition: 'Diabetes', since: '2020' };

  const writtenData = (mock: jest.Mock): Record<string, unknown> =>
    (mock.mock.calls[0] as [WriteArg])[0].data;

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock = {
      patient: {
        findFirst: jest.fn().mockResolvedValue({ id: 'p1', branchId: 'b1' }),
      },
      medicalHistory: {
        findFirst: jest.fn().mockResolvedValue(stored),
        update: jest.fn().mockResolvedValue(stored),
        create: jest.fn().mockResolvedValue(stored),
      },
    };
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      {} as unknown as EventEmitter2,
      {
        ensureLoginCredentials: jest
          .fn()
          .mockResolvedValue({ loginIdentifier: 'PTL-TEST01' }),
      } as unknown as PatientCredentialService,
    );
  });

  it('keeps the stored symptoms when an update omits them', async () => {
    await service.updateMedicalHistory('mh1', 't1', 'p1', {
      richHistory: { entries: { medical: [medicalEntry] } },
    });

    const data = writtenData(prismaMock.medicalHistory.update);
    expect(data.richHistory).toEqual({
      entries: { medical: [medicalEntry] },
      symptoms: ['Cough', 'Fever'],
    });
    expect(data.hasDiabetes).toBe(true);
    expect(data.hasCough).toBe(true);
    expect(data.hasFever).toBe(true);
  });

  it('writes no symptom columns when an update omits them and none are stored', async () => {
    prismaMock.medicalHistory.findFirst.mockResolvedValue({
      id: 'mh1',
      richHistory: null,
    });

    await service.updateMedicalHistory('mh1', 't1', 'p1', {
      richHistory: { entries: { medical: [medicalEntry] } },
    });

    const data = writtenData(prismaMock.medicalHistory.update);
    expect(data.richHistory).not.toHaveProperty('symptoms');
    expect(data).not.toHaveProperty('hasCough');
    expect(data.hasDiabetes).toBe(true);
  });

  it('replaces the stored symptoms when an update sends them explicitly', async () => {
    await service.updateMedicalHistory('mh1', 't1', 'p1', {
      richHistory: { symptoms: ['Fever'] },
    });

    const data = writtenData(prismaMock.medicalHistory.update);
    expect(data.richHistory).toEqual({ symptoms: ['Fever'] });
    expect(data.hasFever).toBe(true);
    expect(data.hasCough).toBe(false);
  });

  it('clears the stored symptoms when an update sends an empty list', async () => {
    await service.updateMedicalHistory('mh1', 't1', 'p1', {
      richHistory: { symptoms: [] },
    });

    const data = writtenData(prismaMock.medicalHistory.update);
    expect(data.richHistory).toEqual({ symptoms: [] });
    expect(data.hasCough).toBe(false);
    expect(data.hasFever).toBe(false);
  });

  it('writes no symptom columns when a create omits them', async () => {
    await service.addMedicalHistory('t1', 'p1', {
      richHistory: { entries: { medical: [medicalEntry] } },
    });

    const data = writtenData(prismaMock.medicalHistory.create);
    expect(data).not.toHaveProperty('hasCough');
    expect(data.richHistory).not.toHaveProperty('symptoms');
    expect(data.hasDiabetes).toBe(true);
  });
});
