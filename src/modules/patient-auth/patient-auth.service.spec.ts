/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method */
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { InvalidPasswordException } from '../auth/exceptions/auth.exceptions';
import { PatientAuthService } from './patient-auth.service';
import {
  PATIENT_ACCESS_TOKEN_TYPE,
  PATIENT_BOOTSTRAP_TOKEN_TYPE,
  PATIENT_TEMP_PASSWORD,
  PATIENT_TOKEN_TYPE,
} from './constants/patient-auth.constant';
import {
  PatientAccountInactiveException,
  PatientAccountLockedException,
  PatientInvalidBootstrapTokenException,
  PatientInvalidCredentialsException,
  PatientInvalidRefreshTokenException,
  PatientNoLoginAccessException,
  PatientTenantNotSelectableException,
} from './exceptions/patient-auth.exceptions';

const PERSON = 'person-1';
const TENANT = 'tenant-1';
const IP = '10.0.0.1';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

type Creds = {
  id: string;
  personId: string;
  passwordHash: string;
  isTempPassword: boolean;
  failedAttempts: number;
  lockedUntil: Date | null;
};
const creds = (over: Partial<Creds> = {}): Creds => ({
  id: 'cred-1',
  personId: PERSON,
  passwordHash: 'hash',
  isTempPassword: false,
  failedAttempts: 0,
  lockedUntil: null,
  ...over,
});

/**
 * Patient-portal login, session and password rules, with a mocked database and a REAL
 * `JwtService` (so a token-type mix-up is caught by real signature/type checks). The login
 * lookup, lockout, enrolment and refresh-rotation edge cases live here; the end-to-end
 * behaviour is in `test/patient-login`.
 */
describe('PatientAuthService', () => {
  let prisma: {
    personCredentials: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
    person: { findFirst: jest.Mock };
    personTenantEnrollment: { findFirst: jest.Mock; findMany: jest.Mock };
    tenant: { findMany: jest.Mock };
    refreshToken: {
      create: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    withTenant: jest.Mock;
  };
  let tx: { patient: { findFirst: jest.Mock; count: jest.Mock } };
  let pw: PasswordService;
  let jwt: JwtService;
  let service: PatientAuthService;

  beforeEach(() => {
    tx = {
      patient: {
        count: jest.fn().mockResolvedValue(1), // she has an active row in every enrolled lab
        findFirst: jest.fn().mockResolvedValue({
          id: 'patient-1',
          branchId: 'branch-1',
          salutation: null,
          firstName: 'Riya',
          middleName: null,
          lastName: 'Shah',
        }),
      },
    };
    prisma = {
      personCredentials: {
        findFirst: jest.fn().mockResolvedValue(creds()),
        findUnique: jest.fn().mockResolvedValue({ isTempPassword: false }),
        update: jest.fn().mockResolvedValue({ failedAttempts: 1 }),
      },
      person: {
        findFirst: jest.fn().mockResolvedValue({
          id: PERSON,
          isActive: true,
          isPatient: true,
          platformMrn: 'KAL-1',
        }),
      },
      personTenantEnrollment: {
        findFirst: jest.fn().mockResolvedValue({ id: 'enr-1' }),
        findMany: jest.fn().mockResolvedValue([{ tenantId: TENANT }]),
      },
      tenant: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: TENANT,
            name: 'Lab One',
            slug: 'lab-one',
            shortName: 'L1',
            logoUrl: null,
          },
        ]),
      },
      refreshToken: {
        create: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      withTenant: jest.fn((_t: string, fn: (c: unknown) => unknown) => fn(tx)),
    };
    pw = new PasswordService({
      get: (_k: string, d: unknown) => d,
    } as unknown as ConfigService);
    jest.spyOn(pw, 'verify').mockResolvedValue(true);
    jest.spyOn(pw, 'verifyDummy').mockResolvedValue(undefined);
    jest.spyOn(pw, 'hash').mockResolvedValue('new-hash');
    jwt = new JwtService({ secret: 'unit-test-secret' });
    service = new PatientAuthService(
      prisma as unknown as PrismaService,
      pw,
      jwt,
      { get: (_k: string, d: unknown) => d } as unknown as ConfigService,
    );
  });

  // ───────────────────────────── login ─────────────────────────────
  describe('login', () => {
    const login = (identifier = '9876543210', password = 'whatever') =>
      service.login({ identifier, password }, IP);

    it('looks the login up by phone, email or upper-cased username, never a deleted one, PATIENT logins only', async () => {
      await login('  ptl-ab12cd  ');

      expect(prisma.personCredentials.findFirst).toHaveBeenCalledWith({
        where: {
          OR: [
            { phone: 'ptl-ab12cd' },
            { email: 'ptl-ab12cd' },
            { systemUsername: 'PTL-AB12CD' },
          ],
          deletedAt: null,
          // a STAFF login (even one holding the same phone/email) is never read here
          accountKind: 'PATIENT',
        },
      });
    });

    it('reads only PATIENT logins in the exact AND the forgiving lookup', async () => {
      prisma.personCredentials.findFirst.mockClear();
      prisma.personCredentials.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(creds());
      await login('+91 98765 43210');
      const calls = prisma.personCredentials.findFirst.mock.calls as Array<
        [{ where: { accountKind?: unknown } }]
      >;
      expect(calls).toHaveLength(2);
      expect(calls[0]![0].where.accountKind).toBe('PATIENT');
      expect(calls[1]![0].where.accountKind).toBe('PATIENT');
    });

    it('rejects an unknown identifier without ever checking a password', async () => {
      prisma.personCredentials.findFirst.mockResolvedValue(null);

      await expect(login()).rejects.toBeInstanceOf(
        PatientInvalidCredentialsException,
      );
      expect(pw.verify).not.toHaveBeenCalled();
      // but the same bcrypt work is done on a dummy hash, so "no such login" is not faster
      expect(pw.verifyDummy).toHaveBeenCalledTimes(1);
    });

    it('refuses a locked account BEFORE checking the password, so a right password cannot unlock it', async () => {
      prisma.personCredentials.findFirst.mockResolvedValue(
        creds({ lockedUntil: new Date(Date.now() + 60_000) }),
      );

      await expect(login()).rejects.toBeInstanceOf(
        PatientAccountLockedException,
      );
      expect(pw.verify).not.toHaveBeenCalled();
    });

    it('lets an account in once its lock time has passed', async () => {
      prisma.personCredentials.findFirst.mockResolvedValue(
        creds({ lockedUntil: new Date(Date.now() - 1_000) }),
      );

      await expect(login()).resolves.toMatchObject({
        mustChangePassword: false,
      });
    });

    it('an inactive person gets the SAME answer as a wrong password (F12), so her state is not revealed', async () => {
      prisma.person.findFirst.mockResolvedValue({
        id: PERSON,
        isActive: false,
        isPatient: true,
        platformMrn: 'KAL-1',
      });

      await expect(login()).rejects.toBeInstanceOf(
        PatientInvalidCredentialsException,
      );
      // the same password work is done, so the answer also takes the same time
      expect(pw.verify).toHaveBeenCalledTimes(1);
      // and it is not counted as a failed attempt (nothing to lock)
      expect(prisma.personCredentials.update).not.toHaveBeenCalled();
    });

    it('a login whose person row is gone (deleted) also answers like a wrong password', async () => {
      prisma.person.findFirst.mockResolvedValue(null);

      await expect(login()).rejects.toBeInstanceOf(
        PatientInvalidCredentialsException,
      );
    });

    it('a LOCKED account still says so (decided: the patient needs to know to wait)', async () => {
      prisma.personCredentials.findFirst.mockResolvedValue({
        id: 'cred-1',
        personId: PERSON,
        passwordHash: 'hash',
        isTempPassword: false,
        lockedUntil: new Date(Date.now() + 60_000),
      });

      await expect(login()).rejects.toBeInstanceOf(
        PatientAccountLockedException,
      );
    });

    it('a wrong password counts a failed attempt and answers "invalid credentials"', async () => {
      jest.spyOn(pw, 'verify').mockResolvedValue(false);
      prisma.personCredentials.update.mockResolvedValue({ failedAttempts: 9 });

      await expect(login()).rejects.toBeInstanceOf(
        PatientInvalidCredentialsException,
      );
      expect(prisma.personCredentials.update).toHaveBeenCalledTimes(1);
      expect(prisma.personCredentials.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { failedAttempts: { increment: 1 } },
        }),
      );
    });

    it('the 10th wrong password locks the account for 15 minutes and says so', async () => {
      jest.spyOn(pw, 'verify').mockResolvedValue(false);
      prisma.personCredentials.update.mockResolvedValueOnce({
        failedAttempts: 10,
      });
      const before = Date.now();

      await expect(login()).rejects.toBeInstanceOf(
        PatientAccountLockedException,
      );

      const lock = prisma.personCredentials.update.mock.calls[1][0] as {
        data: { lockedUntil: Date };
      };
      const minutes = (lock.data.lockedUntil.getTime() - before) / 60_000;
      expect(minutes).toBeGreaterThan(14.9);
      expect(minutes).toBeLessThan(15.1);
    });

    it('keeps counting past 10 (parallel guesses) and keeps the account locked', async () => {
      jest.spyOn(pw, 'verify').mockResolvedValue(false);
      prisma.personCredentials.update.mockResolvedValueOnce({
        failedAttempts: 25,
      });

      await expect(login()).rejects.toBeInstanceOf(
        PatientAccountLockedException,
      );
    });

    it('a right password on a person who is not a patient is refused and does not reset the counter', async () => {
      prisma.person.findFirst.mockResolvedValue({
        id: PERSON,
        isActive: true,
        isPatient: false,
        platformMrn: 'KAL-1',
      });

      await expect(login()).rejects.toBeInstanceOf(
        PatientNoLoginAccessException,
      );
      expect(prisma.personCredentials.update).not.toHaveBeenCalled();
    });

    it('refuses a login with no lab enrolment at all', async () => {
      prisma.personTenantEnrollment.findMany.mockResolvedValue([]);

      await expect(login()).rejects.toBeInstanceOf(
        PatientNoLoginAccessException,
      );
      expect(prisma.tenant.findMany).not.toHaveBeenCalled();
    });

    it('refuses a login whose only labs are deleted', async () => {
      prisma.tenant.findMany.mockResolvedValue([]);

      await expect(login()).rejects.toBeInstanceOf(
        PatientNoLoginAccessException,
      );
    });

    it('lists each lab once even when she has several enrolments (branches) in it', async () => {
      prisma.personTenantEnrollment.findMany.mockResolvedValue([
        { tenantId: TENANT },
        { tenantId: TENANT },
      ]);

      await login();

      expect(prisma.tenant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: [TENANT] }, deletedAt: null },
        }),
      );
    });

    it('success resets the failure counter and the lock, and stamps the time and ip', async () => {
      await login();

      expect(prisma.personCredentials.update).toHaveBeenCalledWith({
        where: { id: 'cred-1' },
        data: expect.objectContaining({
          failedAttempts: 0,
          lockedUntil: null,
          lastLoginIp: IP,
        }),
      });
    });

    it('success on a temporary password says the password must be changed, and signs a bootstrap token only', async () => {
      prisma.personCredentials.findFirst.mockResolvedValue(
        creds({ isTempPassword: true }),
      );

      const out = await login();

      expect(out.mustChangePassword).toBe(true);
      const payload = jwt.verify<{
        type: string;
        must_change_password: boolean;
      }>(out.bootstrapToken);
      expect(payload.type).toBe(PATIENT_BOOTSTRAP_TOKEN_TYPE);
      expect(payload.must_change_password).toBe(true);
    });

    it('does not leak which part was wrong: unknown login and wrong password give the same error', async () => {
      prisma.personCredentials.findFirst.mockResolvedValueOnce(null);
      const unknown = await login().catch((e: Error) => e);
      jest.spyOn(pw, 'verify').mockResolvedValue(false);
      const wrong = await login().catch((e: Error) => e);

      expect(unknown).toBeInstanceOf(PatientInvalidCredentialsException);
      expect(wrong).toBeInstanceOf(PatientInvalidCredentialsException);
    });

    // ---- G1: the forgiving forms people really type
    describe('what was typed (G1)', () => {
      const firstExactThenRelaxed = (found: Creds | null = creds()) =>
        prisma.personCredentials.findFirst
          .mockResolvedValueOnce(null) // the exact lookup finds nothing
          .mockResolvedValueOnce(found); // the forgiving lookup

      const relaxedWhere = () =>
        (
          prisma.personCredentials.findFirst.mock.calls[1] as [
            { where: { OR: Array<Record<string, unknown>>; deletedAt: null } },
          ]
        )[0].where;

      it.each([
        '+91 98765 43210',
        '+919876543210',
        '98765 43210',
        '98765-43210',
        '098765 43210',
        '(98765) 43210',
        '98765432101', // the 11 digits the app accepts: keyed by the last 10
      ])(
        'a number typed as "%s" is found by its 10-digit key',
        async (typed) => {
          firstExactThenRelaxed();

          await expect(login(typed)).resolves.toMatchObject({
            mustChangePassword: false,
          });

          const key = typed.replace(/\D/g, '').slice(-10);
          expect(relaxedWhere().OR).toContainEqual({ phone: key });
          expect(relaxedWhere().deletedAt).toBeNull();
        },
      );

      it('an email typed in another letter case is found without regard to case', async () => {
        firstExactThenRelaxed();

        await login('Riya@Example.COM');

        expect(relaxedWhere().OR).toContainEqual({
          email: { equals: 'Riya@Example.COM', mode: 'insensitive' },
        });
      });

      it('an exact match always wins: the forgiving lookup is not even tried', async () => {
        await login('9876543210');

        expect(prisma.personCredentials.findFirst).toHaveBeenCalledTimes(1);
      });

      it('a plain 10-digit number that is not found is not looked up a second time', async () => {
        prisma.personCredentials.findFirst.mockResolvedValue(null);

        await expect(login('9876543210')).rejects.toBeInstanceOf(
          PatientInvalidCredentialsException,
        );
        expect(prisma.personCredentials.findFirst).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['a generated username', 'PTL-AB12CD'],
        ['plain text', 'riya'],
        ['letters mixed into digits', '98765abcde'],
        ['Arabic-Indic digits', '٩٨٧٦٥٤٣٢١٠'],
        ['wildcards', '%'],
        ['a quote attack', "' OR 1=1 --"],
      ])('%s is never read as a number or an email', async (_n, typed) => {
        prisma.personCredentials.findFirst.mockResolvedValue(null);

        await expect(login(typed)).rejects.toBeInstanceOf(
          PatientInvalidCredentialsException,
        );
        expect(prisma.personCredentials.findFirst).toHaveBeenCalledTimes(1);
      });

      it('a number that is still not found after the forgiving lookup is just "invalid credentials"', async () => {
        prisma.personCredentials.findFirst.mockResolvedValue(null);

        await expect(login('+91 90000 00000')).rejects.toBeInstanceOf(
          PatientInvalidCredentialsException,
        );
        expect(prisma.personCredentials.findFirst).toHaveBeenCalledTimes(2);
      });
    });

    // ---- G6: only labs where she still has an active patient row
    describe('the labs listed at login (G6)', () => {
      const tenant = (id: string, name: string) => ({
        id,
        name,
        slug: id,
        shortName: null,
        logoUrl: null,
      });

      beforeEach(() => {
        prisma.personTenantEnrollment.findMany.mockResolvedValue([
          { tenantId: 'lab-a' },
          { tenantId: 'lab-b' },
        ]);
        prisma.tenant.findMany.mockResolvedValue([
          tenant('lab-a', 'Alpha Lab'),
          tenant('lab-b', 'Beta Lab'),
        ]);
      });

      it('leaves out a lab where her record was deleted, so the first listed lab is one that accepts her', async () => {
        tx.patient.count.mockImplementation(
          ({ where }: { where: { tenantId: string } }) =>
            Promise.resolve(where.tenantId === 'lab-a' ? 0 : 1),
        );

        const out = await login();

        expect(out.businesses.map((b) => b.tenantId)).toEqual(['lab-b']);
      });

      it('lists every lab where she has an active row, in name order', async () => {
        const out = await login();

        expect(out.businesses.map((b) => b.tenantId)).toEqual([
          'lab-a',
          'lab-b',
        ]);
      });

      it('refuses the login when she has no active row anywhere (every record deleted)', async () => {
        tx.patient.count.mockResolvedValue(0);

        await expect(login()).rejects.toBeInstanceOf(
          PatientNoLoginAccessException,
        );
        expect(prisma.personCredentials.update).not.toHaveBeenCalled();
      });

      it("reads each lab's patient rows inside that lab's own tenant scope and never counts a deleted row", async () => {
        await login();

        expect(prisma.withTenant).toHaveBeenCalledWith(
          'lab-a',
          expect.any(Function),
        );
        expect(prisma.withTenant).toHaveBeenCalledWith(
          'lab-b',
          expect.any(Function),
        );
        expect(tx.patient.count).toHaveBeenCalledWith({
          where: {
            tenantId: 'lab-a',
            personId: PERSON,
            deletedAt: null,
            status: { not: 'DRAFT' }, // a DRAFT patient never counts as a lab she can enter
          },
        });
      });
    });
  });

  // ───────────────────────────── select business ─────────────────────────────
  describe('selectBusiness', () => {
    const bootstrap = (over: Record<string, unknown> = {}) =>
      jwt.sign({
        type: PATIENT_BOOTSTRAP_TOKEN_TYPE,
        person_id: PERSON,
        platform_mrn: 'KAL-1',
        must_change_password: false,
        ...over,
      });
    const select = (token: string, tenantId = TENANT) =>
      service.selectBusiness({ bootstrapToken: token, tenantId }, IP);

    it('issues an access + refresh pair for a lab she is enrolled in', async () => {
      const out = await select(bootstrap());

      const access = jwt.verify<{ type: string; tenant_id: string }>(
        out.accessToken,
      );
      expect(access.type).toBe(PATIENT_ACCESS_TOKEN_TYPE);
      expect(access.tenant_id).toBe(TENANT);
      expect(out.patient.patientId).toBe('patient-1');
    });

    it('stores only a HASH of the refresh token, tagged as a patient token for that lab', async () => {
      const out = await select(bootstrap());

      const saved = (
        prisma.refreshToken.create.mock.calls[0][0] as {
          data: { tokenHash: string; tokenType: string; tenantId: string };
        }
      ).data;
      expect(saved.tokenHash).toBe(sha(out.refreshToken));
      expect(saved.tokenHash).not.toBe(out.refreshToken);
      expect(saved.tokenType).toBe(PATIENT_TOKEN_TYPE);
      expect(saved.tenantId).toBe(TENANT);
    });

    it.each([
      ['junk', 'not-a-token'],
      ['empty', ''],
      [
        'signed with another secret',
        new JwtService({ secret: 'x' }).sign({
          type: PATIENT_BOOTSTRAP_TOKEN_TYPE,
          person_id: PERSON,
        }),
      ],
    ])('rejects a %s bootstrap token', async (_n, token) => {
      await expect(select(token)).rejects.toBeInstanceOf(
        PatientInvalidBootstrapTokenException,
      );
    });

    it('rejects an ACCESS token used as a bootstrap token', async () => {
      const access = jwt.sign({
        type: PATIENT_ACCESS_TOKEN_TYPE,
        person_id: PERSON,
      });

      await expect(select(access)).rejects.toBeInstanceOf(
        PatientInvalidBootstrapTokenException,
      );
    });

    it('rejects a bootstrap token with no person in it', async () => {
      await expect(
        select(bootstrap({ person_id: undefined })),
      ).rejects.toBeInstanceOf(PatientInvalidBootstrapTokenException);
    });

    it('rejects an expired bootstrap token', async () => {
      const expired = jwt.sign(
        { type: PATIENT_BOOTSTRAP_TOKEN_TYPE, person_id: PERSON },
        { expiresIn: '-10s' },
      );

      await expect(select(expired)).rejects.toBeInstanceOf(
        PatientInvalidBootstrapTokenException,
      );
    });

    it('refuses a lab she is not enrolled in, and issues nothing', async () => {
      prisma.personTenantEnrollment.findFirst.mockResolvedValue(null);

      await expect(select(bootstrap(), 'other-lab')).rejects.toBeInstanceOf(
        PatientTenantNotSelectableException,
      );
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('checks the enrolment for THIS person and THIS lab, ignoring a deleted enrolment', async () => {
      await select(bootstrap());

      expect(prisma.personTenantEnrollment.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { personId: PERSON, tenantId: TENANT, deletedAt: null },
        }),
      );
    });

    it('refuses when the person was deactivated after logging in', async () => {
      prisma.person.findFirst.mockResolvedValue({
        id: PERSON,
        isActive: false,
        platformMrn: 'KAL-1',
      });

      await expect(select(bootstrap())).rejects.toBeInstanceOf(
        PatientAccountInactiveException,
      );
    });

    it('refuses a lab where her patient row was deleted (enrolment is still there)', async () => {
      tx.patient.findFirst.mockResolvedValue(null);

      await expect(select(bootstrap())).rejects.toBeInstanceOf(
        PatientNoLoginAccessException,
      );
    });

    it('reads the patient row INSIDE the lab transaction and never a deleted row (RLS)', async () => {
      await select(bootstrap());

      expect(prisma.withTenant).toHaveBeenCalledWith(
        TENANT,
        expect.any(Function),
      );
      expect(tx.patient.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: TENANT,
            personId: PERSON,
            deletedAt: null,
            status: { not: 'DRAFT' }, // a draft is never her patient record in the portal
          },
        }),
      );
    });

    it('re-reads the live temporary-password flag instead of trusting the bootstrap token', async () => {
      prisma.personCredentials.findUnique.mockResolvedValue({
        isTempPassword: true,
      });

      const out = await select(bootstrap({ must_change_password: false }));

      expect(out.mustChangePassword).toBe(true);
      expect(
        jwt.verify<{ must_change_password: boolean }>(out.accessToken)
          .must_change_password,
      ).toBe(true);
    });

    it('treats a person with no credentials row as not needing a change (no crash)', async () => {
      prisma.personCredentials.findUnique.mockResolvedValue(null);

      await expect(select(bootstrap())).resolves.toMatchObject({
        mustChangePassword: false,
      });
    });
  });

  // ───────────────────────────── switch business ─────────────────────────────
  describe('switchBusiness', () => {
    it('refuses a lab she is not enrolled in', async () => {
      prisma.personTenantEnrollment.findFirst.mockResolvedValue(null);

      await expect(
        service.switchBusiness(PERSON, { tenantId: 'x' }, IP),
      ).rejects.toBeInstanceOf(PatientTenantNotSelectableException);
    });

    it('issues a pair for the target lab', async () => {
      const out = await service.switchBusiness(
        PERSON,
        { tenantId: TENANT },
        IP,
      );

      expect(out.patient.tenantId).toBe(TENANT);
    });
  });

  // ───────────────────────────── refresh ─────────────────────────────
  describe('refresh', () => {
    const stored = (over: Record<string, unknown> = {}) => ({
      id: 'rt-1',
      personId: PERSON,
      tenantId: TENANT,
      tokenType: PATIENT_TOKEN_TYPE,
      isUsed: false,
      isRevoked: false,
      expiresAt: new Date(Date.now() + 86_400_000),
      ...over,
    });
    const refresh = (raw = 'raw-token') => service.refresh(raw, IP);

    beforeEach(() => {
      prisma.refreshToken.findFirst.mockResolvedValue(stored());
    });

    it('looks the token up by its hash, never the raw value', async () => {
      await refresh('raw-token');

      expect(prisma.refreshToken.findFirst).toHaveBeenCalledWith({
        where: { tokenHash: sha('raw-token'), deletedAt: null },
      });
    });

    it.each([
      ['unknown', null],
      ['already used (replay)', stored({ isUsed: true })],
      ['revoked', stored({ isRevoked: true })],
      ['expired', stored({ expiresAt: new Date(Date.now() - 1) })],
      ['a STAFF refresh token', stored({ tokenType: 'business' })],
      ['a token with no lab', stored({ tenantId: null })],
    ])('refuses a %s refresh token and rotates nothing', async (_n, row) => {
      prisma.refreshToken.findFirst.mockResolvedValue(row);

      await expect(refresh()).rejects.toBeInstanceOf(
        PatientInvalidRefreshTokenException,
      );
      expect(prisma.refreshToken.update).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('marks the old token used BEFORE issuing the new pair (single use)', async () => {
      const order: string[] = [];
      prisma.refreshToken.update.mockImplementation(() => {
        order.push('mark-used');
        return Promise.resolve({});
      });
      prisma.refreshToken.create.mockImplementation(() => {
        order.push('issue');
        return Promise.resolve({});
      });

      await refresh();

      expect(order).toEqual(['mark-used', 'issue']);
    });

    it('a deactivated person gets nothing, and the used token stays burnt', async () => {
      prisma.person.findFirst.mockResolvedValue({
        id: PERSON,
        isActive: false,
        platformMrn: 'KAL-1',
      });

      await expect(refresh()).rejects.toBeInstanceOf(
        PatientAccountInactiveException,
      );
      expect(prisma.refreshToken.update).toHaveBeenCalledTimes(1);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('refuses when her enrolment in that lab was removed', async () => {
      prisma.personTenantEnrollment.findFirst.mockResolvedValue(null);

      await expect(refresh()).rejects.toBeInstanceOf(
        PatientInvalidRefreshTokenException,
      );
    });

    it('refuses when her patient row in that lab was deleted', async () => {
      tx.patient.findFirst.mockResolvedValue(null);

      await expect(refresh()).rejects.toBeInstanceOf(
        PatientInvalidRefreshTokenException,
      );
    });

    it('after a staff password reset the new pair forces a password change', async () => {
      prisma.personCredentials.findUnique.mockResolvedValue({
        isTempPassword: true,
      });

      const out = await refresh();

      expect(out.mustChangePassword).toBe(true);
      expect(
        jwt.verify<{ must_change_password: boolean }>(out.accessToken)
          .must_change_password,
      ).toBe(true);
    });
  });

  // ───────────────────────────── change password ─────────────────────────────
  describe('changePassword', () => {
    const change = (currentPassword: string, newPassword: string) =>
      service.changePassword(PERSON, { currentPassword, newPassword });

    beforeEach(() => {
      prisma.personCredentials.findUnique.mockResolvedValue(creds());
    });

    it('refuses when the person has no login', async () => {
      prisma.personCredentials.findUnique.mockResolvedValue(null);

      await expect(change('a', 'Newpass1')).rejects.toBeInstanceOf(
        PatientInvalidCredentialsException,
      );
    });

    it('refuses a wrong current password and changes nothing', async () => {
      jest.spyOn(pw, 'verify').mockResolvedValue(false);

      await expect(change('wrong', 'Newpass1')).rejects.toBeInstanceOf(
        PatientInvalidCredentialsException,
      );
      expect(prisma.personCredentials.update).not.toHaveBeenCalled();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      ['too short', 'Ab1'],
      ['no capital letter', 'abcdefg1'],
      ['no digit', 'Abcdefgh'],
      ['empty-ish', '        '],
    ])('refuses a new password that is %s', async (_n, bad) => {
      await expect(change('cur', bad)).rejects.toBeInstanceOf(
        InvalidPasswordException,
      );
      expect(prisma.personCredentials.update).not.toHaveBeenCalled();
    });

    it('saves the new hash, clears the temporary flag and signs her out everywhere (patient tokens only)', async () => {
      await change('cur', 'Brand-New-1');

      expect(prisma.personCredentials.update).toHaveBeenCalledWith({
        where: { personId: PERSON },
        data: { passwordHash: 'new-hash', isTempPassword: false },
      });
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: {
          personId: PERSON,
          tokenType: PATIENT_TOKEN_TYPE,
          isRevoked: false,
        },
        data: { isRevoked: true },
      });
    });

    it('accepts a new password that equals the CURRENT (non-temporary) one', async () => {
      // Documents current behaviour: re-using one's own password is allowed.
      await expect(
        change('Same-pass-1', 'Same-pass-1'),
      ).resolves.toBeUndefined();
    });

    it('refuses the shared temporary password as the new password, and keeps the temporary flag on (G3)', async () => {
      await expect(
        change(PATIENT_TEMP_PASSWORD, PATIENT_TEMP_PASSWORD),
      ).rejects.toBeInstanceOf(InvalidPasswordException);

      expect(prisma.personCredentials.update).not.toHaveBeenCalled();
      expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('refuses the temporary password as the new one even when the current password is a different one', async () => {
      await expect(
        change('Some-other-current-1', PATIENT_TEMP_PASSWORD),
      ).rejects.toBeInstanceOf(InvalidPasswordException);
    });

    it('accepts a password that only looks like the temporary one', async () => {
      await expect(
        change('cur', PATIENT_TEMP_PASSWORD + '1'),
      ).resolves.toBeUndefined();
    });
  });

  // ───────────────────────────── logout ─────────────────────────────
  describe('logout', () => {
    it('revokes only her patient sessions (a staff+patient hybrid keeps the staff session)', async () => {
      await service.logout(PERSON);

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: {
          personId: PERSON,
          tokenType: PATIENT_TOKEN_TYPE,
          isRevoked: false,
        },
        data: { isRevoked: true },
      });
    });
  });
});
