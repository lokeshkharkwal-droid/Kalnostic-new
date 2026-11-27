import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { UsernameGeneratorService } from '../security/username-generator.service';
import { PatientCredentialService } from './patient-credential.service';
import { PatientLoginIdentityConflictException } from './exceptions/patient-auth.exceptions';

const TENANT = 'tenant-1';
const PATIENT = 'patient-1';
const ACTOR = 'staff-1';

interface PatientRow {
  id: string;
  personId: string | null;
  branchId: string | null;
  isFamilyMember: boolean;
  salutation: string | null;
  firstName: string;
  middleName: string | null;
  lastName: string | null;
  gender: null;
  bloodGroup: null;
  mobile: string | null;
  email: string | null;
}

const row = (over: Partial<PatientRow> = {}): PatientRow => ({
  id: PATIENT,
  personId: null,
  branchId: 'branch-1',
  isFamilyMember: false,
  salutation: null,
  firstName: 'Chetan',
  middleName: null,
  lastName: 'Rao',
  gender: null,
  bloodGroup: null,
  mobile: '98765 43210',
  email: 'chetan@mail.com',
  ...over,
});

/** A mock Prisma transaction client with the tables the service touches. */
function buildTx(opts: {
  patient: PatientRow | null;
  /** Identities that already hold a phone or email (by value). */
  heldPhones?: string[];
  heldEmails?: string[];
  /** The login already stored for the (linked) person, if any. */
  existingCredentials?: {
    id: string;
    phone: string | null;
    email: string | null;
    systemUsername: string | null;
  } | null;
  linkedPerson?: { id: string; phone: string | null; email: string | null };
}) {
  const created: { phone: string | null; email: string | null } = {
    phone: null,
    email: null,
  };
  const tx = {
    patient: {
      findFirst: jest.fn().mockResolvedValue(opts.patient),
      update: jest.fn().mockResolvedValue({}),
    },
    person: {
      findFirst: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { phone?: string; email?: string } }) => {
            if (where.phone && opts.heldPhones?.includes(where.phone)) {
              return Promise.resolve({ id: 'someone-else' });
            }
            if (where.email && opts.heldEmails?.includes(where.email)) {
              return Promise.resolve({ id: 'someone-else' });
            }
            return Promise.resolve(null);
          },
        ),
      create: jest
        .fn()
        .mockImplementation(
          ({
            data,
          }: {
            data: { phone: string | null; email: string | null };
          }) => {
            created.phone = data.phone;
            created.email = data.email;
            return Promise.resolve({ id: 'person-new' });
          },
        ),
      update: jest.fn().mockResolvedValue({}),
      findUniqueOrThrow: jest.fn().mockImplementation(() =>
        Promise.resolve(
          opts.linkedPerson ?? {
            id: 'person-new',
            phone: created.phone,
            email: created.email,
          },
        ),
      ),
    },
    personCredentials: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(opts.existingCredentials ?? null),
      create: jest.fn().mockImplementation(
        ({
          data,
        }: {
          data: {
            phone: string | null;
            email: string | null;
            systemUsername: string | null;
          };
        }) =>
          Promise.resolve({
            id: 'cred-new',
            phone: data.phone,
            email: data.email,
            systemUsername: data.systemUsername,
          }),
      ),
      update: jest.fn().mockResolvedValue({}),
    },
    personTenantEnrollment: { upsert: jest.fn().mockResolvedValue({}) },
  };
  return tx;
}

function build(tx: ReturnType<typeof buildTx>) {
  const prisma = {
    withTenant: jest.fn(
      (_tenantId: string, fn: (t: unknown) => Promise<unknown>) => fn(tx),
    ),
  };
  const passwords = {
    hash: jest.fn().mockResolvedValue('hashed-temp'),
  };
  const usernames = {
    generatePatientUsername: jest.fn().mockResolvedValue('PTL-K7H4M2'),
  };
  const service = new PatientCredentialService(
    prisma as unknown as PrismaService,
    passwords as unknown as PasswordService,
    usernames as unknown as UsernameGeneratorService,
  );
  return { service, prisma, passwords, usernames };
}

const run = (service: PatientCredentialService) =>
  service.ensureLoginCredentials(TENANT, PATIENT, ACTOR, { reset: false });

describe('PatientCredentialService.ensureLoginCredentials', () => {
  describe('a patient that already has an identity', () => {
    it('keeps it, creates the login on the identity phone, and enrols the lab', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-1' }),
        linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
      });
      const { service } = build(tx);

      const result = await run(service);

      expect(tx.person.create).not.toHaveBeenCalled();
      expect(tx.person.update).toHaveBeenCalledWith({
        where: { id: 'person-1' },
        data: { isPatient: true },
      });
      expect(tx.personCredentials.create).toHaveBeenCalledTimes(1);
      expect(tx.personTenantEnrollment.upsert).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        personId: 'person-1',
        loginIdentifier: '9876543210',
        credentialsAlreadyExisted: false,
      });
    });

    it('keeps an existing login untouched (no new password) and still enrols', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-1' }),
        linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
        existingCredentials: {
          id: 'cred-1',
          phone: '9876543210',
          email: null,
          systemUsername: null,
        },
      });
      const { service } = build(tx);

      const result = await run(service);

      expect(tx.personCredentials.create).not.toHaveBeenCalled();
      expect(tx.personCredentials.update).not.toHaveBeenCalled();
      expect(tx.personTenantEnrollment.upsert).toHaveBeenCalledTimes(1);
      expect(result.tempPassword).toBeNull();
      expect(result.credentialsAlreadyExisted).toBe(true);
    });

    it('gives a linked identity with no phone and no email a generated PTL username', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-fam' }),
        linkedPerson: { id: 'person-fam', phone: null, email: null },
      });
      const { service, usernames } = build(tx);

      const result = await run(service);

      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
      const data = (
        tx.personCredentials.create.mock.calls[0] as [
          { data: Record<string, unknown> },
        ]
      )[0].data;
      expect(data).toMatchObject({
        phone: null,
        email: null,
        systemUsername: 'PTL-K7H4M2',
        isSystemGeneratedUsername: true,
        isTempPassword: true,
      });
      expect(result.loginIdentifier).toBe('PTL-K7H4M2');
    });
  });

  describe('a patient with NO identity (old, migrated, family): explicit action only', () => {
    it('creates a NEW identity with the free phone and email and never attaches to an existing person', async () => {
      const tx = buildTx({ patient: row() });
      const { service } = build(tx);

      const result = await run(service);

      // never updates an existing person (no attach), only creates a new one
      expect(tx.person.update).not.toHaveBeenCalled();
      expect(tx.person.create).toHaveBeenCalledTimes(1);
      expect(tx.patient.update).toHaveBeenCalledWith({
        where: { id: PATIENT },
        data: { personId: 'person-new' },
      });
      const personData = (
        tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(personData).toMatchObject({
        phone: '9876543210', // normalised
        email: 'chetan@mail.com',
        isPatient: true,
        ownerTenantId: TENANT,
      });
      expect(personData).not.toHaveProperty('dateOfBirth'); // estimated DOB is never copied
      expect(result.loginIdentifier).toBe('9876543210');
    });

    it('when the phone is held by another identity, leaves the phone off and does NOT join that person', async () => {
      const tx = buildTx({
        patient: row({ email: null }),
        heldPhones: ['9876543210'],
      });
      const { service, usernames } = build(tx);

      const result = await run(service);

      const personData = (
        tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(personData.phone).toBeNull();
      expect(tx.person.update).not.toHaveBeenCalled(); // not attached to the holder
      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
      expect(result.loginIdentifier).toBe('PTL-K7H4M2');
    });

    it('when the phone is held but the email is free, uses the email as the login handle', async () => {
      const tx = buildTx({
        patient: row(),
        heldPhones: ['9876543210'],
      });
      const { service, usernames } = build(tx);

      const result = await run(service);

      expect(usernames.generatePatientUsername).not.toHaveBeenCalled();
      expect(result.loginIdentifier).toBe('chetan@mail.com');
    });

    it('when the email is held by another identity, leaves the email off (no failed registration, no attach)', async () => {
      const tx = buildTx({
        patient: row({ mobile: null }),
        heldEmails: ['chetan@mail.com'],
      });
      const { service, usernames } = build(tx);

      await run(service);

      const personData = (
        tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(personData.email).toBeNull();
      expect(tx.person.update).not.toHaveBeenCalled();
      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
    });

    it('gives a patient with no phone and no email a generated username (no error)', async () => {
      const tx = buildTx({ patient: row({ mobile: null, email: null }) });
      const { service, usernames } = build(tx);

      const result = await run(service);

      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
      expect(result.loginIdentifier).toBe('PTL-K7H4M2');
    });

    it('treats an invalid phone as no phone', async () => {
      const tx = buildTx({ patient: row({ mobile: '12345', email: null }) });
      const { service, usernames } = build(tx);

      await run(service);

      const personData = (
        tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(personData.phone).toBeNull();
      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
    });

    it("never gives a family member's identity a phone or email, even when they are free", async () => {
      const tx = buildTx({ patient: row({ isFamilyMember: true }) });
      const { service, usernames } = build(tx);

      const result = await run(service);

      const personData = (
        tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(personData.phone).toBeNull();
      expect(personData.email).toBeNull();
      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
      expect(result.loginIdentifier).toBe('PTL-K7H4M2');
    });
  });

  it('uses the shared temp password hash and flags the login as temporary', async () => {
    const tx = buildTx({ patient: row() });
    const { service, passwords } = build(tx);

    await run(service);

    expect(passwords.hash).toHaveBeenCalledTimes(1);
    const data = (
      tx.personCredentials.create.mock.calls[0] as [
        { data: Record<string, unknown> },
      ]
    )[0].data;
    expect(data).toMatchObject({
      passwordHash: 'hashed-temp',
      isTempPassword: true,
    });
  });

  it('resets an existing login to the temp password when asked', async () => {
    const tx = buildTx({
      patient: row({ personId: 'person-1' }),
      linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
      existingCredentials: {
        id: 'cred-1',
        phone: '9876543210',
        email: null,
        systemUsername: null,
      },
    });
    const { service } = build(tx);

    const result = await service.ensureLoginCredentials(
      TENANT,
      PATIENT,
      ACTOR,
      { reset: true },
    );

    expect(tx.personCredentials.update).toHaveBeenCalledWith({
      where: { personId: 'person-1' },
      data: {
        passwordHash: 'hashed-temp',
        isTempPassword: true,
        failedAttempts: 0,
        lockedUntil: null,
      },
    });
    expect(result.tempPassword).not.toBeNull();
  });

  it('retries with a fresh username when a generated one is taken at the same moment', async () => {
    const tx = buildTx({ patient: row({ mobile: null, email: null }) });
    const collision = new Prisma.PrismaClientKnownRequestError('unique', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['system_username'] },
    });
    tx.personCredentials.create
      .mockRejectedValueOnce(collision)
      .mockImplementation(
        ({ data }: { data: { systemUsername: string | null } }) =>
          Promise.resolve({
            id: 'cred-new',
            phone: null,
            email: null,
            systemUsername: data.systemUsername,
          }),
      );
    const { service, usernames } = build(tx);
    usernames.generatePatientUsername
      .mockResolvedValueOnce('PTL-AAAAAA')
      .mockResolvedValueOnce('PTL-BBBBBB');

    const result = await run(service);

    expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(2);
    expect(result.loginIdentifier).toBe('PTL-BBBBBB');
  });

  it('maps a phone or email taken at the same moment to a typed 409, not a raw error', async () => {
    const tx = buildTx({ patient: row() });
    tx.person.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['persons_phone_key'] },
      }),
    );
    const { service } = build(tx);

    await expect(run(service)).rejects.toBeInstanceOf(
      PatientLoginIdentityConflictException,
    );
  });
});
