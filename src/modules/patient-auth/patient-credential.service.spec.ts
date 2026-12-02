import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { UsernameGeneratorService } from '../security/username-generator.service';
import { PatientCredentialService } from './patient-credential.service';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { PATIENT_TOKEN_TYPE } from './constants/patient-auth.constant';
import {
  PatientIdentityRaceException,
  PatientLinkedToStaffAccountException,
  PatientLoginIdentityConflictException,
} from './exceptions/patient-auth.exceptions';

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
  /** The linked account is a STAFF member's (the step 1 guard of 2026-12-02). */
  linkedPersonIsStaff?: boolean;
  /** Mobiles of the head(s) this family member is linked to (none = not linked). */
  heads?: string[];
  /** The lab enrolment already exists. */
  existingEnrolment?: boolean;
  /** Phones / emails another login (of a DIFFERENT person) already holds. */
  loginHoldsPhone?: string[];
  loginHoldsEmail?: string[];
}) {
  const created: { phone: string | null; email: string | null } = {
    phone: null,
    email: null,
  };
  const tx = {
    patient: {
      findFirst: jest.fn().mockResolvedValue(opts.patient),
      // `{ count: 1 }` = the link was saved; `{ count: 0 }` = another request got there first.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    person: {
      findFirst: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { phone?: string; email?: string | { equals: string } };
          }) => {
            if (where.phone && opts.heldPhones?.includes(where.phone)) {
              return Promise.resolve({ id: 'someone-else' });
            }
            // the service matches an email without regard to letter case
            const asked =
              typeof where.email === 'string'
                ? where.email
                : where.email?.equals;
            if (
              asked &&
              opts.heldEmails?.some(
                (h) => h.toLowerCase() === asked.toLowerCase(),
              )
            ) {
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
      findUnique: jest
        .fn()
        .mockResolvedValue({ isStaff: opts.linkedPersonIsStaff ?? false }),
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
      findFirst: jest.fn().mockImplementation(
        ({
          where,
        }: {
          where: {
            phone?: string;
            email?: string | { equals: string };
            personId?: unknown;
          };
        }) => {
          // The "does ANOTHER login hold this handle" check made when a login is created.
          if (where.personId) {
            if (where.phone && opts.loginHoldsPhone?.includes(where.phone)) {
              return Promise.resolve({ id: 'other-login' });
            }
            const asked =
              typeof where.email === 'string'
                ? where.email
                : where.email?.equals;
            if (
              asked &&
              opts.loginHoldsEmail?.some(
                (h) => h.toLowerCase() === asked.toLowerCase(),
              )
            ) {
              return Promise.resolve({ id: 'other-login' });
            }
          }
          return Promise.resolve(null);
        },
      ),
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
    personTenantEnrollment: {
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.existingEnrolment ? { id: 'enr-1' } : null),
      upsert: jest.fn().mockResolvedValue({}),
    },
    refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    patientFamilyLink: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          (opts.heads ?? []).map((m) => ({ patient: { mobile: m } })),
        ),
    },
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
  /**
   * Step 1 (decided 2026-12-02): a patient whose record is linked to a STAFF member's account is
   * left alone. Marking that account "patient" would let the staff password open the patient's
   * records (H25), and a reset would overwrite the staff password (A2).
   */
  describe("a patient linked to a STAFF member's account", () => {
    const staffLinked = () =>
      buildTx({
        patient: row({ personId: 'staff-person' }),
        linkedPerson: { id: 'staff-person', phone: '9876543210', email: null },
        linkedPersonIsStaff: true,
        existingCredentials: {
          id: 'staff-cred',
          phone: '9876543210',
          email: null,
          systemUsername: null,
        },
      });

    const expectNothingWritten = (tx: ReturnType<typeof buildTx>) => {
      expect(tx.person.update).not.toHaveBeenCalled(); // never marked "patient"
      expect(tx.person.create).not.toHaveBeenCalled();
      expect(tx.personCredentials.create).not.toHaveBeenCalled();
      expect(tx.personCredentials.update).not.toHaveBeenCalled(); // password never touched
      expect(tx.personTenantEnrollment.upsert).not.toHaveBeenCalled(); // never enrolled
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled(); // sessions never revoked
    };

    it('enable is refused (409) and nothing is written', async () => {
      const tx = staffLinked();
      const { service } = build(tx);

      await expect(run(service)).rejects.toBeInstanceOf(
        PatientLinkedToStaffAccountException,
      );
      expectNothingWritten(tx);
    });

    it('a RESET is refused too: the staff password is never overwritten (A2)', async () => {
      const tx = staffLinked();
      const { service } = build(tx);

      await expect(
        service.ensureLoginCredentials(TENANT, PATIENT, ACTOR, {
          reset: true,
        }),
      ).rejects.toBeInstanceOf(PatientLinkedToStaffAccountException);
      expectNothingWritten(tx);
    });

    it('the backfill preview refuses it the same way (it is reported, not rolled back as a result)', async () => {
      const tx = staffLinked();
      const { service } = build(tx);

      await expect(
        service.ensureLoginCredentials(TENANT, PATIENT, ACTOR, {
          reset: false,
          dryRun: true,
        }),
      ).rejects.toBeInstanceOf(PatientLinkedToStaffAccountException);
      expectNothingWritten(tx);
    });

    it('answers 409 with a clear code and message', async () => {
      const tx = staffLinked();
      const { service } = build(tx);

      const error = await run(service).catch((e: unknown) => e);

      const e = error as PatientLinkedToStaffAccountException;
      expect(e.getStatus()).toBe(409);
      expect(e.errorCode).toBe('PATIENT_LINKED_TO_STAFF_ACCOUNT');
      const body = e.getResponse() as { error: { message: string } };
      expect(body.error.message).toContain('Nothing was changed');
    });

    it('looks at the linked account BEFORE anything else (no identity lookup, no write happens first)', async () => {
      const tx = staffLinked();
      const { service } = build(tx);

      await run(service).catch(() => undefined);

      expect(tx.person.findUnique).toHaveBeenCalledWith({
        where: { id: 'staff-person' },
        select: { isStaff: true },
      });
      expect(tx.person.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it('a patient linked to a NORMAL (non-staff) account is enabled exactly as before', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-1' }),
        linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
        linkedPersonIsStaff: false,
      });
      const { service } = build(tx);

      const result = await run(service);

      expect(result.personId).toBe('person-1');
      expect(tx.person.update).toHaveBeenCalledWith({
        where: { id: 'person-1' },
        data: { isPatient: true },
      });
      expect(tx.personCredentials.create).toHaveBeenCalledTimes(1);
    });

    it('a patient with NO linked account is not checked at all (she gets her own new identity)', async () => {
      const tx = buildTx({ patient: row({ personId: null }) });
      const { service } = build(tx);

      await run(service);

      expect(tx.person.findUnique).not.toHaveBeenCalled();
      expect(tx.person.create).toHaveBeenCalledTimes(1);
    });
  });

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

    it('logs an email-only identity in with that email (no PTL username), as an email-only patient gets at registration', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-mail', mobile: null }),
        linkedPerson: {
          id: 'person-mail',
          phone: null,
          email: 'mehta@example.com',
        },
      });
      const { service, usernames } = build(tx);

      const result = await run(service);

      expect(usernames.generatePatientUsername).not.toHaveBeenCalled();
      const data = (
        tx.personCredentials.create.mock.calls[0] as [
          { data: Record<string, unknown> },
        ]
      )[0].data;
      expect(data).toMatchObject({
        phone: null,
        email: 'mehta@example.com',
        systemUsername: null,
        isSystemGeneratedUsername: false,
      });
      expect(result.loginIdentifier).toBe('mehta@example.com');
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
      // linked only while the patient still has no identity (guards the race)
      expect(tx.patient.updateMany).toHaveBeenCalledWith({
        where: { id: PATIENT, personId: null },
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

    it('never gives a family member an email, even when it is free', async () => {
      const tx = buildTx({
        patient: row({ isFamilyMember: true, mobile: null }),
        heads: ['9000000001'],
      });
      const { service } = build(tx);

      await run(service);

      const personData = (
        tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(personData.email).toBeNull();
    });

    describe("a family member's own phone", () => {
      const personDataOf = (tx: ReturnType<typeof buildTx>) =>
        (
          tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }]
        )[0].data;

      it('is stored on her identity and is her login when it is valid, differs from her head, and is free', async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '91234 56789' }),
          heads: ['9876543210'], // Amit's number
        });
        const { service, usernames } = build(tx);

        const result = await run(service);

        expect(personDataOf(tx)).toMatchObject({
          phone: '9123456789', // normalised
          email: null,
        });
        expect(usernames.generatePatientUsername).not.toHaveBeenCalled();
        expect(result.loginIdentifier).toBe('9123456789');
      });

      it("is NOT stored when it is the household's (the head's) number: she gets a PTL- username", async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '98765 43210' }),
          heads: ['+91 9876543210'], // same number, different formatting
        });
        const { service, usernames } = build(tx);

        const result = await run(service);

        expect(personDataOf(tx).phone).toBeNull();
        expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
        expect(result.loginIdentifier).toBe('PTL-K7H4M2');
      });

      it('is NOT stored when she shares the number with ANY of her heads', async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '9123456789' }),
          heads: ['9876543210', '9123456789'],
        });
        const { service } = build(tx);

        await run(service);

        expect(personDataOf(tx).phone).toBeNull();
      });

      it('is NOT stored when another identity or login already holds it anywhere (no join, no steal)', async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '9123456789' }),
          heads: ['9876543210'],
          heldPhones: ['9123456789'],
        });
        const { service, usernames } = build(tx);

        const result = await run(service);

        expect(personDataOf(tx).phone).toBeNull();
        expect(tx.person.update).not.toHaveBeenCalled(); // never attaches to the holder
        expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
        expect(result.loginIdentifier).toBe('PTL-K7H4M2');
      });

      it('is NOT stored when she is not linked to any head (her own number cannot be told from the household)', async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '9123456789' }),
          heads: [],
        });
        const { service } = build(tx);

        await run(service);

        expect(personDataOf(tx).phone).toBeNull();
      });

      it('is NOT stored when it is not a valid mobile', async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '12345' }),
          heads: ['9876543210'],
        });
        const { service } = build(tx);

        await run(service);

        expect(personDataOf(tx).phone).toBeNull();
        expect(tx.patientFamilyLink.findMany).not.toHaveBeenCalled(); // no point looking up heads
      });

      it('is only looked up for HER row: the links where she is the member, active only', async () => {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: '9123456789' }),
          heads: ['9876543210'],
        });
        const { service } = build(tx);

        await run(service);

        expect(tx.patientFamilyLink.findMany).toHaveBeenCalledWith({
          where: { memberId: PATIENT, deletedAt: null },
          select: { patient: { select: { mobile: true } } },
        });
      });

      it('does not apply to a patient who already has an identity (kept as is)', async () => {
        const tx = buildTx({
          patient: row({
            isFamilyMember: true,
            personId: 'person-fam',
            mobile: '9123456789',
          }),
          linkedPerson: { id: 'person-fam', phone: null, email: null },
          heads: ['9876543210'],
        });
        const { service } = build(tx);

        const result = await run(service);

        expect(tx.person.create).not.toHaveBeenCalled();
        expect(result.loginIdentifier).toBe('PTL-K7H4M2');
      });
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

  describe('two requests racing to give the same patient its first identity', () => {
    /** A service whose transactions run against the given mock clients, one per attempt. */
    const buildSequential = (...txs: ReturnType<typeof buildTx>[]) => {
      const withTenant = jest.fn();
      for (const t of txs) {
        withTenant.mockImplementationOnce(
          (_tenantId: string, fn: (c: unknown) => Promise<unknown>) => fn(t),
        );
      }
      const service = new PatientCredentialService(
        { withTenant } as unknown as PrismaService,
        {
          hash: jest.fn().mockResolvedValue('hashed-temp'),
        } as unknown as PasswordService,
        {
          generatePatientUsername: jest.fn().mockResolvedValue('PTL-K7H4M2'),
        } as unknown as UsernameGeneratorService,
      );
      return { service, withTenant };
    };

    /** An attempt that reads the patient with no identity but loses the link to another request. */
    const losingAttempt = () => {
      const tx = buildTx({ patient: row({ isFamilyMember: true }) });
      tx.patient.updateMany.mockResolvedValue({ count: 0 });
      return tx;
    };

    it('retries after losing, and reuses the identity the winner created (the loser keeps nothing)', async () => {
      const retry = buildTx({
        patient: row({ isFamilyMember: true, personId: 'person-won' }),
        linkedPerson: { id: 'person-won', phone: null, email: null },
        existingCredentials: {
          id: 'cred-won',
          phone: null,
          email: null,
          systemUsername: 'PTL-WINNR1',
        },
      });
      const { service, withTenant } = buildSequential(losingAttempt(), retry);

      const result = await run(service);

      expect(withTenant).toHaveBeenCalledTimes(2);
      expect(retry.person.create).not.toHaveBeenCalled();
      expect(retry.personCredentials.create).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        personId: 'person-won',
        credentialsAlreadyExisted: true,
        loginIdentifier: 'PTL-WINNR1',
      });
    });

    it('gives up with a typed 409 when it keeps losing', async () => {
      const { service, withTenant } = buildSequential(
        losingAttempt(),
        losingAttempt(),
        losingAttempt(),
      );

      await expect(run(service)).rejects.toBeInstanceOf(
        PatientIdentityRaceException,
      );
      expect(withTenant).toHaveBeenCalledTimes(3);
    });
  });
});

/**
 * Edge cases added by the 2026-11-28 edge-case round: lookups the earlier tests did not
 * hit (deleted patient, retry limits, odd family numbers, email case). G2 (email case) is fixed and covered here.
 */
describe('PatientCredentialService — edge cases', () => {
  const personDataOf = (tx: ReturnType<typeof buildTx>) =>
    (tx.person.create.mock.calls[0] as [{ data: Record<string, unknown> }])[0]
      .data;

  it('says "not found" for a patient that does not exist or was deleted, and writes nothing', async () => {
    const tx = buildTx({ patient: null });
    const { service } = build(tx);

    await expect(run(service)).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.person.create).not.toHaveBeenCalled();
    expect(tx.personCredentials.create).not.toHaveBeenCalled();
    expect(tx.personTenantEnrollment.upsert).not.toHaveBeenCalled();
  });

  it("only ever reads an ACTIVE patient of the caller's own lab", async () => {
    const tx = buildTx({ patient: row() });
    const { service } = build(tx);

    await run(service);

    expect(tx.patient.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: PATIENT, tenantId: TENANT, deletedAt: null },
      }),
    );
  });

  it('a reset on a patient with NO login yet creates one (not an update of nothing)', async () => {
    const tx = buildTx({
      patient: row({ personId: 'person-1' }),
      linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
    });
    const { service } = build(tx);

    const result = await service.ensureLoginCredentials(
      TENANT,
      PATIENT,
      ACTOR,
      {
        reset: true,
      },
    );

    expect(tx.personCredentials.create).toHaveBeenCalledTimes(1);
    expect(tx.personCredentials.update).not.toHaveBeenCalled();
    expect(result.tempPassword).not.toBeNull();
  });

  it('a reset also clears a lock and the failed-attempt counter, so a locked patient can sign in with the temp password', async () => {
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

    await service.ensureLoginCredentials(TENANT, PATIENT, ACTOR, {
      reset: true,
    });

    expect(tx.personCredentials.update).toHaveBeenCalledWith({
      where: { personId: 'person-1' },
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      data: expect.objectContaining({
        isTempPassword: true,
        failedAttempts: 0,
        lockedUntil: null,
      }),
    });
  });

  it('stops after 3 tries when every generated username is taken (no endless loop) and answers with the typed 409', async () => {
    const tx = buildTx({ patient: row({ mobile: null, email: null }) });
    tx.personCredentials.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['person_credentials_system_username_key'] },
      }),
    );
    const { service, usernames } = build(tx);

    await expect(run(service)).rejects.toBeInstanceOf(
      PatientLoginIdentityConflictException,
    );
    expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(3);
  });

  it('does not retry a phone/email clash (a retry cannot fix it)', async () => {
    const tx = buildTx({ patient: row() });
    tx.person.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['persons_email_key'] },
      }),
    );
    const { service } = build(tx);

    await expect(run(service)).rejects.toBeInstanceOf(
      PatientLoginIdentityConflictException,
    );
    expect(tx.person.create).toHaveBeenCalledTimes(1);
  });

  it('does not swallow an unexpected database error as a "conflict"', async () => {
    const tx = buildTx({ patient: row() });
    tx.person.create.mockRejectedValue(new Error('connection reset'));
    const { service } = build(tx);

    await expect(run(service)).rejects.toThrow('connection reset');
  });

  describe("a family member's number (more cases)", () => {
    it('is her own when her head has NO number at all', async () => {
      const tx = buildTx({
        patient: row({ isFamilyMember: true, mobile: '9123456789' }),
        heads: [null as unknown as string],
      });
      const { service } = build(tx);

      await run(service);

      expect(personDataOf(tx).phone).toBe('9123456789');
    });

    it('is NOT used when she is linked to two heads and matches the SECOND one', async () => {
      const tx = buildTx({
        patient: row({ isFamilyMember: true, mobile: '9123456789' }),
        heads: ['9876543210', '+91 91234-56789'],
      });
      const { service } = build(tx);

      await run(service);

      expect(personDataOf(tx).phone).toBeNull();
    });

    it("is NOT used when she is not linked to any head (her own number cannot be told from the household's)", async () => {
      const tx = buildTx({
        patient: row({ isFamilyMember: true, mobile: '9123456789' }),
        heads: [],
      });
      const { service } = build(tx);

      await run(service);

      expect(personDataOf(tx).phone).toBeNull();
    });

    it('is NOT used when it is only 9 digits or starts with 5', async () => {
      for (const bad of ['912345678', '5123456789']) {
        const tx = buildTx({
          patient: row({ isFamilyMember: true, mobile: bad }),
          heads: ['9876543210'],
        });
        const { service } = build(tx);

        await run(service);

        expect(personDataOf(tx).phone).toBeNull();
      }
    });

    it('is NOT used when a LOGIN (not just a person) already holds it', async () => {
      const tx = buildTx({
        patient: row({ isFamilyMember: true, mobile: '9123456789' }),
        heads: ['9876543210'],
      });
      tx.personCredentials.findFirst.mockResolvedValue({ id: 'login-x' });
      const { service } = build(tx);

      await run(service);

      expect(personDataOf(tx).phone).toBeNull();
    });
  });

  describe('email handling for a patient with no identity yet', () => {
    it('trims the email before storing it', async () => {
      const tx = buildTx({
        patient: row({ mobile: null, email: '  riya@example.com  ' }),
      });
      const { service } = build(tx);

      await run(service);

      expect(personDataOf(tx).email).toBe('riya@example.com');
    });

    it('a whitespace-only email is no email (generated username instead)', async () => {
      const tx = buildTx({ patient: row({ mobile: null, email: '   ' }) });
      const { service, usernames } = build(tx);

      await run(service);

      expect(personDataOf(tx).email).toBeNull();
      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
    });

    it('an email held in a different CASE counts as held (G2)', async () => {
      const tx = buildTx({
        patient: row({ mobile: null, email: 'RIYA@EXAMPLE.COM' }),
      });
      const holds = (where: { email?: unknown }) =>
        where.email === 'riya@example.com' ||
        (where.email as { mode?: string } | undefined)?.mode === 'insensitive';
      tx.person.findFirst.mockImplementation(
        ({ where }: { where: { email?: unknown } }) =>
          Promise.resolve(holds(where) ? { id: 'someone-else' } : null),
      );
      const { service } = build(tx);

      await run(service);

      expect(personDataOf(tx).email).toBeNull();
    });
  });
  describe('a handle another login already holds (F5, decided 2026-11-30)', () => {
    const linked = (phone: string | null, email: string | null) => ({
      patient: row({ personId: 'person-1' }),
      linkedPerson: { id: 'person-1', phone, email },
    });
    const createdData = (tx: ReturnType<typeof buildTx>) =>
      (
        tx.personCredentials.create.mock.calls[0] as [
          { data: Record<string, unknown> },
        ]
      )[0].data;

    it('leaves a held PHONE off and signs her in by her email instead (no failure)', async () => {
      const tx = buildTx({
        ...linked('9876543210', 'meena@example.com'),
        loginHoldsPhone: ['9876543210'],
      });
      const { service, usernames } = build(tx);

      const result = await run(service);

      expect(createdData(tx)).toMatchObject({
        phone: null,
        email: 'meena@example.com',
        systemUsername: null,
      });
      expect(usernames.generatePatientUsername).not.toHaveBeenCalled();
      expect(result.loginIdentifier).toBe('meena@example.com');
      expect(result.handleFallback).toBe(true);
    });

    it('gives a generated PTL- name when the phone is held and she has no email', async () => {
      const tx = buildTx({
        ...linked('9876543210', null),
        loginHoldsPhone: ['9876543210'],
      });
      const { service, usernames } = build(tx);

      const result = await run(service);

      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
      expect(createdData(tx)).toMatchObject({
        phone: null,
        email: null,
        systemUsername: 'PTL-K7H4M2',
        isSystemGeneratedUsername: true,
      });
      expect(result.loginIdentifier).toBe('PTL-K7H4M2');
      expect(result.handleFallback).toBe(true);
    });

    it('keeps the phone and drops a held EMAIL (any letter case)', async () => {
      const tx = buildTx({
        ...linked('9876543210', 'Meena@Example.com'),
        loginHoldsEmail: ['meena@example.com'],
      });
      const { service } = build(tx);

      const result = await run(service);

      expect(createdData(tx)).toMatchObject({
        phone: '9876543210',
        email: null,
      });
      expect(result.handleFallback).toBe(true);
    });

    it('gives a PTL- name when BOTH the phone and the email are held', async () => {
      const tx = buildTx({
        ...linked('9876543210', 'meena@example.com'),
        loginHoldsPhone: ['9876543210'],
        loginHoldsEmail: ['meena@example.com'],
      });
      const { service, usernames } = build(tx);

      await run(service);

      expect(usernames.generatePatientUsername).toHaveBeenCalledTimes(1);
      expect(createdData(tx)).toMatchObject({ phone: null, email: null });
    });

    it('is not a fallback when nothing is held: the login uses her own phone and email', async () => {
      const tx = buildTx(linked('9876543210', 'meena@example.com'));
      const { service } = build(tx);

      const result = await run(service);

      expect(createdData(tx)).toMatchObject({
        phone: '9876543210',
        email: 'meena@example.com',
      });
      expect(result.handleFallback).toBe(false);
    });

    it("asks only about OTHER people's logins (her own login never counts as a clash)", async () => {
      const tx = buildTx(linked('9876543210', 'meena@example.com'));
      const { service } = build(tx);

      await run(service);

      const asks = (
        tx.personCredentials.findFirst.mock.calls as Array<
          [{ where: { personId?: unknown } }]
        >
      ).map((c) => c[0].where.personId);
      expect(asks).toEqual([{ not: 'person-1' }, { not: 'person-1' }]);
    });

    it('still turns a race (taken at the very same moment) into the typed 409', async () => {
      const tx = buildTx(linked('9876543210', null));
      tx.personCredentials.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['person_credentials_phone_key'] },
        }),
      );
      const { service } = build(tx);

      await expect(run(service)).rejects.toBeInstanceOf(
        PatientLoginIdentityConflictException,
      );
    });
  });

  describe('the shared temporary password is hashed once, not for every patient (F8)', () => {
    it('hashes once for many patients', async () => {
      const tx = buildTx({ patient: row() });
      const { service, passwords } = build(tx);

      await run(service);
      await run(service);
      await run(service);

      expect(passwords.hash).toHaveBeenCalledTimes(1);
      expect(tx.personCredentials.create).toHaveBeenCalledTimes(3);
    });

    it('does not hash at all for a patient who already has a login', async () => {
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
      const { service, passwords } = build(tx);

      await run(service);

      expect(passwords.hash).not.toHaveBeenCalled();
    });

    it('does not remember a failed hash: the next patient tries again', async () => {
      const tx = buildTx({ patient: row() });
      const { service, passwords } = build(tx);
      passwords.hash.mockRejectedValueOnce(new Error('cpu hiccup'));

      await expect(run(service)).rejects.toThrow('cpu hiccup');
      await expect(run(service)).resolves.toBeDefined();

      expect(passwords.hash).toHaveBeenCalledTimes(2);
    });
  });

  describe('the preview runs the same steps as the real run and saves nothing (F7)', () => {
    const preview = (service: PatientCredentialService) =>
      service.ensureLoginCredentials(TENANT, PATIENT, ACTOR, {
        reset: false,
        dryRun: true,
      });

    it('reports what the real run would do, flagged as a preview', async () => {
      const tx = buildTx({ patient: row() });
      const { service } = build(tx);

      const result = await preview(service);

      expect(result).toMatchObject({
        preview: true,
        identityCreated: true,
        credentialsAlreadyExisted: false,
        enrolmentAdded: true,
      });
      // the real run reports the same facts, not flagged as a preview
      const real = await run(service);
      expect(real).toMatchObject({
        preview: false,
        identityCreated: true,
        credentialsAlreadyExisted: false,
        enrolmentAdded: true,
      });
    });

    it('rolls its transaction back: the work is thrown away, never committed', async () => {
      const tx = buildTx({ patient: row() });
      const { service, prisma } = build(tx);

      await preview(service);

      // the transaction callback ended by throwing (that is what makes the database roll back)
      const callback = prisma.withTenant.mock.results[0]!
        .value as Promise<unknown>;
      await expect(callback).rejects.toThrow('rolled back');
    });

    it('sees a missing lab enrolment on a patient who already has a login', async () => {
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

      const result = await preview(service);

      expect(result).toMatchObject({
        credentialsAlreadyExisted: true,
        enrolmentAdded: true,
        identityCreated: false,
      });
    });

    it('sees that the enrolment is already there', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-1' }),
        linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
        existingCredentials: {
          id: 'cred-1',
          phone: '9876543210',
          email: null,
          systemUsername: null,
        },
        existingEnrolment: true,
      });
      const { service } = build(tx);

      const result = await preview(service);

      expect(result.enrolmentAdded).toBe(false);
    });

    it('shows the same fallback the real run would use', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-1' }),
        linkedPerson: {
          id: 'person-1',
          phone: '9876543210',
          email: 'meena@example.com',
        },
        loginHoldsPhone: ['9876543210'],
      });
      const { service } = build(tx);

      const result = await preview(service);

      expect(result).toMatchObject({
        handleFallback: true,
        loginIdentifier: 'meena@example.com',
        preview: true,
      });
    });

    it('fails exactly like the real run when something really cannot be done', async () => {
      const tx = buildTx({ patient: null });
      const { service } = build(tx);

      await expect(preview(service)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('a staff reset ends her existing sessions', () => {
    it('revokes her patient refresh tokens when the password is reset', async () => {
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

      await service.ensureLoginCredentials(TENANT, PATIENT, ACTOR, {
        reset: true,
      });

      expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
        where: {
          personId: 'person-1',
          tokenType: PATIENT_TOKEN_TYPE,
          isRevoked: false,
        },
        data: { isRevoked: true },
      });
    });

    it('leaves her sessions alone when the login is only enabled (not reset)', async () => {
      const tx = buildTx({
        patient: row({ personId: 'person-1' }),
        linkedPerson: { id: 'person-1', phone: '9876543210', email: null },
      });
      const { service } = build(tx);

      await run(service);

      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
    });
  });
});
