import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { UsersService } from '../users/users.service';
import { TenantService } from '../tenant/tenant.service';
import { BranchService } from '../branch/branch.service';
import { AuthRoleService } from '../auth-role/auth-role.service';
import { AuthService } from './auth.service';
import { InvalidCredentialsException } from './exceptions/auth.exceptions';

/**
 * Business login lookup. A staff login and a patient login may share a phone number or email
 * (unique per account type, decided 2026-12-03), so the lookup reads STAFF logins ONLY: a patient login
 * is never read, counted against or answered here.
 */
describe('AuthService.login — which login row answers (STAFF logins only)', () => {
  const prismaMock = {
    personCredentials: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    person: { findFirst: jest.fn() },
    tenantStaffMembership: { findFirst: jest.fn() },
    refreshToken: { create: jest.fn() },
    runWithTenant: jest.fn((_t: string, cb: () => unknown) => cb()),
  };
  const jwtMock = { sign: jest.fn(() => 'signed-token') };
  const passwordMock = { verify: jest.fn(), verifyDummy: jest.fn() };
  const usersMock = { getPersonProfiles: jest.fn() };
  let service: AuthService;

  const cred = (over: Record<string, unknown> = {}) => ({
    id: 'cred-1',
    personId: 'person-1',
    accountKind: 'STAFF',
    passwordHash: 'hash',
    lockedUntil: null,
    ...over,
  });
  const person = (over: Record<string, unknown> = {}) => ({
    id: 'person-1',
    isActive: true,
    isStaff: true,
    isPatient: false,
    ownerTenantId: 't1',
    platformMrn: 'KAL-1',
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.personCredentials.findFirst.mockResolvedValue(cred());
    prismaMock.personCredentials.update.mockResolvedValue({
      failedAttempts: 1,
    });
    prismaMock.person.findFirst.mockResolvedValue(person());
    prismaMock.personCredentials.findUnique.mockResolvedValue(null);
    prismaMock.tenantStaffMembership.findFirst.mockResolvedValue(null);
    prismaMock.refreshToken.create.mockResolvedValue({});
    passwordMock.verify.mockResolvedValue(true);
    passwordMock.verifyDummy.mockResolvedValue(undefined);
    usersMock.getPersonProfiles.mockResolvedValue([]);
    service = new AuthService(
      prismaMock as unknown as PrismaService,
      jwtMock as unknown as JwtService,
      passwordMock as unknown as PasswordService,
      usersMock as unknown as UsersService,
      {} as TenantService,
      {} as BranchService,
      {} as AuthRoleService,
      { get: (_k: string, d: unknown) => d } as unknown as ConfigService,
    );
  });

  it('looks the login up by phone, email or username, never a deleted one, STAFF logins only', async () => {
    await service.login(
      { identifier: '9876543210', password: 'pw' },
      '1.1.1.1',
    );

    expect(prismaMock.personCredentials.findFirst).toHaveBeenCalledTimes(1);
    expect(prismaMock.personCredentials.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { phone: '9876543210' },
          { email: '9876543210' },
          { systemUsername: '9876543210' },
        ],
        deletedAt: null,
        // a PATIENT login (even one holding the same phone/email) is never read here
        accountKind: 'STAFF',
      },
    });
  });

  it('a staff login signs in', async () => {
    const res = await service.login(
      { identifier: '9876543210', password: 'pw' },
      '1.1.1.1',
    );
    expect(res.accessToken).toBe('signed-token');
  });

  it('a number nobody holds is "invalid credentials"; the same bcrypt work is done on a dummy hash, and no real password is checked', async () => {
    prismaMock.personCredentials.findFirst.mockResolvedValue(null);
    await expect(
      service.login({ identifier: '9000000000', password: 'pw' }, '1.1.1.1'),
    ).rejects.toBeInstanceOf(InvalidCredentialsException);
    expect(passwordMock.verify).not.toHaveBeenCalled();
    expect(passwordMock.verifyDummy).toHaveBeenCalledTimes(1);
  });

  it('a number held only by a PATIENT login finds nothing here: plain "invalid credentials", nothing counted against the patient', async () => {
    // the query filters on STAFF, so the database returns no row for a patient-only number
    prismaMock.personCredentials.findFirst.mockResolvedValue(null);
    await expect(
      service.login({ identifier: '9876543210', password: 'pw' }, '1.1.1.1'),
    ).rejects.toBeInstanceOf(InvalidCredentialsException);
    expect(prismaMock.personCredentials.update).not.toHaveBeenCalled();
  });

  it("a wrong password counts a failed attempt on the row that answered (the staff login), never on a patient's", async () => {
    passwordMock.verify.mockResolvedValue(false);
    await expect(
      service.login({ identifier: '9876543210', password: 'bad' }, '1.1.1.1'),
    ).rejects.toBeInstanceOf(InvalidCredentialsException);
    expect(prismaMock.personCredentials.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'cred-1' } }),
    );
  });
});
