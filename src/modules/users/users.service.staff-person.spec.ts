import { Prisma, UserType } from '@prisma/client';
import { UsersService } from './users.service';
import {
  PersonAlreadyStaffException,
  PersonEmailTakenException,
  PersonPhoneTakenException,
} from './exceptions/users.exceptions';
import type { CreateUserDto } from './dto/create-user.dto';
import type { CreateQuickStaffDto } from './dto/create-quick-staff.dto';

/**
 * Creating a staff user whose phone or email already belongs to someone. Phone and email are
 * unique PER ACCOUNT TYPE (decided 2026-12-03), so:
 *  - a PATIENT who holds the same phone or email is no clash: the staff member gets their own
 *    person AND login with the phone and email, and the patient's person and login are left
 *    exactly as they were (a patient and a staff member never share one person);
 *  - staff of another lab (not a patient) are still reused;
 *  - a person already staff in this lab is still refused;
 *  - another STAFF person holding the email is refused.
 * Prisma is a small in-memory fake covering only the calls these paths make. Its `findFirst`
 * honours the staff-side filter (`is_staff OR NOT is_patient`) the service sends.
 */
const TENANT = 'lab-a';

interface PersonRow {
  id: string;
  phone: string | null;
  email: string | null;
  isPatient: boolean;
  isStaff: boolean;
  deletedAt: null;
}
interface CredRow {
  personId: string;
  accountKind?: string;
  phone: string | null;
  email: string | null;
  systemUsername: string;
  passwordHash: string;
  isTempPassword: boolean;
}

type PersonWhere = {
  phone?: string;
  email?: string;
  isPatient?: boolean;
  OR?: Array<Partial<PersonRow>>;
};

/** What the fake database does for a person lookup: same rules as the real filters. */
function personMatches(p: PersonRow, where: PersonWhere): boolean {
  const byKey =
    (where.phone !== undefined && p.phone === where.phone) ||
    (where.email !== undefined && p.email === where.email);
  if (!byKey) return false;
  if (where.isPatient !== undefined && p.isPatient !== where.isPatient) {
    return false;
  }
  if (
    where.OR &&
    !where.OR.some((clause) =>
      Object.entries(clause).every(
        ([k, v]) => (p as unknown as Record<string, unknown>)[k] === v,
      ),
    )
  ) {
    return false;
  }
  return true;
}

function makeService(opts: {
  persons: PersonRow[];
  creds?: CredRow[];
  staffOf?: Array<{ tenantId: string; personId: string }>;
  txError?: unknown;
}) {
  const persons = opts.persons;
  const creds = opts.creds ?? [];
  const memberships = [...(opts.staffOf ?? [])];
  const personUpdates: Array<{ id: string; data: Record<string, unknown> }> =
    [];
  const credUpdates: Array<{ personId: string }> = [];
  let seq = 0;

  const tx = {
    tenant: { update: () => Promise.resolve({ staffCounter: 7 }) },
    person: {
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        personUpdates.push({ id: where.id, data });
        const row = persons.find((p) => p.id === where.id)!;
        Object.assign(row, data);
        return Promise.resolve(row);
      },
      updateMany: () => Promise.resolve({ count: 0 }),
      create: ({ data }: { data: Partial<PersonRow> }) => {
        const row = {
          id: `new-${++seq}`,
          phone: null,
          email: null,
          isPatient: false,
          isStaff: false,
          deletedAt: null,
          ...data,
        };
        persons.push(row);
        return Promise.resolve(row);
      },
    },
    personCredentials: {
      findUnique: ({ where }: { where: { personId: string } }) =>
        Promise.resolve(
          creds.find((c) => c.personId === where.personId) ?? null,
        ),
      update: ({
        where,
        data,
      }: {
        where: { personId: string };
        data: Partial<CredRow>;
      }) => {
        credUpdates.push({ personId: where.personId });
        Object.assign(creds.find((c) => c.personId === where.personId)!, data);
        return Promise.resolve();
      },
      create: ({ data }: { data: CredRow }) => {
        creds.push(data);
        return Promise.resolve();
      },
    },
    tenantStaffMembership: {
      create: ({ data }: { data: { tenantId: string; personId: string } }) => {
        memberships.push(data);
        return Promise.resolve({
          ...data,
          id: 'm1',
          userType: UserType.INTERNAL,
        });
      },
    },
    userBranchProfile: { create: () => Promise.resolve() },
  };

  const prisma = {
    person: {
      findFirst: ({ where }: { where: PersonWhere }) =>
        Promise.resolve(persons.find((p) => personMatches(p, where)) ?? null),
    },
    tenantStaffMembership: {
      findFirst: ({
        where,
      }: {
        where: { tenantId: string; personId: string };
      }) =>
        Promise.resolve(
          memberships.find(
            (m) =>
              m.tenantId === where.tenantId && m.personId === where.personId,
          ) ?? null,
        ),
    },
    personCredentials: { findFirst: () => Promise.resolve(null) },
    withTenant: (_t: string, fn: (t: typeof tx) => unknown) =>
      opts.txError
        ? // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the test throws a Prisma-shaped plain object
          Promise.reject(opts.txError)
        : fn(tx),
  };

  const service = new UsersService(
    prisma as never,
    {
      hash: () => Promise.resolve('hash-of-staff-password'),
      generateTempPassword: () => 'Tmp-1',
    } as never,
    { generate: () => Promise.resolve('USR-GEN-1') } as never,
    { encrypt: (v: string) => v } as never,
    { findById: () => Promise.resolve({ branchType: 'DIAGNOSTIC' }) } as never,
    {
      resolveByKey: () =>
        Promise.resolve({ id: 'role-x', key: 'custom-role', isSystem: false }),
    } as never,
    { emitAsync: () => Promise.resolve() } as never,
    { get: () => undefined } as never,
  );
  return { service, persons, creds, memberships, personUpdates, credUpdates };
}

const patientPerson = (over: Partial<PersonRow> = {}): PersonRow => ({
  id: 'patient-person',
  phone: '9866666666',
  email: 'neha@example.test',
  isPatient: true,
  isStaff: false,
  deletedAt: null,
  ...over,
});
const patientLogin = (): CredRow => ({
  personId: 'patient-person',
  accountKind: 'PATIENT',
  phone: '9866666666',
  email: 'neha@example.test',
  systemUsername: 'PTL-1',
  passwordHash: 'patient-password-hash',
  isTempPassword: true,
});
const dto = (over: Partial<CreateUserDto> = {}): CreateUserDto => ({
  employeeName: 'Front Desk',
  username: 'front_desk',
  dateOfBirth: '1990-01-01',
  gender: 'FEMALE',
  email: 'staff@example.test',
  mobileNumber: '9866666666',
  password: 'Staff-Pass-1!',
  userType: UserType.INTERNAL,
  ...over,
});

/** A Prisma unique-violation error naming the index that clashed. */
const uniqueViolation = (index: string) =>
  new Prisma.PrismaClientKnownRequestError('unique', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: [index] },
  });

describe('createUser: phone already held by a patient (per-type uniqueness)', () => {
  it('staff get their OWN person that keeps the phone, next to the patient', async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    const res = await t.service.createUser(TENANT, dto(), 'admin');

    expect(res.person.id).not.toBe('patient-person');
    expect(res.person.phone).toBe('9866666666');
    expect(res.person.isStaff).toBe(true);
    expect(res.person.isPatient).toBe(false);
    expect(t.creds.find((c) => c.personId === res.person.id)?.phone).toBe(
      '9866666666',
    );
  });

  it('the new staff login is a STAFF login (accountKind)', async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    const res = await t.service.createUser(TENANT, dto(), 'admin');
    expect(t.creds.find((c) => c.personId === res.person.id)).toMatchObject({
      accountKind: 'STAFF',
    });
  });

  it("leaves the patient's person and login exactly as they were", async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    await t.service.createUser(TENANT, dto(), 'admin');

    const patient = t.persons.find((p) => p.id === 'patient-person')!;
    expect(patient).toMatchObject({
      phone: '9866666666',
      isPatient: true,
      isStaff: false,
    });
    expect(t.personUpdates.filter((u) => u.id === 'patient-person')).toEqual(
      [],
    );
    expect(t.credUpdates).toEqual([]);
    expect(t.creds.find((c) => c.personId === 'patient-person')).toEqual(
      patientLogin(),
    );
  });

  it('the staff login gets its own password and username', async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    const res = await t.service.createUser(TENANT, dto(), 'admin');
    const staffLogin = t.creds.find((c) => c.personId === res.person.id)!;
    expect(staffLogin.passwordHash).toBe('hash-of-staff-password');
    expect(staffLogin.systemUsername).toBe('front_desk');
    expect(staffLogin.email).toBe('staff@example.test');
  });

  it("the patient's own email is no longer a clash: staff may use the same email", async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    const res = await t.service.createUser(
      TENANT,
      dto({ email: 'neha@example.test' }),
      'admin',
    );
    expect(res.person.id).not.toBe('patient-person');
    expect(res.person.email).toBe('neha@example.test');
    expect(t.creds.find((c) => c.personId === res.person.id)?.email).toBe(
      'neha@example.test',
    );
    // the patient keeps hers untouched
    expect(t.persons.find((p) => p.id === 'patient-person')?.email).toBe(
      'neha@example.test',
    );
  });

  it('another STAFF person holding the email is still refused', async () => {
    const otherStaff = patientPerson({
      id: 'other-staff',
      phone: '9800000001',
      email: 'staff@example.test',
      isPatient: false,
      isStaff: true,
    });
    const t = makeService({ persons: [otherStaff] });
    await expect(
      t.service.createUser(
        TENANT,
        dto({ mobileNumber: '9877777777', email: 'staff@example.test' }),
        'admin',
      ),
    ).rejects.toBeInstanceOf(PersonEmailTakenException);
    expect(t.persons).toHaveLength(1);
    expect(t.memberships).toHaveLength(0);
  });

  it('staff of ANOTHER lab (not a patient) are still reused', async () => {
    const other = patientPerson({
      id: 'other-staff',
      isPatient: false,
      isStaff: true,
      email: 'o@example.test',
    });
    const t = makeService({
      persons: [other],
      creds: [{ ...patientLogin(), personId: 'other-staff' }],
      staffOf: [{ tenantId: 'lab-b', personId: 'other-staff' }],
    });
    const res = await t.service.createUser(TENANT, dto(), 'admin');
    expect(res.person.id).toBe('other-staff');
    expect(t.persons).toHaveLength(1);
  });

  it('a person who is ALREADY both staff and patient is reused as before (nothing new is merged)', async () => {
    const both = patientPerson({
      id: 'both',
      isStaff: true,
      email: 'b@example.test',
    });
    const t = makeService({
      persons: [both],
      creds: [{ ...patientLogin(), personId: 'both' }],
      staffOf: [{ tenantId: 'lab-b', personId: 'both' }],
    });
    const res = await t.service.createUser(TENANT, dto(), 'admin');
    expect(res.person.id).toBe('both');
  });

  it('a person already staff in THIS lab is still refused', async () => {
    const t = makeService({
      persons: [patientPerson({ isStaff: true, isPatient: false })],
      staffOf: [{ tenantId: TENANT, personId: 'patient-person' }],
    });
    await expect(
      t.service.createUser(TENANT, dto(), 'admin'),
    ).rejects.toBeInstanceOf(PersonAlreadyStaffException);
  });

  it('a phone nobody holds still creates a normal person that keeps the phone', async () => {
    const t = makeService({ persons: [] });
    const res = await t.service.createUser(
      TENANT,
      dto({ mobileNumber: '9877777777' }),
      'admin',
    );
    expect(res.person.phone).toBe('9877777777');
    expect(t.creds.find((c) => c.personId === res.person.id)?.phone).toBe(
      '9877777777',
    );
  });
});

describe('createUser: a clash the up-front checks cannot see', () => {
  it('a unique violation on the phone index is a typed 409, not a raw 500', async () => {
    const t = makeService({
      persons: [],
      txError: uniqueViolation('persons_phone_staff_key'),
    });
    await expect(
      t.service.createUser(TENANT, dto(), 'admin'),
    ).rejects.toBeInstanceOf(PersonPhoneTakenException);
  });

  it('a unique violation on a login phone index is the same typed 409', async () => {
    const t = makeService({
      persons: [],
      txError: uniqueViolation('person_credentials_phone_staff_key'),
    });
    await expect(
      t.service.createUser(TENANT, dto(), 'admin'),
    ).rejects.toBeInstanceOf(PersonPhoneTakenException);
  });

  it('a unique violation on the email index is a typed email 409', async () => {
    const t = makeService({
      persons: [],
      txError: uniqueViolation('persons_email_staff_key'),
    });
    await expect(
      t.service.createUser(TENANT, dto(), 'admin'),
    ).rejects.toBeInstanceOf(PersonEmailTakenException);
  });

  it('any other error is rethrown unchanged', async () => {
    const boom = new Error('db down');
    const t = makeService({ persons: [], txError: boom });
    await expect(t.service.createUser(TENANT, dto(), 'admin')).rejects.toBe(
      boom,
    );
  });
});

describe('createQuickStaff: phone already held by a patient', () => {
  const quick = (
    over: Partial<CreateQuickStaffDto> = {},
  ): CreateQuickStaffDto => ({
    name: 'Quick Phleb',
    role: 'custom-role',
    mobileNumber: '9866666666',
    modules: [],
    ...over,
  });

  it('creates a separate staff person that keeps the phone and leaves the patient alone', async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    const res = await t.service.createQuickStaff(
      TENANT,
      'branch-1',
      quick(),
      'admin',
    );

    expect(res.id).not.toBe('patient-person');
    const staff = t.persons.find((p) => p.id === res.id)!;
    expect(staff).toMatchObject({
      phone: '9866666666',
      isStaff: true,
      isPatient: false,
    });
    expect(t.creds.find((c) => c.personId === res.id)).toMatchObject({
      phone: '9866666666',
      accountKind: 'STAFF',
    });
    expect(t.credUpdates).toEqual([]);
    expect(t.creds.find((c) => c.personId === 'patient-person')).toEqual(
      patientLogin(),
    );
    expect(t.persons.find((p) => p.id === 'patient-person')).toMatchObject({
      isStaff: false,
    });
  });

  it('a phone nobody holds keeps the phone', async () => {
    const t = makeService({ persons: [] });
    const res = await t.service.createQuickStaff(
      TENANT,
      'branch-1',
      quick({ mobileNumber: '9877777777' }),
      'admin',
    );
    expect(t.persons.find((p) => p.id === res.id)?.phone).toBe('9877777777');
  });
});
