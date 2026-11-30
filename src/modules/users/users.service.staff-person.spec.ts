import { UserType } from '@prisma/client';
import { UsersService } from './users.service';
import {
  PersonAlreadyStaffException,
  PersonEmailTakenException,
} from './exceptions/users.exceptions';
import type { CreateUserDto } from './dto/create-user.dto';
import type { CreateQuickStaffDto } from './dto/create-quick-staff.dto';

/**
 * Creating a staff user whose phone already belongs to a person:
 *  - a PATIENT-only person is never reused (she would share one login with the staff
 *    member: the staff password would replace hers and open her patient portal). The
 *    staff member gets a separate person with NO phone, and the patient's person and
 *    login are left exactly as they were;
 *  - staff of another lab (not a patient) are still reused;
 *  - a person already staff in this lab is still refused;
 *  - the patient's own email is refused, never copied.
 * Prisma is a small in-memory fake covering only the calls these paths make.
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
  phone: string | null;
  email: string | null;
  systemUsername: string;
  passwordHash: string;
  isTempPassword: boolean;
}

function makeService(opts: {
  persons: PersonRow[];
  creds?: CredRow[];
  staffOf?: Array<{ tenantId: string; personId: string }>;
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
      findFirst: ({ where }: { where: { phone?: string; email?: string } }) =>
        Promise.resolve(
          persons.find(
            (p) =>
              (where.phone !== undefined && p.phone === where.phone) ||
              (where.email !== undefined && p.email === where.email),
          ) ?? null,
        ),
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
    withTenant: (_t: string, fn: (t: typeof tx) => unknown) => fn(tx),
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

describe('createUser: phone already held by a person', () => {
  it('a PATIENT-only person is not reused: staff get a separate person with no phone', async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    const res = await t.service.createUser(TENANT, dto(), 'admin');

    expect(res.person.id).not.toBe('patient-person');
    expect(res.person.phone).toBeNull();
    expect(res.person.isStaff).toBe(true);
    expect(res.person.isPatient).toBe(false);
    expect(t.creds.find((c) => c.personId === res.person.id)?.phone).toBeNull();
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

  it("the patient's own email is refused, not copied", async () => {
    const t = makeService({
      persons: [patientPerson()],
      creds: [patientLogin()],
    });
    await expect(
      t.service.createUser(
        TENANT,
        dto({ email: 'neha@example.test' }),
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

  it('creates a separate staff person with no phone and leaves the patient alone', async () => {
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
      phone: null,
      isStaff: true,
      isPatient: false,
    });
    expect(t.creds.find((c) => c.personId === res.id)?.phone).toBeNull();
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
