/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import { PatientMobileConflictException } from './exceptions/patient.exceptions';

const TENANT = 't1';
const OTHER_LAB = 't2';
const PATIENT = 'p1';
const PERSON = 'person-1';
const OLD = '9876543210';
const NEW = '9123456789';

/**
 * Editing a patient's mobile also moves her login number when that is safe, and the result
 * says what happened. Decided 2026-11-30: being registered in several labs no longer blocks it
 * (her first name must be the same on every record she has); the record, identity and login are
 * written in ONE transaction while her account is locked; the edit itself is never blocked.
 */
describe('PatientService.update — mobile change and the login number', () => {
  type PersonRow = { phone: string | null; isStaff: boolean };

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
      findFirst: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
    };
  };
  let prisma: {
    withTenant: jest.Mock;
    patient: { findFirst: jest.Mock; update: jest.Mock };
    person: { findFirst: jest.Mock };
    personTenantEnrollment: { findMany: jest.Mock };
  };
  let service: PatientService;

  /** The patient row as it is before the edit. */
  const stored = (over: Record<string, unknown> = {}) => ({
    id: PATIENT,
    tenantId: TENANT,
    branchId: 'b1',
    personId: PERSON,
    firstName: 'Priya',
    mobile: OLD,
    ptCategoryId: null,
    isFamilyMember: false,
    ...over,
  });

  /** `findFirst` answers the patient's own row for the id lookup, and nobody for the
   * "does another patient of the lab already have this number" lookup. */
  const ownRowOnly =
    (row: Record<string, unknown>) =>
    ({ where }: { where: { id?: unknown } }) =>
      Promise.resolve(typeof where.id === 'string' ? row : null);

  const person = (over: Partial<PersonRow> = {}): PersonRow => ({
    phone: OLD,
    isStaff: false,
    ...over,
  });

  const edit = (mobile: string | undefined) =>
    service.update(PATIENT, TENANT, mobile === undefined ? {} : { mobile }, {
      branchId: 'b1',
      actorId: 'staff-1',
    });

  const sql = () =>
    (tx.$executeRawUnsafe.mock.calls as Array<[string]>).map((c) => c[0]);

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      person: {
        findUnique: jest.fn().mockResolvedValue(person()),
        findFirst: jest.fn().mockResolvedValue(null), // nobody holds the new number
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      personCredentials: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      patient: {
        // her record, read again INSIDE the lock
        findFirst: jest.fn().mockResolvedValue({ mobile: OLD }),
        // the first names of her records in a lab (the names check)
        findMany: jest.fn().mockResolvedValue([{ firstName: 'Priya' }]),
        update: jest.fn().mockResolvedValue({ id: PATIENT, mobile: NEW }),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    prisma = {
      withTenant: jest.fn((_t: string, fn: (c: unknown) => unknown) => fn(tx)),
      patient: {
        findFirst: jest.fn().mockImplementation(ownRowOnly(stored())),
        update: jest.fn().mockResolvedValue({ id: PATIENT, mobile: NEW }),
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

  describe('when it is safe', () => {
    it('moves the identity phone and the login phone to the new number, and says so', async () => {
      const result = await edit(NEW);

      expect(tx.person.updateMany).toHaveBeenCalledWith({
        where: { id: PERSON, phone: OLD },
        data: { phone: NEW },
      });
      expect(tx.personCredentials.updateMany).toHaveBeenCalledWith({
        where: { personId: PERSON, phone: OLD },
        data: { phone: NEW },
      });
      expect(result.loginNumber).toEqual({ status: 'moved' });
    });

    it('saves the edit in the SAME transaction (not as a separate step)', async () => {
      await edit(NEW);

      expect(tx.patient.update).toHaveBeenCalledTimes(1);
      expect(prisma.patient.update).not.toHaveBeenCalled();
    });

    it('stores the normalised 10-digit number, not what was typed', async () => {
      await edit('+91 91234 56789');

      expect(tx.person.updateMany).toHaveBeenCalledWith({
        where: { id: PERSON, phone: OLD },
        data: { phone: NEW },
      });
    });

    it('locks her account first, then re-reads her record, then writes (two edits cannot interleave)', async () => {
      await edit(NEW);

      const lock = tx.$queryRaw.mock.invocationCallOrder[0]!;
      const reread = tx.patient.findFirst.mock.invocationCallOrder[0]!;
      const save = tx.patient.update.mock.invocationCallOrder[0]!;
      const moveIdentity = tx.person.updateMany.mock.invocationCallOrder[0]!;
      expect(lock).toBeLessThan(reread);
      expect(reread).toBeLessThan(save);
      expect(save).toBeLessThan(moveIdentity);
      // the lock is on her account row
      const lockText = (
        tx.$queryRaw.mock.calls[0] as [TemplateStringsArray]
      )[0].join('?');
      expect(lockText).toContain('FOR UPDATE');
      expect(lockText).toContain('"persons"');
    });

    it('takes the OLD number from her record as it is inside the lock (an edit that just finished counts)', async () => {
      // another edit saved 9111111111 a moment ago and moved her identity there too
      const JUST_SAVED = '9111111111';
      tx.patient.findFirst.mockResolvedValue({ mobile: JUST_SAVED });
      tx.person.findUnique.mockResolvedValue(person({ phone: JUST_SAVED }));

      const result = await edit(NEW);

      expect(tx.person.updateMany).toHaveBeenCalledWith({
        where: { id: PERSON, phone: JUST_SAVED },
        data: { phone: NEW },
      });
      expect(result.loginNumber).toEqual({ status: 'moved' });
    });

    it('does nothing when another edit already saved this very number', async () => {
      tx.patient.findFirst.mockResolvedValue({ mobile: NEW });

      const result = await edit(NEW);

      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });

    it('checks the new number against other identities (deleted ones included) and other logins', async () => {
      await edit(NEW);

      expect(tx.person.findFirst).toHaveBeenCalledWith({
        where: { phone: NEW, id: { not: PERSON } },
        select: { id: true },
      });
      expect(tx.personCredentials.findFirst).toHaveBeenCalledWith({
        where: { phone: NEW, personId: { not: PERSON } },
        select: { id: true },
      });
      expect(tx.patient.count).toHaveBeenCalledWith({
        where: {
          personId: PERSON,
          tenantId: TENANT,
          deletedAt: null,
          id: { not: PATIENT },
        },
      });
    });
  });

  describe('a patient registered in SEVERAL labs (the case that was blocked before)', () => {
    beforeEach(() => {
      prisma.personTenantEnrollment.findMany.mockResolvedValue([
        { tenantId: TENANT },
        { tenantId: OTHER_LAB },
      ]);
    });

    it('moves the login when her first name is the same in every lab', async () => {
      tx.patient.findMany.mockResolvedValue([{ firstName: 'Priya' }]);

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({ status: 'moved' });
      expect(tx.person.updateMany).toHaveBeenCalledTimes(1);
    });

    it('reads her records in EVERY lab where she is registered, each inside its own scope', async () => {
      await edit(NEW);

      const labs = (prisma.withTenant.mock.calls as Array<[string]>).map(
        (c) => c[0],
      );
      expect(labs).toContain(TENANT);
      expect(labs).toContain(OTHER_LAB);
      expect(tx.patient.findMany).toHaveBeenCalledWith({
        where: { personId: PERSON, deletedAt: null, isFamilyMember: false },
        select: { firstName: true },
      });
    });

    it('does not move it when her first name differs in another lab (it may be two people)', async () => {
      tx.patient.findMany.mockImplementation(() => Promise.resolve([]));
      prisma.withTenant.mockImplementation(
        (lab: string, fn: (c: unknown) => unknown) => {
          const t = {
            ...tx,
            patient: {
              ...tx.patient,
              findMany: jest
                .fn()
                .mockResolvedValue([
                  { firstName: lab === OTHER_LAB ? 'Pooja' : 'Priya' },
                ]),
            },
          };
          return fn(t);
        },
      );

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'NAME_DIFFERS_ACROSS_LABS',
      });
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.patient.update).toHaveBeenCalledTimes(1); // the edit is still saved
    });

    it('treats letter case and extra spaces as the same name', async () => {
      tx.patient.findMany.mockResolvedValue([{ firstName: '  PRIYA ' }]);

      const result = await edit(NEW);

      expect(result.loginNumber.status).toBe('moved');
    });

    it('does not move it when another lab cannot be read (cannot be sure)', async () => {
      prisma.personTenantEnrollment.findMany.mockRejectedValue(
        new Error('connection reset'),
      );

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'SYNC_FAILED',
      });
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.patient.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('when nothing needs to move', () => {
    it('does nothing when the mobile is unchanged (Create Order re-saves the patient on every order)', async () => {
      const result = await edit('+91 98765 43210'); // same number, different formatting

      expect(prisma.withTenant).not.toHaveBeenCalled();
      expect(prisma.patient.update).toHaveBeenCalledTimes(1);
      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });

    it('does nothing when no mobile is in the edit', async () => {
      const result = await edit(undefined);

      expect(prisma.withTenant).not.toHaveBeenCalled();
      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });

    it('does nothing for a patient with no identity', async () => {
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ personId: null })),
      );

      const result = await edit(NEW);

      expect(prisma.withTenant).not.toHaveBeenCalled();
      expect(prisma.patient.update).toHaveBeenCalledTimes(1);
      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });

    it('does nothing when the new number is not a valid mobile', async () => {
      const result = await edit('12345');

      expect(prisma.withTenant).not.toHaveBeenCalled();
      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });
  });

  describe('leaves the identity alone (only the patient record changes) and says why', () => {
    const expectBlocked = async (reason: string) => {
      const result = await edit(NEW);
      expect(result.loginNumber).toEqual({ status: 'blocked', reason });
      expect(tx.patient.update).toHaveBeenCalledTimes(1); // the edit still saved
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
    };

    it("the identity's phone is not this patient's old number", async () => {
      tx.person.findUnique.mockResolvedValue(person({ phone: null }));
      await expectBlocked('ACCOUNT_NOT_IN_SYNC');
    });

    it('the identity belongs to a staff member', async () => {
      tx.person.findUnique.mockResolvedValue(person({ isStaff: true }));
      await expectBlocked('STAFF_ACCOUNT');
    });

    it('another active record of this lab uses the same identity', async () => {
      tx.patient.count.mockResolvedValue(1);
      await expectBlocked('ANOTHER_RECORD_IN_THIS_LAB');
    });

    it('another identity (live, staff or deleted) already holds the new number', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
      await expectBlocked('NUMBER_IN_USE');
    });

    it('another login already holds the new number', async () => {
      tx.personCredentials.findFirst.mockResolvedValue({ id: 'login-else' });
      await expectBlocked('NUMBER_IN_USE');
    });
  });

  describe('failures never lose the edit', () => {
    it('a simultaneous change that already moved the identity: nothing else changes, savepoint rolled back', async () => {
      tx.person.updateMany.mockResolvedValue({ count: 0 });

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'ACCOUNT_NOT_IN_SYNC',
      });
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
      expect(tx.patient.update).toHaveBeenCalledTimes(1);
      expect(sql()).toEqual([
        'SAVEPOINT login_number_move',
        'ROLLBACK TO SAVEPOINT login_number_move',
      ]);
    });

    it('the number taken at the very same instant (unique violation) rolls back to the savepoint; the edit is saved', async () => {
      tx.personCredentials.updateMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['person_credentials_phone_key'] },
        }),
      );

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'NUMBER_IN_USE',
      });
      expect(tx.patient.update).toHaveBeenCalledTimes(1);
      expect(sql()).toContain('ROLLBACK TO SAVEPOINT login_number_move');
    });

    it('any other failure inside the move is reported as a failed sync, and the edit is saved', async () => {
      tx.person.updateMany.mockRejectedValue(new Error('connection reset'));

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'SYNC_FAILED',
      });
      expect(tx.patient.update).toHaveBeenCalledTimes(1);
      expect(sql()).toContain('ROLLBACK TO SAVEPOINT login_number_move');
    });

    it('releases the savepoint after a successful move', async () => {
      await edit(NEW);

      expect(sql()).toEqual([
        'SAVEPOINT login_number_move',
        'RELEASE SAVEPOINT login_number_move',
      ]);
    });

    it('a mobile another patient of the lab already has still refuses the edit (409), as before', async () => {
      tx.patient.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['patients_tenant_mobile_active_unique'] },
        }),
      );

      await expect(edit(NEW)).rejects.toBeInstanceOf(
        PatientMobileConflictException,
      );
    });
  });

  it('always returns the saved patient together with the login-number result', async () => {
    const result = await edit(NEW);

    expect(result).toMatchObject({
      id: PATIENT,
      loginNumber: expect.any(Object),
    });
  });
});
