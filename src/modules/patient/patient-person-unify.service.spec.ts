/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PatientPersonUnifyService } from './patient-person-unify.service';

const T = (n: string) => `tenant-${n}`;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

interface Row {
  id: string;
  tenantId: string;
  mobile: string | null;
  email?: string | null;
  firstName?: string;
  createdAt?: Date;
}
const row = (r: Row) => ({
  id: r.id,
  tenantId: r.tenantId,
  mobile: r.mobile,
  email: r.email ?? null,
  salutation: null,
  firstName: r.firstName ?? 'Amit',
  middleName: null,
  lastName: 'Shah',
  gender: null,
  bloodGroup: null,
  createdAt: r.createdAt ?? at(0),
});

interface Setup {
  rows: Row[];
  /** Persons that already hold a phone. */
  persons?: Record<
    string,
    { id: string; deletedAt?: Date | null; isStaff?: boolean }
  >;
  /** Labs that already have an active non-family patient on a given Person: `${personId}@${tenantId}`. */
  taken?: string[];
  heldEmails?: string[];
  /** Patients left out because they are DRAFT or inactive, per lab (the count query). */
  leftOut?: Record<string, number>;
}

/** A mock database exposing exactly what the service touches, plus handles to inspect writes. */
function build(setup: Setup) {
  const tenants = [...new Set(setup.rows.map((r) => r.tenantId))];
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const personCreate = jest.fn();
  let created = 0;
  personCreate.mockImplementation(() => {
    created++;
    return Promise.resolve({ id: `new-person-${created}` });
  });
  // The phone lookup: PATIENT-side people only (phone is unique per account type, so a
  // staff-only account with the same number is not a holder). The fake refuses a lookup
  // that does not say so, and a `setup.persons` entry with `isStaff` stands for a legacy
  // staff-AND-patient account (the only staff account on the patient side).
  const phoneLookup = jest
    .fn()
    .mockImplementation(
      ({ where }: { where: { phone: string; isPatient?: boolean } }) => {
        if (where.isPatient !== true) {
          throw new Error(
            'phone lookup must be restricted to the patient side',
          );
        }
        const p = setup.persons?.[where.phone];
        return Promise.resolve(
          p
            ? { id: p.id, deletedAt: p.deletedAt ?? null, isStaff: !!p.isStaff }
            : null,
        );
      },
    );
  const holds = ({
    where,
  }: {
    where: { phone?: string; email?: { equals: string }; isPatient?: boolean };
  }) => {
    if (where.phone !== undefined) {
      return phoneLookup({
        where: where as { phone: string; isPatient?: boolean },
      }) as Promise<unknown>;
    }
    // the "is this email free?" check: patient-side people only
    expect(where.isPatient).toBe(true);
    return Promise.resolve(
      (setup.heldEmails ?? []).some(
        (h) => h.toLowerCase() === where.email!.equals.toLowerCase(),
      )
        ? { id: 'someone' }
        : null,
    );
  };
  const personFindFirst = jest.fn().mockImplementation(holds);
  const loginFindFirst = jest.fn().mockResolvedValue(null);
  const txFor = (tenantId: string) => ({
    patient: {
      findMany: jest.fn().mockResolvedValue(
        setup.rows
          .filter((r) => r.tenantId === tenantId)
          .map(row)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      ),
      count: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { personId: string | null; tenantId: string; OR?: unknown };
          }) =>
            Promise.resolve(
              where.OR
                ? (setup.leftOut?.[where.tenantId] ?? 0) // the draft / inactive count
                : setup.taken?.includes(`${where.personId}@${where.tenantId}`)
                  ? 1
                  : 0,
            ),
        ),
      updateMany,
    },
  });
  const txs: Record<string, ReturnType<typeof txFor>> = {};
  const prisma = {
    tenant: {
      findMany: jest.fn().mockResolvedValue(tenants.map((id) => ({ id }))),
    },
    withTenant: jest.fn(
      (tenantId: string, fn: (tx: unknown) => Promise<unknown>) => {
        txs[tenantId] ??= txFor(tenantId);
        return fn(txs[tenantId]);
      },
    ),
    person: {
      findFirst: personFindFirst,
      create: personCreate,
    },
    personCredentials: { findFirst: loginFindFirst },
  };
  const service = new PatientPersonUnifyService(
    prisma as unknown as PrismaService,
  );
  return {
    service,
    prisma,
    updateMany,
    personCreate,
    phoneLookup,
    personFindFirst,
    txs,
  };
}

const linkedIds = (m: jest.Mock) =>
  (m.mock.calls as Array<[{ where: { id: string } }]>).map(
    (c) => c[0].where.id,
  );

describe('PatientPersonUnifyService', () => {
  describe('which patients are read', () => {
    it('reads, inside each lab, only active, non-DRAFT, non-deleted, non-family patients with NO Person', async () => {
      const { service, txs } = build({
        rows: [{ id: 'p1', tenantId: T('A'), mobile: '9876543210' }],
      });

      await service.unify({ apply: false });

      expect(txs[T('A')]!.patient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: T('A'),
            deletedAt: null,
            isFamilyMember: false,
            personId: null,
            isActive: true,
            status: { not: 'DRAFT' },
          },
        }),
      );
    });

    it('counts the draft and inactive patients it left out, per lab, and reports the total', async () => {
      const { service, txs, updateMany } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210' },
          { id: 'b', tenantId: T('B'), mobile: '9111111111' },
        ],
        leftOut: { [T('A')]: 2, [T('B')]: 1 },
      });

      const r = await service.unify({ apply: true });

      expect(r.leftOutDraftOrInactive).toBe(3);
      // the count asks for exactly the patients the main read leaves out
      expect(txs[T('A')]!.patient.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            personId: null,
            OR: [{ isActive: false }, { status: 'DRAFT' }],
          }),
        }),
      );
      // left-out patients are not part of the examined total and are never linked
      expect(r.scanned).toBe(2);
      expect(linkedIds(updateMany).sort()).toEqual(['a', 'b']);
    });

    it('skips a patient without a valid phone and never touches her', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [
          { id: 'short', tenantId: T('A'), mobile: '12345' },
          { id: 'none', tenantId: T('A'), mobile: null },
          { id: 'five', tenantId: T('A'), mobile: '5876543210' },
        ],
      });

      const r = await service.unify({ apply: true });

      expect(r.skipped.no_valid_phone).toBe(3);
      expect(updateMany).not.toHaveBeenCalled();
      expect(personCreate).not.toHaveBeenCalled();
    });
  });

  describe('linking across labs by phone', () => {
    it('joins the same human at two labs onto ONE new Person, whatever way the number is written', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210', createdAt: at(1) },
          {
            id: 'b',
            tenantId: T('B'),
            mobile: '+91 98765 43210',
            createdAt: at(2),
          },
        ],
      });

      const r = await service.unify({ apply: true });

      expect(personCreate).toHaveBeenCalledTimes(1);
      expect(linkedIds(updateMany).sort()).toEqual(['a', 'b']);
      expect(r.personsCreated).toBe(1);
      expect(r.linkedToNew).toBe(2);
      const links = (
        updateMany.mock.calls as Array<[{ data: { personId: string } }]>
      ).map((c) => c[0].data.personId);
      expect(new Set(links)).toEqual(new Set(['new-person-1']));
    });

    it('treats an 11-digit number by its last 10 digits', async () => {
      const { service, personCreate } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '19876543210' }],
      });

      await service.unify({ apply: true });

      expect(personCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ phone: '9876543210' }),
        }),
      );
    });

    it('reuses the existing Person that holds the phone', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
        persons: { '9876543210': { id: 'person-x' } },
      });

      const r = await service.unify({ apply: true });

      expect(personCreate).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'a', tenantId: T('A'), personId: null },
        data: { personId: 'person-x' },
      });
      expect(r.linkedToExisting).toBe(1);
    });

    it('looks a Person up by PHONE only: the email is never used to find or attach to anyone', async () => {
      const { service, phoneLookup, personFindFirst, updateMany } = build({
        rows: [
          {
            id: 'a',
            tenantId: T('A'),
            mobile: '9876543210',
            email: 'amit@x.com',
          },
        ],
        heldEmails: ['amit@x.com'], // someone else holds the email
      });

      await service.unify({ apply: true });

      // PATIENT-side people only: a staff-only account with the same number is no holder
      expect(phoneLookup).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { phone: '9876543210', isPatient: true },
        }),
      );
      // the only email lookup is the "is it free?" check; its answer never links anyone
      const emailLookups = (
        personFindFirst.mock.calls as Array<
          [{ where: { email?: unknown; phone?: unknown } }]
        >
      ).filter((c) => c[0].where.phone === undefined);
      expect(emailLookups.length).toBeGreaterThan(0);
      expect(emailLookups.every((c) => 'email' in c[0].where)).toBe(true);
      const links = (
        updateMany.mock.calls as Array<[{ data: { personId: string } }]>
      ).map((c) => c[0].data.personId);
      expect(links).toEqual(['new-person-1']); // a NEW Person, not the email holder
    });
  });

  describe('what a new Person copies', () => {
    it('copies name, phone and a FREE email, owned by the lab of the earliest patient; not date of birth, Aadhaar or PAN', async () => {
      const { service, personCreate } = build({
        rows: [
          {
            id: 'late',
            tenantId: T('B'),
            mobile: '9876543210',
            email: 'late@x.com',
            firstName: 'Late',
            createdAt: at(9),
          },
          {
            id: 'early',
            tenantId: T('A'),
            mobile: '9876543210',
            email: 'early@x.com',
            firstName: 'Early',
            createdAt: at(1),
          },
        ],
      });

      await service.unify({ apply: true });

      const data = (
        personCreate.mock.calls[0] as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(data).toMatchObject({
        firstName: 'Early',
        phone: '9876543210',
        email: 'early@x.com',
        ownerTenantId: T('A'),
        isPatient: true,
      });
      expect(data).not.toHaveProperty('dateOfBirth');
      expect(data).not.toHaveProperty('aadhaarNumber');
      expect(data).not.toHaveProperty('panNumber');
    });

    it.each(['Amit@X.com', 'amit@x.com', 'AMIT@X.COM'])(
      'leaves the email off when it is already held, in any letter case (%s)',
      async (held) => {
        const { service, personCreate } = build({
          rows: [
            {
              id: 'a',
              tenantId: T('A'),
              mobile: '9876543210',
              email: 'amit@x.com',
            },
          ],
          heldEmails: [held],
        });

        await service.unify({ apply: true });

        expect(personCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ email: null }),
          }),
        );
      },
    );

    it('an email taken at the same moment (unique violation) is retried without the email', async () => {
      const { service, personCreate } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210', email: 'a@x.com' },
        ],
      });
      personCreate.mockReset();
      personCreate
        .mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError('dup', {
            code: 'P2002',
            clientVersion: 'x',
            meta: { target: ['persons_email_key'] },
          }),
        )
        .mockResolvedValueOnce({ id: 'person-retry' });

      const r = await service.unify({ apply: true });

      expect(personCreate).toHaveBeenCalledTimes(2);
      expect(
        (personCreate.mock.calls[1] as [{ data: { email: unknown } }])[0].data
          .email,
      ).toBeNull();
      expect(r.errors).toBe(0);
    });

    it('a phone taken at the same moment by another request is reused, not an error', async () => {
      const { service, personCreate, phoneLookup, updateMany } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
      });
      personCreate.mockReset();
      personCreate.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['persons_phone_patient_key'] },
        }),
      );
      phoneLookup
        .mockResolvedValueOnce(null) // first look: nobody
        .mockResolvedValueOnce({
          id: 'winner',
          deletedAt: null,
          isStaff: false,
        });

      const r = await service.unify({ apply: true });

      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { personId: 'winner' } }),
      );
      expect(r.errors).toBe(0);
      // the Person was made by the OTHER run: this run created none and joined an existing one
      expect(r.personsCreated).toBe(0);
      expect(r.linkedToNew).toBe(0);
      expect(r.linkedToExisting).toBe(1);
      expect(r.entries[0]).toMatchObject({
        action: 'link_existing',
        personId: 'winner',
      });
    });
  });

  describe('what is skipped on purpose', () => {
    it('skips a phone held by a SOFT-DELETED Person: no link, no new Person', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
        persons: { '9876543210': { id: 'gone', deletedAt: at(5) } },
      });

      const r = await service.unify({ apply: true });

      expect(r.skipped.phone_held_by_deleted_person).toBe(1);
      expect(updateMany).not.toHaveBeenCalled();
      expect(personCreate).not.toHaveBeenCalled();
    });

    it('skips a phone held by a STAFF Person, so a patient never shares a staff login', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210' },
          { id: 'b', tenantId: T('B'), mobile: '9876543210' },
        ],
        persons: { '9876543210': { id: 'staff', isStaff: true } },
      });

      const r = await service.unify({ apply: true });

      expect(r.skipped.phone_held_by_staff_person).toBe(2);
      expect(updateMany).not.toHaveBeenCalled();
      expect(personCreate).not.toHaveBeenCalled();
    });

    it('same-lab conflict: a lab that already has an active patient on that Person is skipped, the other lab is linked', async () => {
      const { service, updateMany } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210' },
          { id: 'b', tenantId: T('B'), mobile: '9876543210' },
        ],
        persons: { '9876543210': { id: 'person-x' } },
        taken: [`person-x@${T('A')}`],
      });

      const r = await service.unify({ apply: true });

      expect(r.skipped.same_lab_conflict).toBe(1);
      expect(linkedIds(updateMany)).toEqual(['b']);
    });

    it('same-lab conflict inside one group: two patients of one lab with one phone, only the EARLIEST is linked', async () => {
      const { service, updateMany } = build({
        rows: [
          {
            id: 'second',
            tenantId: T('A'),
            mobile: '+91 98765 43210',
            createdAt: at(8),
          },
          {
            id: 'first',
            tenantId: T('A'),
            mobile: '9876543210',
            createdAt: at(2),
          },
        ],
      });

      const r = await service.unify({ apply: true });

      expect(linkedIds(updateMany)).toEqual(['first']);
      expect(r.skipped.same_lab_conflict).toBe(1);
    });

    it('never creates a Person when every patient of a phone group is skipped', async () => {
      const { service, personCreate } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
        persons: { '9876543210': { id: 'person-x' } },
        taken: [`person-x@${T('A')}`],
      });

      await service.unify({ apply: true });

      expect(personCreate).not.toHaveBeenCalled();
    });
  });

  describe('dry run', () => {
    it('writes nothing and reports what WOULD happen', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210', createdAt: at(1) },
          { id: 'b', tenantId: T('B'), mobile: '9876543210', createdAt: at(2) },
          { id: 'c', tenantId: T('A'), mobile: '9123456789', createdAt: at(3) },
        ],
        persons: { '9123456789': { id: 'person-y' } },
      });

      const r = await service.unify({ apply: false });

      expect(updateMany).not.toHaveBeenCalled();
      expect(personCreate).not.toHaveBeenCalled();
      expect(r.apply).toBe(false);
      expect(r.personsCreated).toBe(1);
      expect(r.linkedToNew).toBe(2);
      expect(r.linkedToExisting).toBe(1);
      expect(
        r.entries.filter((e) => e.action === 'create_and_link'),
      ).toHaveLength(2);
      expect(r.entries.find((e) => e.patientId === 'c')).toMatchObject({
        action: 'link_existing',
        personId: 'person-y',
      });
    });
  });

  describe('repeatable and robust', () => {
    it('a patient linked by someone else in the meantime is counted as already linked, not an error', async () => {
      const { service, updateMany } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
        persons: { '9876543210': { id: 'person-x' } },
      });
      updateMany.mockResolvedValue({ count: 0 });

      const r = await service.unify({ apply: true });

      expect(r.skipped.already_linked).toBe(1);
      expect(r.linkedToExisting).toBe(0);
      expect(r.errors).toBe(0);
    });

    it('a failure in one phone group is logged and the run carries on with the next', async () => {
      const { service, updateMany, personCreate } = build({
        rows: [
          {
            id: 'bad',
            tenantId: T('A'),
            mobile: '9111111111',
            createdAt: at(1),
          },
          {
            id: 'good',
            tenantId: T('A'),
            mobile: '9222222222',
            createdAt: at(2),
          },
        ],
      });
      personCreate.mockReset();
      personCreate
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce({ id: 'person-ok' });

      const r = await service.unify({ apply: true });

      expect(r.errors).toBe(1);
      expect(r.skipped.error).toBe(1);
      expect(linkedIds(updateMany)).toEqual(['good']);
    });

    it('a failure half-way through a group gives each patient ONE audit line: the one linked before it keeps hers', async () => {
      const { service, updateMany } = build({
        rows: [
          { id: 'a', tenantId: T('A'), mobile: '9876543210', createdAt: at(1) },
          { id: 'b', tenantId: T('B'), mobile: '9876543210', createdAt: at(2) },
        ],
      });
      updateMany
        .mockResolvedValueOnce({ count: 1 }) // a is linked
        .mockRejectedValueOnce(new Error('connection reset')); // b fails

      const r = await service.unify({ apply: true });

      expect(r.errors).toBe(1);
      expect(r.entries).toHaveLength(2); // one line per patient, none doubled
      expect(r.entries.find((e) => e.patientId === 'a')).toMatchObject({
        action: 'create_and_link',
      });
      expect(r.entries.find((e) => e.patientId === 'b')).toMatchObject({
        action: 'skip',
        reason: 'error',
      });
      expect(r.skipped.error).toBe(1);
      expect(r.linkedToNew).toBe(1);
    });

    it('a patient another run linked a moment ago is "already linked", NOT a same-lab conflict', async () => {
      const { service, updateMany, txs } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
        persons: { '9876543210': { id: 'person-x' } },
      });
      updateMany.mockResolvedValue({ count: 0 });

      const r = await service.unify({ apply: true });

      // the same-lab check never counts the group's own patients against themselves
      expect(txs[T('A')]!.patient.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            personId: 'person-x',
            id: { notIn: ['a'] },
          }),
        }),
      );
      expect(r.skipped.already_linked).toBe(1);
      expect(r.skipped.same_lab_conflict).toBe(0);
    });

    it('an unexpected database failure while reading is not swallowed as "nothing to do"', async () => {
      const { service, prisma } = build({
        rows: [{ id: 'a', tenantId: T('A'), mobile: '9876543210' }],
      });
      prisma.withTenant.mockRejectedValue(new Error('boom'));

      await expect(service.unify({ apply: true })).rejects.toThrow('boom');
    });
  });

  describe('the audit report', () => {
    it('holds ids and the last four digits only: no names, emails or full numbers', async () => {
      const { service } = build({
        rows: [
          {
            id: 'a',
            tenantId: T('A'),
            mobile: '9876543210',
            email: 'secret@x.com',
            firstName: 'Secretname',
          },
        ],
      });

      const r = await service.unify({ apply: true });
      const text = JSON.stringify(r);

      expect(text).not.toContain('9876543210');
      expect(text).not.toContain('secret@x.com');
      expect(text).not.toContain('Secretname');
      expect(r.entries[0]).toMatchObject({ phoneLast4: '3210' });
    });

    it('counts every examined patient exactly once across the outcomes', async () => {
      const { service } = build({
        rows: [
          { id: '1', tenantId: T('A'), mobile: '9876543210' },
          { id: '2', tenantId: T('B'), mobile: '9876543210' },
          { id: '3', tenantId: T('A'), mobile: '12345' },
          { id: '4', tenantId: T('A'), mobile: '9333333333' },
        ],
        persons: { '9333333333': { id: 'staff', isStaff: true } },
      });

      const r = await service.unify({ apply: true });

      const outcomes =
        r.linkedToExisting +
        r.linkedToNew +
        Object.values(r.skipped).reduce((a, b) => a + b, 0);
      expect(r.scanned).toBe(4);
      expect(outcomes).toBe(4);
      expect(r.entries).toHaveLength(4);
    });
  });
});
