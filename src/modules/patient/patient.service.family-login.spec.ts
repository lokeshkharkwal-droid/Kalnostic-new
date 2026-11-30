import { EventEmitter2 } from '@nestjs/event-emitter';
import { Relationship } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';

const TENANT = 't1';
const ANCHOR = 'amit';

/**
 * A family member gets her own portal login when staff add her (decided
 * 2026-11-26): a new identity with no phone and no email and a generated `PTL-`
 * username. The family card reads that username back.
 */
describe('PatientService — family member own login', () => {
  let tx: {
    patient: { create: jest.Mock; updateMany: jest.Mock };
    patientFamilyLink: { create: jest.Mock; findFirst: jest.Mock };
  };
  let prisma: {
    withTenant: jest.Mock;
    tenant: { findUnique: jest.Mock };
    patient: { findFirst: jest.Mock };
    patientFamilyLink: { findMany: jest.Mock };
    personCredentials: { findMany: jest.Mock };
  };
  let credentials: { ensureLoginCredentials: jest.Mock };
  let service: PatientService;

  beforeEach(() => {
    tx = {
      patient: {
        create: jest.fn().mockResolvedValue({ id: 'riya', branchId: 'b1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      patientFamilyLink: {
        create: jest.fn().mockResolvedValue({ id: 'l1' }),
        findFirst: jest.fn().mockResolvedValue(null), // no recent identical request
      },
    };
    prisma = {
      withTenant: jest.fn((_t: string, fn: (t: unknown) => unknown) => fn(tx)),
      tenant: { findUnique: jest.fn().mockResolvedValue({ settings: null }) },
      patient: {
        findFirst: jest.fn().mockResolvedValue({ id: ANCHOR, branchId: 'b1' }),
      },
      patientFamilyLink: { findMany: jest.fn() },
      personCredentials: { findMany: jest.fn().mockResolvedValue([]) },
    };
    credentials = {
      ensureLoginCredentials: jest
        .fn()
        .mockResolvedValue({ loginIdentifier: 'PTL-K7H4M2' }),
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      credentials as unknown as PatientCredentialService,
    );
  });

  const dto = {
    name: 'Riya',
    mobile: '9876543210',
    relationship: Relationship.DAUGHTER,
  };

  describe('addFamilyMember', () => {
    it('saves the member and link, then creates her own login through the credential service', async () => {
      const result = await service.addFamilyMember(TENANT, ANCHOR, dto, {
        branchId: 'b1',
        actorId: 'staff-1',
      });

      expect(credentials.ensureLoginCredentials).toHaveBeenCalledWith(
        TENANT,
        'riya', // the NEW member, not the head
        'staff-1',
        { reset: false },
      );
      expect(result.portalLogin).toEqual({ username: 'PTL-K7H4M2' });
      expect(result.member).toMatchObject({ id: 'riya' });
      expect(result.link).toMatchObject({ id: 'l1' });
    });

    it('creates the member row as a family member with NO identity of its own at this step', async () => {
      await service.addFamilyMember(TENANT, ANCHOR, dto, { branchId: 'b1' });

      const data = (
        tx.patient.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(data.isFamilyMember).toBe(true);
      expect(data).not.toHaveProperty('personId'); // the identity is made by the credential service, never copied from the head
    });

    it('never returns the temporary password', async () => {
      credentials.ensureLoginCredentials.mockResolvedValue({
        loginIdentifier: 'PTL-K7H4M2',
        tempPassword: 'secret-should-not-leak',
      });

      const result = await service.addFamilyMember(TENANT, ANCHOR, dto, {
        branchId: 'b1',
      });

      expect(JSON.stringify(result)).not.toContain('secret-should-not-leak');
    });

    it('still saves the member and link when the login cannot be created, and says so with a null login', async () => {
      credentials.ensureLoginCredentials.mockRejectedValue(new Error('boom'));

      const result = await service.addFamilyMember(TENANT, ANCHOR, dto, {
        branchId: 'b1',
      });

      expect(result.member).toMatchObject({ id: 'riya' });
      expect(result.link).toMatchObject({ id: 'l1' });
      expect(result.portalLogin).toBeNull();
    });
  });

  describe('addFamilyMember — a double submit', () => {
    const ctx = { branchId: 'b1', actorId: 'staff-1' };
    const existing = {
      id: 'l-first',
      patientId: ANCHOR,
      memberId: 'riya-first',
      relationship: Relationship.DAUGHTER,
      member: { id: 'riya-first', firstName: 'Riya', branchId: 'b1' },
    };

    it('locks the head row first, then checks for an identical recent request', async () => {
      await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

      expect(tx.patient.updateMany).toHaveBeenCalledWith({
        where: { id: ANCHOR, tenantId: TENANT },
        data: { updatedAt: expect.any(Date) as unknown },
      });
      expect(tx.patient.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.patientFamilyLink.findFirst.mock.invocationCallOrder[0]!,
      );
    });

    it('looks for the same head, relationship, name (any case), mobile and a recent link', async () => {
      await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

      const where = (
        tx.patientFamilyLink.findFirst.mock.calls[0] as [
          { where: Record<string, unknown> },
        ]
      )[0].where;
      expect(where).toMatchObject({
        tenantId: TENANT,
        patientId: ANCHOR,
        deletedAt: null,
        relationship: Relationship.DAUGHTER,
        createdAt: { gte: expect.any(Date) as unknown },
        member: {
          deletedAt: null,
          mobile: '9876543210',
          firstName: { equals: 'Riya', mode: 'insensitive' },
        },
      });
    });

    it('returns the member the first request saved, and creates no second member, link or login', async () => {
      tx.patientFamilyLink.findFirst.mockResolvedValue(existing);

      const result = await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

      expect(tx.patient.create).not.toHaveBeenCalled();
      expect(tx.patientFamilyLink.create).not.toHaveBeenCalled();
      expect(result.member).toMatchObject({ id: 'riya-first' });
      expect(result.link).toMatchObject({ id: 'l-first' });
      // the login call is idempotent: it returns the existing member's own login
      expect(credentials.ensureLoginCredentials).toHaveBeenCalledWith(
        TENANT,
        'riya-first',
        'staff-1',
        { reset: false },
      );
      expect(result.portalLogin).toEqual({ username: 'PTL-K7H4M2' });
      expect(JSON.stringify(result.link)).not.toContain('"member"');
    });

    it('still adds a different person (no identical recent request found)', async () => {
      const result = await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

      expect(tx.patient.create).toHaveBeenCalledTimes(1);
      expect(tx.patientFamilyLink.create).toHaveBeenCalledTimes(1);
      expect(result.member).toMatchObject({ id: 'riya' });
    });
  });

  describe('findFamilyMembers (the family card)', () => {
    const person = (id: string, personId: string | null) => ({
      id,
      firstName: id,
      lastName: null,
      age: null,
      ageType: null,
      mobile: '9876543210',
      umId: null,
      gender: null,
      personId,
    });

    it("returns the member's own username, and null for a member with no generated login", async () => {
      prisma.patientFamilyLink.findMany.mockResolvedValue([
        {
          id: 'l1',
          patientId: ANCHOR,
          memberId: 'riya',
          relationship: Relationship.DAUGHTER,
          patient: person(ANCHOR, 'person-amit'),
          member: person('riya', 'person-riya'),
        },
        {
          id: 'l2',
          patientId: ANCHOR,
          memberId: 'old',
          relationship: Relationship.SON,
          patient: person(ANCHOR, 'person-amit'),
          member: person('old', null), // an older family row with no identity
        },
      ]);
      prisma.personCredentials.findMany.mockResolvedValue([
        { personId: 'person-riya', systemUsername: 'PTL-K7H4M2' },
      ]);

      const list = await service.findFamilyMembers(TENANT, ANCHOR);

      expect(list.map((x) => [x.member.id, x.member.portalUsername])).toEqual([
        ['riya', 'PTL-K7H4M2'],
        ['old', null],
      ]);
      // only generated usernames are looked up, never a phone or email login
      expect(prisma.personCredentials.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            personId: { in: ['person-riya'] },
            isSystemGeneratedUsername: true,
          }) as unknown,
        }),
      );
      // the internal person id is not exposed
      expect(JSON.stringify(list)).not.toContain('personId');
      expect(JSON.stringify(list)).not.toContain('person-riya');
    });

    it('skips the credentials lookup when nobody on the card has an identity', async () => {
      prisma.patientFamilyLink.findMany.mockResolvedValue([
        {
          id: 'l1',
          patientId: ANCHOR,
          memberId: 'old',
          relationship: Relationship.SON,
          patient: person(ANCHOR, null),
          member: person('old', null),
        },
      ]);

      const list = await service.findFamilyMembers(TENANT, ANCHOR);

      expect(prisma.personCredentials.findMany).not.toHaveBeenCalled();
      expect(list[0]!.member.portalUsername).toBeNull();
    });
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access */
/**
 * Add Family Member — edge cases (2026-11-28 edge-case round). Same mocks as the family
 * login spec; these pin down the double-submit rule and what the screen is told.
 */
describe('PatientService.addFamilyMember — edge cases', () => {
  let tx: {
    patient: { create: jest.Mock; updateMany: jest.Mock };
    patientFamilyLink: { create: jest.Mock; findFirst: jest.Mock };
  };
  let prisma: {
    withTenant: jest.Mock;
    tenant: { findUnique: jest.Mock };
    patient: { findFirst: jest.Mock };
  };
  let credentials: { ensureLoginCredentials: jest.Mock };
  let service: PatientService;
  const ctx = { branchId: 'b1', actorId: 'staff-1' };
  const dto = {
    name: 'Riya',
    mobile: '9876543210',
    relationship: Relationship.DAUGHTER,
  };

  beforeEach(() => {
    tx = {
      patient: {
        create: jest.fn().mockResolvedValue({ id: 'riya', branchId: 'b1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      patientFamilyLink: {
        create: jest.fn().mockResolvedValue({ id: 'l1' }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    prisma = {
      withTenant: jest.fn((_t: string, fn: (t: unknown) => unknown) => fn(tx)),
      tenant: { findUnique: jest.fn().mockResolvedValue({ settings: null }) },
      patient: {
        findFirst: jest.fn().mockResolvedValue({ id: ANCHOR, branchId: 'b1' }),
      },
    };
    credentials = {
      ensureLoginCredentials: jest
        .fn()
        .mockResolvedValue({ loginIdentifier: 'PTL-K7H4M2' }),
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      credentials as unknown as PatientCredentialService,
    );
  });

  const repeatWhere = (): Record<string, any> =>
    (
      tx.patientFamilyLink.findFirst.mock.calls[0] as [
        { where: Record<string, any> },
      ]
    )[0].where;

  it('the "same request just now" check ignores an UNLINKED member and anything older than 30 seconds', async () => {
    await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

    const where = repeatWhere();
    expect(where.deletedAt).toBeNull(); // an unlinked member is not a repeat
    expect(where.member.deletedAt).toBeNull(); // a deleted member is not a repeat
    const since = (where.createdAt as { gte: Date }).gte.getTime();
    const windowMs = Date.now() - since;
    expect(windowMs).toBeGreaterThan(29_000);
    expect(windowMs).toBeLessThan(31_500);
  });

  it('matches the name without regard to case, the number as typed, and the relationship exactly', async () => {
    await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

    const where = repeatWhere();
    expect(where.relationship).toBe(Relationship.DAUGHTER);
    expect(where.member.mobile).toBe('9876543210');
    expect(where.member.firstName).toEqual({
      equals: 'Riya',
      mode: 'insensitive',
    });
  });

  it('does not look at the age, so the same name/number/relationship with another age within 30s is the earlier member', async () => {
    await service.addFamilyMember(TENANT, ANCHOR, { ...dto, age: 9 }, ctx);

    expect(JSON.stringify(repeatWhere())).not.toContain('age');
  });

  it('locks the head row BEFORE looking for a repeat, so two simultaneous requests are serialised', async () => {
    const order: string[] = [];
    tx.patient.updateMany.mockImplementation(() => {
      order.push('lock');
      return Promise.resolve({ count: 1 });
    });
    tx.patientFamilyLink.findFirst.mockImplementation(() => {
      order.push('look');
      return Promise.resolve(null);
    });

    await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

    expect(order).toEqual(['lock', 'look']);
  });

  it('a repeated request returns the earlier member and creates nothing new', async () => {
    tx.patientFamilyLink.findFirst.mockResolvedValue({
      id: 'l0',
      member: { id: 'riya-0' },
    });

    const result = await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

    expect(tx.patient.create).not.toHaveBeenCalled();
    expect(tx.patientFamilyLink.create).not.toHaveBeenCalled();
    expect(result.member).toMatchObject({ id: 'riya-0' });
    expect(credentials.ensureLoginCredentials).toHaveBeenCalledWith(
      TENANT,
      'riya-0',
      'staff-1',
      { reset: false },
    );
  });

  it('a failed login creation never loses the member: she is saved and the screen is told there is no login yet', async () => {
    credentials.ensureLoginCredentials.mockRejectedValue(new Error('boom'));

    const result = await service.addFamilyMember(TENANT, ANCHOR, dto, ctx);

    expect(result.member).toMatchObject({ id: 'riya' });
    expect(result.portalLogin).toBeNull();
  });

  it('an unknown head is refused before anything is written', async () => {
    prisma.patient.findFirst.mockResolvedValue(null);

    await expect(
      service.addFamilyMember(TENANT, 'ghost', dto, ctx),
    ).rejects.toBeDefined();
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it("the member inherits the head's branch and carries no tenant or branch from the request body", async () => {
    await service.addFamilyMember(TENANT, ANCHOR, dto, {
      branchId: 'some-other-branch',
      actorId: 'staff-1',
    });

    const data = (
      tx.patient.create.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(data.branchId).toBe('b1');
    expect(data.tenantId).toBe(TENANT);
  });
});

/* eslint-enable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access */
