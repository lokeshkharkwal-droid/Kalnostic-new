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
    patient: { create: jest.Mock };
    patientFamilyLink: { create: jest.Mock };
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
      },
      patientFamilyLink: { create: jest.fn().mockResolvedValue({ id: 'l1' }) },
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
