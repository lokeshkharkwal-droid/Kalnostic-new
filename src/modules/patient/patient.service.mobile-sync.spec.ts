/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import {
  PatientMobileConflictException,
  PatientMobileHeldByAnotherAccountException,
} from './exceptions/patient.exceptions';

const TENANT = 't1';
const OTHER_LAB = 't2';
const PATIENT = 'p1';
const PERSON = 'person-1';
const OLD = '9876543210';
const NEW = '9123456789';

/**
 * Editing a patient's mobile also moves her login number when that is safe, and the result
 * says what happened. Decided 2026-11-30: being registered in several labs no longer blocks it
 * (neither does a different first name on her other records); the record, identity and login are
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
  let emit: jest.Mock;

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
        // (kept for the old name check; the service no longer reads other labs)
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
    emit = jest.fn();
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: emit } as unknown as EventEmitter2,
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

    it('checks the new number against other PATIENT identities (deleted ones included) and other patient logins', async () => {
      await edit(NEW);

      expect(tx.person.findFirst).toHaveBeenCalledWith({
        where: {
          phone: { endsWith: NEW },
          id: { not: PERSON },
          isPatient: true,
        },
        select: { id: true },
      });
      expect(tx.personCredentials.findFirst).toHaveBeenCalledWith({
        where: {
          phone: { endsWith: NEW },
          personId: { not: PERSON },
          accountKind: 'PATIENT',
        },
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

  describe('a patient registered in SEVERAL labs, or sharing one account with another person', () => {
    beforeEach(() => {
      prisma.personTenantEnrollment.findMany.mockResolvedValue([
        { tenantId: TENANT },
        { tenantId: OTHER_LAB },
      ]);
    });

    it('moves the login when she is registered in several labs', async () => {
      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({ status: 'moved' });
      expect(tx.person.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.personCredentials.updateMany).toHaveBeenCalledTimes(1);
    });

    it('moves the shared login even when another lab holds a record with a DIFFERENT first name (decided 2026-11-30)', async () => {
      // two people (for example father and daughter) share one account: the first edit moves the
      // login and the other person signs in with the new number too
      tx.patient.findMany.mockResolvedValue([{ firstName: 'Pooja' }]);

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({ status: 'moved' });
      expect(tx.person.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.patient.update).toHaveBeenCalledTimes(1);
    });

    it('does not read her other labs at all any more (no name comparison, one transaction)', async () => {
      await edit(NEW);

      expect(prisma.personTenantEnrollment.findMany).not.toHaveBeenCalled();
      const labs = (prisma.withTenant.mock.calls as Array<[string]>).map(
        (c) => c[0],
      );
      expect(labs).toEqual([TENANT]);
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
  });

  /**
   * Decided 2026-12-01: a number that ANOTHER person's account holds is refused, and nothing is
   * saved (no record change, no identity change, no login change). A number her OWN account holds
   * is not a conflict.
   */
  describe("a number that another person's account holds is refused, and nothing is saved", () => {
    const expectRefusedAndUntouched = async () => {
      await expect(edit(NEW)).rejects.toBeInstanceOf(
        PatientMobileHeldByAnotherAccountException,
      );
      expect(tx.patient.update).not.toHaveBeenCalled();
      expect(prisma.patient.update).not.toHaveBeenCalled();
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
      expect(sql()).toEqual([]); // not even the savepoint was reached
    };

    it('another identity holds it (a patient of another lab, a staff member, or a deleted account)', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
      await expectRefusedAndUntouched();
    });

    it('another login holds it', async () => {
      tx.personCredentials.findFirst.mockResolvedValue({ id: 'login-else' });
      await expectRefusedAndUntouched();
    });

    it('is refused even when her own account is out of step or is a staff identity (the number check comes first)', async () => {
      tx.person.findUnique.mockResolvedValue(person({ phone: null }));
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
      await expectRefusedAndUntouched();

      tx.person.findUnique.mockResolvedValue(person({ isStaff: true }));
      await expect(edit(NEW)).rejects.toBeInstanceOf(
        PatientMobileHeldByAnotherAccountException,
      );
    });

    it('answers 409 with a clear code and message that name no one', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      const error = await edit(NEW).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PatientMobileHeldByAnotherAccountException);
      const e = error as PatientMobileHeldByAnotherAccountException;
      expect(e.getStatus()).toBe(409);
      expect(e.errorCode).toBe('PATIENT_MOBILE_HELD_BY_ANOTHER_ACCOUNT');
      // the client-facing text is in the response body (the envelope), not in `message`
      const body = e.getResponse() as { error: { message: string } };
      expect(body.error.message).toContain('Nothing was changed');
      expect(JSON.stringify(body)).not.toContain(NEW); // the typed number stays server-side
    });

    it('checks BEFORE the record is written', async () => {
      await edit(NEW);

      const holderLookup = tx.person.findFirst.mock.invocationCallOrder[0]!;
      const save = tx.patient.update.mock.invocationCallOrder[0]!;
      expect(holderLookup).toBeLessThan(save);
    });

    it('a number her OWN account already holds is not a conflict', async () => {
      // the lookups exclude her own account (`id: { not: PERSON }`), so her own row is never a holder
      tx.person.findFirst.mockImplementation(
        ({ where }: { where: { id?: { not?: string } } }) =>
          Promise.resolve(where.id?.not === PERSON ? null : { id: PERSON }),
      );
      tx.personCredentials.findFirst.mockImplementation(
        ({ where }: { where: { personId?: { not?: string } } }) =>
          Promise.resolve(
            where.personId?.not === PERSON ? null : { id: 'own' },
          ),
      );

      const result = await edit(NEW);

      expect(tx.patient.update).toHaveBeenCalledTimes(1);
      expect(result.loginNumber).toEqual({ status: 'moved' });
    });

    it('does not refuse a FAMILY member (households share a number): her record saves and her login stays, as before', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'head-account' });
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ isFamilyMember: true })),
      );

      const result = await edit(NEW);

      expect(tx.patient.update).toHaveBeenCalledTimes(1);
      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'NUMBER_IN_USE',
      });
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
    });

    it('a refused edit raises NO patient.updated event (no message goes out); an accepted one does', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
      await expect(edit(NEW)).rejects.toBeInstanceOf(
        PatientMobileHeldByAnotherAccountException,
      );
      expect(emit).not.toHaveBeenCalled();

      tx.person.findFirst.mockResolvedValue(null);
      await edit(NEW);
      expect(emit).toHaveBeenCalledWith(
        'patient.updated',
        expect.objectContaining({ patientId: PATIENT }),
      );
    });

    it('a refused mobile edit that also carries an email never reaches the email sync (nothing at all is saved)', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      await expect(
        service.update(
          PATIENT,
          TENANT,
          { mobile: NEW, email: 'new@example.com' },
          { branchId: 'b1', actorId: 'staff-1' },
        ),
      ).rejects.toBeInstanceOf(PatientMobileHeldByAnotherAccountException);

      // only the mobile transaction was opened; the email sync would have opened a second one
      expect(prisma.withTenant).toHaveBeenCalledTimes(1);
      expect(tx.patient.update).not.toHaveBeenCalled();
    });

    it('F2: a holder stored with a country code or a leading zero (+91…, 91…, 0…) is found: the lookup matches any spelling that ENDS with the 10 digits', async () => {
      await edit(NEW);

      const identity = (
        tx.person.findFirst.mock.calls[0] as [{ where: { phone: unknown } }]
      )[0];
      const login = (
        tx.personCredentials.findFirst.mock.calls[0] as [
          { where: { phone: unknown } },
        ]
      )[0];
      expect(identity.where.phone).toEqual({ endsWith: NEW });
      expect(login.where.phone).toEqual({ endsWith: NEW });
    });

    it('looks the holder up by the 10-digit number however it was typed', async () => {
      await edit('+91 91234 56789');

      expect(tx.person.findFirst).toHaveBeenCalledWith({
        where: {
          phone: { endsWith: NEW },
          id: { not: PERSON },
          isPatient: true,
        },
        select: { id: true },
      });
      expect(tx.personCredentials.findFirst).toHaveBeenCalledWith({
        where: {
          phone: { endsWith: NEW },
          personId: { not: PERSON },
          accountKind: 'PATIENT',
        },
        select: { id: true },
      });
    });

    it('does not look for a holder at all when the new number is not a valid mobile', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      await edit('12345');

      expect(tx.person.findFirst).not.toHaveBeenCalled();
      expect(tx.personCredentials.findFirst).not.toHaveBeenCalled();
    });

    it('does not look for a holder when the mobile is unchanged (Create Order re-saves the patient on every order)', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });

      await edit('+91 98765 43210'); // the stored number, formatted differently

      expect(tx.person.findFirst).not.toHaveBeenCalled();
    });

    it('does not apply to a patient with no account at all', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ personId: null })),
      );

      const result = await edit(NEW);

      expect(prisma.patient.update).toHaveBeenCalledTimes(1);
      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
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

    it('F1: the number taken by another account at the very same instant REFUSES the whole edit (savepoint rolled back, the record is not kept)', async () => {
      tx.personCredentials.updateMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['person_credentials_phone_key'] },
        }),
      );

      await expect(edit(NEW)).rejects.toBeInstanceOf(
        PatientMobileHeldByAnotherAccountException,
      );

      // the exception leaves the transaction, so Prisma rolls the patient write back too
      expect(sql()).toContain('ROLLBACK TO SAVEPOINT login_number_move');
      expect(emit).not.toHaveBeenCalled();
    });

    it('F1: a FAMILY member keeps the old behaviour at that instant (record saved, login stays, NUMBER_IN_USE)', async () => {
      prisma.patient.findFirst.mockImplementation(
        ownRowOnly(stored({ isFamilyMember: true })),
      );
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
    });

    it('F3: her own account already holds the new number: nothing to move, and NOT a misleading "blocked"', async () => {
      // the record had drifted to another number; the account still holds NEW; staff put NEW back
      tx.patient.findFirst.mockResolvedValue({ mobile: OLD });
      tx.person.findUnique.mockResolvedValue(person({ phone: NEW }));

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
      expect(tx.patient.update).toHaveBeenCalledTimes(1); // the record is saved
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
    });

    it('F3: a STAFF identity that holds the number is still reported as a staff account (not as "in step")', async () => {
      tx.person.findUnique.mockResolvedValue(
        person({ phone: NEW, isStaff: true }),
      );

      const result = await edit(NEW);

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'STAFF_ACCOUNT',
      });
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
