/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { ExternalIdFormat } from '@prisma/client';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import { CreatePatientDto } from './dto/create-patient.dto';
import {
  PatientEmailConflictException,
  PatientMobileConflictException,
  PatientMobileHeldByAnotherAccountException,
} from './exceptions/patient.exceptions';

/**
 * Edge cases around how a patient's phone and email become a portal login: registration
 * lookups, edits, and Add Family Member. Found by the 2026-11-28 edge-case round; the
 * `it.failing` tests mark real gaps still open (they pass while the gap exists, and turn RED once it
 * is fixed: then delete `.failing`).
 */
describe('PatientService — registration identity lookups (edge cases)', () => {
  let txMock: {
    patient: { create: jest.Mock };
    person: { create: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
    medicalHistory: { createMany: jest.Mock; findMany: jest.Mock };
  };
  let emitMock: jest.Mock;
  let prismaMock: {
    withTenant: jest.Mock;
    person: { findFirst: jest.Mock };
    personCredentials: { findFirst: jest.Mock };
    patient: { findFirst: jest.Mock };
  };
  let service: PatientService;
  const base: CreatePatientDto = { firstName: 'Riya', umId: 'MANUAL-1' };
  const ctx = { branchId: 'b1', actorId: 'u1' };

  beforeEach(() => {
    txMock = {
      patient: { create: jest.fn().mockResolvedValue({ id: 'p1' }) },
      person: {
        create: jest.fn().mockResolvedValue({ id: 'person-new' }),
        findUnique: jest.fn().mockResolvedValue({ email: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      medicalHistory: {
        createMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    emitMock = jest.fn().mockResolvedValue([]);
    prismaMock = {
      withTenant: jest.fn((_t: string, fn: (tx: unknown) => unknown) =>
        fn(txMock),
      ),
      person: { findFirst: jest.fn().mockResolvedValue(null) },
      personCredentials: { findFirst: jest.fn().mockResolvedValue(null) },
      patient: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {
        getConfiguredFormat: jest.fn().mockResolvedValue(ExternalIdFormat.NONE),
      } as unknown as ExternalIdService,
      {
        emitAsync: emitMock,
      } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  const personWhere = (call: number): Record<string, unknown> =>
    (
      prismaMock.person.findFirst.mock.calls[call] as [
        { where: Record<string, unknown> },
      ]
    )[0].where;

  it.each(['+91 98765 43210', '+919876543210', '98765-43210', '09876543210'])(
    'looks the phone up by its normalised form when it is typed as %s',
    async (typed) => {
      await service.create('t1', { ...base, mobile: typed }, ctx);

      // the Person is searched by the 10-digit key, never by the raw string
      expect(personWhere(0)).toMatchObject({ phone: '9876543210' });
    },
  );

  it('stores the new Person under the normalised number while the patient row keeps what was typed', async () => {
    await service.create('t1', { ...base, mobile: '+91 98765 43210' }, ctx);

    expect(txMock.person.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ phone: '9876543210' }),
      }),
    );
    expect(txMock.patient.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ mobile: '+91 98765 43210' }),
      }),
    );
  });

  it('refuses the same number in this lab even when the earlier row was written with other formatting', async () => {
    prismaMock.person.findFirst.mockResolvedValueOnce({ id: 'person-1' });
    prismaMock.patient.findFirst.mockResolvedValue({ id: 'earlier' });

    await expect(
      service.create('t1', { ...base, mobile: '9876543210' }, ctx),
    ).rejects.toBeInstanceOf(PatientMobileConflictException);
  });

  it('links to the existing identity when the number is held by another lab only', async () => {
    prismaMock.person.findFirst.mockResolvedValueOnce({ id: 'person-9' });

    await service.create('t1', { ...base, mobile: '9876543210' }, ctx);

    expect(txMock.person.create).not.toHaveBeenCalled();
    expect(txMock.patient.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ personId: 'person-9' }),
      }),
    );
  });

  describe('a DRAFT patient gets her account but NO login and no lab enrolment yet (decided 2026-12-02)', () => {
    const names = () => emitMock.mock.calls.map((c: unknown[]) => c[0]);

    it('a DRAFT raises no patient.created, so the automatic onboarding never runs', async () => {
      await service.create(
        't1',
        { ...base, mobile: '9876543210', status: 'DRAFT' } as never,
        ctx,
      );

      expect(names()).not.toContain('patient.created');
    });

    it('a DRAFT still gets her account (identity), exactly as before', async () => {
      await service.create(
        't1',
        { ...base, mobile: '9876543210', status: 'DRAFT' } as never,
        ctx,
      );

      expect(txMock.person.create).toHaveBeenCalledTimes(1);
      expect(txMock.patient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            personId: 'person-new',
            status: 'DRAFT',
          }),
        }),
      );
    });

    it('a DRAFT on a number an existing person holds links to that account and creates no second one', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({ id: 'person-9' });

      await service.create(
        't1',
        { ...base, mobile: '9876543210', status: 'DRAFT' } as never,
        ctx,
      );

      expect(txMock.person.create).not.toHaveBeenCalled();
      expect(txMock.patient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ personId: 'person-9' }),
        }),
      );
      expect(names()).not.toContain('patient.created'); // and she is not enrolled in this lab yet
    });

    it('a DRAFT on a staff number still returns the staff flag (the screen shows it at draft save)', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({
        id: 'staff-person',
        isStaff: true,
      });

      const result = await service.create(
        't1',
        { ...base, mobile: '9876543210', status: 'DRAFT' } as never,
        ctx,
      );

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'STAFF_ACCOUNT',
      });
    });

    it('a normal registration (CREATED, or no status sent) still raises patient.created', async () => {
      await service.create(
        't1',
        { ...base, mobile: '9876543210', status: 'CREATED' } as never,
        ctx,
      );
      await service.create('t1', { ...base, mobile: '9876543211' }, ctx);

      expect(names().filter((n) => n === 'patient.created')).toHaveLength(2);
    });
  });

  describe("a number that belongs to a STAFF member's account (F3, decided 2026-11-30)", () => {
    it('never attaches the patient to the staff account: she gets her OWN account without that phone', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({
        id: 'staff-person',
        isStaff: true,
      });

      await service.create('t1', { ...base, mobile: '9876543210' }, ctx);

      // a new account, and it does NOT carry the staff member's phone
      expect(txMock.person.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phone: null }),
        }),
      );
      expect(txMock.patient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ personId: 'person-new' }),
        }),
      );
      // and the staff member's account is never touched
      expect(txMock.person.update).not.toHaveBeenCalled();
    });

    it('still saves the number on her own patient record', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({
        id: 'staff-person',
        isStaff: true,
      });

      await service.create('t1', { ...base, mobile: '9876543210' }, ctx);

      expect(txMock.patient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ mobile: '9876543210' }),
        }),
      );
    });

    it('tells staff why: the result says her typed number is not her login number because a staff member holds it (decided 2026-12-01)', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({
        id: 'staff-person',
        isStaff: true,
      });

      const result = await service.create(
        't1',
        { ...base, mobile: '9876543210' },
        ctx,
      );

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'STAFF_ACCOUNT',
      });
    });

    it('says nothing extra when no staff member holds the number (a free number, or another lab only)', async () => {
      const free = await service.create(
        't1',
        { ...base, mobile: '9876543210' },
        ctx,
      );
      expect(free.loginNumber).toBeUndefined();

      prismaMock.person.findFirst.mockResolvedValueOnce({ id: 'person-9' });
      const linked = await service.create(
        't1',
        { ...base, mobile: '9876543210' },
        ctx,
      );
      expect(linked.loginNumber).toBeUndefined();
    });

    it('F9: a DELETED staff identity holding the number is treated like a staff number (own account without it), not a crash', async () => {
      prismaMock.person.findFirst
        .mockResolvedValueOnce(null) // no LIVE identity holds the number
        .mockResolvedValueOnce({ id: 'gone-staff' }); // a deleted staff identity does

      const result = await service.create(
        't1',
        { ...base, mobile: '9876543210' },
        ctx,
      );

      expect(
        (prismaMock.person.findFirst.mock.calls[1] as [{ where: object }])[0]
          .where,
      ).toEqual({ phone: '9876543210', isStaff: true }); // deleted ones are included
      expect(txMock.person.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phone: null }),
        }),
      );
      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'STAFF_ACCOUNT',
      });
    });

    it('F10: a number held only by a staff LOGIN (the identity has no phone) is treated like a staff number', async () => {
      prismaMock.person.findFirst
        .mockResolvedValueOnce(null) // no live identity holds the number
        .mockResolvedValueOnce(null) // no staff identity holds it
        .mockResolvedValueOnce({ id: 'staff-person' }); // but the login's owner is staff
      prismaMock.personCredentials.findFirst.mockResolvedValueOnce({
        personId: 'staff-person',
      });

      const result = await service.create(
        't1',
        { ...base, mobile: '9876543210' },
        ctx,
      );

      expect(txMock.person.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phone: null }),
        }),
      );
      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'STAFF_ACCOUNT',
      });
    });

    it('F10: a number held by a login of a NON-staff person is not mistaken for a staff number', async () => {
      prismaMock.personCredentials.findFirst.mockResolvedValueOnce({
        personId: 'a-patient',
      }); // the owner lookup finds no staff (default null)

      const result = await service.create(
        't1',
        { ...base, mobile: '9876543210' },
        ctx,
      );

      expect(result.loginNumber).toBeUndefined();
    });

    it('her own account carries her email when no account holds it, so she can sign in with it', async () => {
      prismaMock.person.findFirst
        .mockResolvedValueOnce(null) // the email: nobody holds it
        .mockResolvedValueOnce({ id: 'staff-person', isStaff: true }); // the phone: a staff member

      await service.create(
        't1',
        { ...base, mobile: '9876543210', email: 'riya@example.com' },
        ctx,
      );

      expect(txMock.person.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            phone: null,
            email: 'riya@example.com',
          }),
        }),
      );
    });

    it("refuses an email some account holds, the staff member's own included", async () => {
      prismaMock.person.findFirst
        .mockResolvedValueOnce({ id: 'staff-person' }) // the email is the staff member's
        .mockResolvedValueOnce({ id: 'staff-person', isStaff: true });

      await expect(
        service.create(
          't1',
          { ...base, mobile: '9876543210', email: 'staff@example.com' },
          ctx,
        ),
      ).rejects.toBeInstanceOf(PatientEmailConflictException);
      expect(txMock.person.create).not.toHaveBeenCalled();
    });

    it('still refuses a second patient of this lab with the same number (the same-lab rule comes first)', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({
        id: 'staff-person',
        isStaff: true,
      });
      prismaMock.patient.findFirst.mockResolvedValue({ id: 'earlier' });

      await expect(
        service.create('t1', { ...base, mobile: '9876543210' }, ctx),
      ).rejects.toBeInstanceOf(PatientMobileConflictException);
    });

    it('an ordinary (non-staff) account is still joined by phone, as before', async () => {
      prismaMock.person.findFirst.mockResolvedValueOnce({
        id: 'person-9',
        isStaff: false,
      });

      await service.create('t1', { ...base, mobile: '9876543210' }, ctx);

      expect(txMock.person.create).not.toHaveBeenCalled();
      expect(txMock.patient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ personId: 'person-9' }),
        }),
      );
    });
  });
  it('refuses a number that belongs to one identity together with an email of ANOTHER identity', async () => {
    prismaMock.person.findFirst
      .mockResolvedValueOnce({ id: 'person-email' }) // by email
      .mockResolvedValueOnce({ id: 'person-phone' }); // by phone

    await expect(
      service.create(
        't1',
        { ...base, mobile: '9876543210', email: 'riya@example.com' },
        ctx,
      ),
    ).rejects.toBeInstanceOf(PatientEmailConflictException);
    expect(txMock.patient.create).not.toHaveBeenCalled();
  });

  it('an 11-digit number is accepted and keyed by its last 10 digits', async () => {
    await service.create('t1', { ...base, mobile: '98765432101' }, ctx);

    expect(txMock.person.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ phone: '8765432101' }),
      }),
    );
  });

  it('a 5-digit mobile gives no identity (so no automatic login) but the patient is still saved', async () => {
    await service.create('t1', { ...base, mobile: '12345' }, ctx);

    expect(txMock.person.create).not.toHaveBeenCalled();
    expect(txMock.patient.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ personId: null, mobile: '12345' }),
      }),
    );
  });

  it('an email already held in a different CASE is refused too (G2)', async () => {
    // The person lookup is case-sensitive, so `RIYA@x.com` is "free" when `riya@x.com` exists.
    prismaMock.person.findFirst.mockImplementation(
      ({ where }: { where: { email?: unknown } }) =>
        Promise.resolve(
          where.email === 'riya@example.com' ||
            (where.email as { mode?: string; equals?: string } | undefined)
              ?.mode === 'insensitive'
            ? { id: 'someone-else' }
            : null,
        ),
    );

    await expect(
      service.create('t1', { ...base, email: 'RIYA@EXAMPLE.COM' }, ctx),
    ).rejects.toBeInstanceOf(PatientEmailConflictException);
  });
});

describe('PatientService.update — mobile edit (edge cases)', () => {
  let tx: {
    $queryRaw: jest.Mock;
    $executeRawUnsafe: jest.Mock;
    person: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
    };
    personCredentials: { findFirst: jest.Mock; updateMany: jest.Mock };
    patient: {
      count: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
    };
  };
  let prisma: {
    withTenant: jest.Mock;
    patient: { findFirst: jest.Mock; update: jest.Mock };
    person: { findFirst: jest.Mock };
    personTenantEnrollment: { findMany: jest.Mock };
  };
  let service: PatientService;
  const stored = (over: Record<string, unknown> = {}) => ({
    id: 'p1',
    tenantId: 't1',
    branchId: 'b1',
    personId: 'person-1',
    firstName: 'Riya',
    mobile: '9876543210',
    ptCategoryId: null,
    isFamilyMember: false,
    ...over,
  });
  /** The patient's own row for the id lookup; nobody for the "another patient has this number" lookup. */
  const ownRowOnly =
    (row: Record<string, unknown>) =>
    ({ where }: { where: { id?: unknown } }) =>
      Promise.resolve(typeof where.id === 'string' ? row : null);
  const edit = (mobile: string) =>
    service.update('p1', 't1', { mobile }, { branchId: 'b1', actorId: 's' });

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      person: {
        findUnique: jest.fn().mockResolvedValue({
          phone: '9876543210',
          isStaff: false,
        }),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      personCredentials: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      patient: {
        count: jest.fn().mockResolvedValue(0),
        // her record, read again inside the lock
        findFirst: jest.fn().mockResolvedValue({ mobile: '9876543210' }),
        findMany: jest.fn().mockResolvedValue([{ firstName: 'Riya' }]),
        update: jest.fn().mockResolvedValue({ id: 'p1' }),
      },
    };
    prisma = {
      withTenant: jest.fn((_t: string, fn: (c: unknown) => unknown) => fn(tx)),
      patient: {
        findFirst: jest.fn().mockImplementation(ownRowOnly(stored())),
        update: jest.fn().mockResolvedValue({ id: 'p1' }),
      },
      person: { findFirst: jest.fn().mockResolvedValue(null) },
      personTenantEnrollment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  it('an email-only patient who later gets a mobile keeps her email login (nothing is moved)', async () => {
    prisma.patient.findFirst.mockImplementation(
      ownRowOnly(stored({ mobile: null })),
    );
    tx.person.findUnique.mockResolvedValue({ phone: null, isStaff: false });
    tx.patient.findFirst.mockResolvedValue({ mobile: null });

    const result = await edit('9123456789');

    expect(tx.patient.update).toHaveBeenCalledTimes(1);
    expect(result.loginNumber).toEqual({
      status: 'blocked',
      reason: 'ACCOUNT_NOT_IN_SYNC',
    });
    expect(tx.person.updateMany).not.toHaveBeenCalled();
    expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
  });

  it('does not move the login of a staff member who is also a patient', async () => {
    tx.person.findUnique.mockResolvedValue({
      phone: '9876543210',
      isStaff: true,
    });

    const result = await edit('9123456789');

    expect(tx.person.updateMany).not.toHaveBeenCalled();
    expect(result.loginNumber).toEqual({
      status: 'blocked',
      reason: 'STAFF_ACCOUNT',
    });
  });

  it('DOES move the login when ANOTHER lab created the identity (several labs are allowed since 2026-11-30)', async () => {
    // the identity's owner lab is no longer part of the rule
    tx.person.findUnique.mockResolvedValue({
      phone: '9876543210',
      isStaff: false,
    });

    const result = await edit('9123456789');

    expect(tx.person.updateMany).toHaveBeenCalledTimes(1);
    expect(result.loginNumber).toEqual({ status: 'moved' });
  });

  it('does not move the login while ANOTHER active patient row in this lab shares the identity', async () => {
    tx.patient.count.mockResolvedValue(1);

    await edit('9123456789');

    expect(tx.person.updateMany).not.toHaveBeenCalled();
  });

  it('a unique violation inside the sync (another account took the number at that instant) refuses the edit: nothing is saved', async () => {
    tx.person.updateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'x',
        meta: { target: ['phone'] },
      }),
    );

    await expect(edit('9123456789')).rejects.toBeInstanceOf(
      PatientMobileHeldByAnotherAccountException,
    );
  });

  it('if the transaction itself cannot run, the whole edit fails: nothing is half-saved', async () => {
    prisma.withTenant.mockRejectedValue(new Error('connection lost'));

    await expect(edit('9123456789')).rejects.toThrow('connection lost');
  });

  it('a mobile with only letters is saved on the patient but never reaches the login', async () => {
    await edit('abcdef');

    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  describe("an edit to another patient's number (G4)", () => {
    /** Another active patient of this lab holds the number: found through her identity. */
    const holderExists = () => {
      prisma.person.findFirst.mockResolvedValue({ id: 'other-person' });
      prisma.patient.findFirst.mockImplementation(
        ({ where }: { where: { id?: unknown } }) =>
          Promise.resolve(
            typeof where.id === 'string'
              ? stored({ mobile: '9123456789' })
              : { id: 'other-patient' },
          ),
      );
    };

    it.each([
      '98765 43210',
      '98765-43210',
      '+919876543210',
      '09876543210',
      '9876543210',
    ])('is refused when written as %s', async (typed) => {
      holderExists();

      await expect(edit(typed)).rejects.toBeInstanceOf(
        PatientMobileConflictException,
      );
      expect(prisma.patient.update).not.toHaveBeenCalled();
    });

    it('looks the holder up by the normalised number, the raw text, and the identity that has it', async () => {
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ mobile: '9123456789' })),
      );
      await edit('+91 98765 43210');

      expect(prisma.person.findFirst).toHaveBeenCalledWith({
        where: { phone: '9876543210', deletedAt: null },
        select: { id: true },
      });
      const where = (
        prisma.patient.findFirst.mock.calls[1] as [
          { where: Record<string, unknown> },
        ]
      )[0].where;
      expect(where).toMatchObject({
        tenantId: 't1',
        deletedAt: null,
        isFamilyMember: false,
        id: { not: 'p1' },
      });
      expect(JSON.stringify(where.OR)).toContain('"mobile":"+91 98765 43210"');
      expect(JSON.stringify(where.OR)).toContain('"mobile":"9876543210"');
    });

    it('is allowed when nobody else has it', async () => {
      // her record holds a DIFFERENT number now, so the edit really changes it
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ mobile: '9123456789' })),
      );
      tx.patient.findFirst.mockResolvedValue({ mobile: '9123456789' });

      await expect(edit('98765 43210')).resolves.toBeDefined();
      expect(tx.patient.update).toHaveBeenCalledTimes(1);
    });

    it('is not checked when the number did not change (same number written differently)', async () => {
      holderExists();
      prisma.patient.findFirst.mockImplementation(ownRowOnly(stored()));

      await expect(edit('+91 98765 43210')).resolves.toBeDefined();
      expect(prisma.person.findFirst).not.toHaveBeenCalled();
    });

    it('is not checked for a number that is not a valid mobile', async () => {
      holderExists();
      prisma.patient.findFirst.mockImplementation(ownRowOnly(stored()));

      await expect(edit('12345')).resolves.toBeDefined();
      expect(prisma.person.findFirst).not.toHaveBeenCalled();
    });

    it('is not applied to a family member (a household shares a number)', async () => {
      holderExists();
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ isFamilyMember: true, mobile: '9123456789' })),
      );

      await expect(edit('98765 43210')).resolves.toBeDefined();
      expect(prisma.person.findFirst).not.toHaveBeenCalled();
    });
  });
});

describe('PatientService.update — email edit (G7)', () => {
  let tx: {
    $queryRaw: jest.Mock;
    $executeRawUnsafe: jest.Mock;
    person: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
    };
    personCredentials: { findFirst: jest.Mock; updateMany: jest.Mock };
    personTenantEnrollment: { count: jest.Mock };
    patient: {
      count: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
    };
  };
  let prisma: {
    withTenant: jest.Mock;
    patient: { findFirst: jest.Mock; update: jest.Mock };
    person: { findFirst: jest.Mock };
    personTenantEnrollment: { findMany: jest.Mock };
  };
  let service: PatientService;
  const OLD = 'riya@x.com';
  const NEW = 'riya.new@x.com';

  const stored = (over: Record<string, unknown> = {}) => ({
    id: 'p1',
    tenantId: 't1',
    branchId: 'b1',
    personId: 'person-1',
    firstName: 'Riya',
    mobile: '9876543210',
    email: OLD,
    ptCategoryId: null,
    isFamilyMember: false,
    ...over,
  });
  const ownRowOnly =
    (row: Record<string, unknown>) =>
    ({ where }: { where: { id?: unknown } }) =>
      Promise.resolve(typeof where.id === 'string' ? row : null);
  const edit = (email: string) =>
    service.update('p1', 't1', { email }, { branchId: 'b1', actorId: 's' });
  const identity = (over: Record<string, unknown> = {}) => ({
    email: OLD,
    ownerTenantId: 't1',
    isStaff: false,
    ...over,
  });

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      person: {
        findUnique: jest.fn().mockResolvedValue(identity()),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      personCredentials: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      personTenantEnrollment: { count: jest.fn().mockResolvedValue(0) },
      patient: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue({ mobile: '9876543210' }),
        findMany: jest.fn().mockResolvedValue([{ firstName: 'Riya' }]),
        update: jest.fn().mockResolvedValue({ id: 'p1' }),
      },
    };
    prisma = {
      withTenant: jest.fn((_t: string, fn: (c: unknown) => unknown) => fn(tx)),
      patient: {
        findFirst: jest.fn().mockImplementation(ownRowOnly(stored())),
        update: jest.fn().mockResolvedValue({ id: 'p1' }),
      },
      person: { findFirst: jest.fn().mockResolvedValue(null) },
      personTenantEnrollment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  describe('refusing an email another person holds', () => {
    it('is refused with 409 and nothing is saved', async () => {
      prisma.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(edit('meera@x.com')).rejects.toBeInstanceOf(
        PatientEmailConflictException,
      );
      expect(prisma.patient.update).not.toHaveBeenCalled();
      expect(prisma.withTenant).not.toHaveBeenCalled();
    });

    it('looks the holder up across ALL labs (platform identity) and without regard to letter case', async () => {
      await edit('Meera@X.com');

      expect(prisma.person.findFirst).toHaveBeenCalledWith({
        where: {
          email: { equals: 'Meera@X.com', mode: 'insensitive' },
          deletedAt: null,
        },
        select: { id: true },
      });
    });

    it('trims the typed email before comparing', async () => {
      prisma.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(edit('  meera@x.com  ')).rejects.toBeInstanceOf(
        PatientEmailConflictException,
      );
      expect(prisma.person.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            email: { equals: 'meera@x.com', mode: 'insensitive' },
          }),
        }),
      );
    });

    it('is allowed when the holder is her own identity', async () => {
      prisma.person.findFirst.mockResolvedValue({ id: 'person-1' });

      await expect(edit(NEW)).resolves.toBeDefined();
    });

    it('is not checked when the email is unchanged, or only its letter case changed', async () => {
      await edit(OLD);
      await edit('RIYA@X.COM');

      expect(prisma.person.findFirst).not.toHaveBeenCalled();
      expect(prisma.withTenant).not.toHaveBeenCalled();
    });

    it('is not checked for a family member (a household may share an email)', async () => {
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ isFamilyMember: true, personId: null })),
      );
      prisma.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(edit('meera@x.com')).resolves.toBeDefined();
    });

    it('is not checked when the edit does not carry an email', async () => {
      await service.update(
        'p1',
        't1',
        { firstName: 'Riya' },
        {
          branchId: 'b1',
          actorId: 's',
        },
      );

      expect(prisma.person.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('her login email follows the edit', () => {
    it('moves the identity email and the login email when she is the only holder', async () => {
      await edit(NEW);

      expect(prisma.patient.update).toHaveBeenCalledTimes(1);
      expect(tx.person.updateMany).toHaveBeenCalledWith({
        where: { id: 'person-1', email: OLD },
        data: { email: NEW },
      });
      expect(tx.personCredentials.updateMany).toHaveBeenCalledWith({
        where: { personId: 'person-1', email: OLD },
        data: { email: NEW },
      });
    });

    it('stores the email as typed (trimmed), not lower-cased', async () => {
      await edit('  Riya.New@X.com ');

      expect(tx.person.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { email: 'Riya.New@X.com' } }),
      );
    });

    it('checks the cross-lab signals and the new address in any letter case, scoped correctly', async () => {
      await edit('Riya.New@X.com');

      const same = { equals: 'Riya.New@X.com', mode: 'insensitive' };
      expect(tx.personTenantEnrollment.count).toHaveBeenCalledWith({
        where: {
          personId: 'person-1',
          tenantId: { not: 't1' },
          deletedAt: null,
        },
      });
      expect(tx.patient.count).toHaveBeenCalledWith({
        where: {
          personId: 'person-1',
          tenantId: 't1',
          deletedAt: null,
          id: { not: 'p1' },
        },
      });
      expect(tx.person.findFirst).toHaveBeenCalledWith({
        where: { email: same, id: { not: 'person-1' } },
        select: { id: true },
      });
      expect(tx.personCredentials.findFirst).toHaveBeenCalledWith({
        where: { email: same, personId: { not: 'person-1' } },
        select: { id: true },
      });
    });

    describe('leaves the identity alone (only the patient row changes) when it is not safe', () => {
      const expectUntouched = async () => {
        await expect(edit(NEW)).resolves.toBeDefined();
        expect(prisma.patient.update).toHaveBeenCalledTimes(1); // the edit still saved
        expect(tx.person.updateMany).not.toHaveBeenCalled();
        expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
      };

      it('only the letter case changed', async () => {
        await edit('RIYA@X.COM');

        expect(prisma.withTenant).not.toHaveBeenCalled();
      });

      it('she had no email before (nothing to carry over)', async () => {
        prisma.patient.findFirst.mockImplementation(
          ownRowOnly(stored({ email: null })),
        );

        await edit(NEW);

        expect(prisma.withTenant).not.toHaveBeenCalled();
      });

      it('she has no identity', async () => {
        prisma.patient.findFirst.mockImplementation(
          ownRowOnly(stored({ personId: null })),
        );

        await edit(NEW);

        expect(prisma.withTenant).not.toHaveBeenCalled();
      });

      it("the identity's email is not her old email (or it has none)", async () => {
        tx.person.findUnique.mockResolvedValue(identity({ email: null }));
        await expectUntouched();
      });

      it("the identity's email is somebody else's address", async () => {
        tx.person.findUnique.mockResolvedValue(
          identity({ email: 'other@x.com' }),
        );
        await expectUntouched();
      });

      it('the identity belongs to a staff member', async () => {
        tx.person.findUnique.mockResolvedValue(identity({ isStaff: true }));
        await expectUntouched();
      });

      it('the identity was created by another lab', async () => {
        tx.person.findUnique.mockResolvedValue(
          identity({ ownerTenantId: 'other-lab' }),
        );
        await expectUntouched();
      });

      it('the identity is also enrolled in another lab', async () => {
        tx.personTenantEnrollment.count.mockResolvedValue(1);
        await expectUntouched();
      });

      it('another active patient in this lab uses the same identity', async () => {
        tx.patient.count.mockResolvedValue(1);
        await expectUntouched();
      });

      it('another identity already holds the new address', async () => {
        tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
        await expectUntouched();
      });

      it('another login already holds the new address', async () => {
        tx.personCredentials.findFirst.mockResolvedValue({ id: 'login-else' });
        await expectUntouched();
      });
    });

    it('when a simultaneous edit already moved the identity email, the login is not touched either', async () => {
      tx.person.updateMany.mockResolvedValue({ count: 0 });

      await expect(edit(NEW)).resolves.toBeDefined();
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
    });

    it('never fails the edit when the sync itself fails', async () => {
      prisma.withTenant.mockRejectedValue(new Error('connection lost'));

      await expect(edit(NEW)).resolves.toBeDefined();
      expect(prisma.patient.update).toHaveBeenCalledTimes(1);
    });

    it('a mobile edit and an email edit in the same save both move her login', async () => {
      tx.person.findUnique.mockResolvedValue(identity({ phone: '9876543210' }));
      await service.update(
        'p1',
        't1',
        { email: NEW, mobile: '9123456789' },
        { branchId: 'b1', actorId: 's' },
      );

      expect(tx.person.updateMany).toHaveBeenCalledTimes(2);
    });
  });
});
