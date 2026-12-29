import { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { StaffStatus } from '@prisma/client';
import { tenantContext } from '../../prisma/tenant-context';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { UserBranchScopeException } from './exceptions/users.exceptions';
import { UserBranchScopeGuard } from './guards/user-branch-scope.guard';
import { UserManagementController } from './user-management.controller';
import { UsersService } from './users.service';
import { resolveUserBranchScope } from './utils/user-branch-scope.util';

/**
 * Users page = own branch only. A caller logged in at a branch reaches only users
 * assigned there; a tenant-level login (Business Admin) reaches everyone, unchanged.
 *
 * Fixture: ann + asha at A, ben at B, sam at A and B (default B), root tenant-level,
 * gone revoked from A, lone never assigned.
 */
const TENANT = 't1';
const A = 'branch-a';
const B = 'branch-b';

interface Row {
  [key: string]: unknown;
}

/** Equality / `in` / `not` matcher for the where clauses these reads use. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (cond !== null && typeof cond === 'object') {
      const ops = cond as { in?: unknown[]; not?: unknown };
      if (ops.in && !ops.in.includes(row[key])) return false;
      if ('not' in ops && row[key] === ops.not) return false;
      return true;
    }
    return row[key] === cond;
  });
}

const role = (key: string) => ({ id: `role-${key}`, key, name: key });
const profile = (
  personId: string,
  branchId: string | null,
  roleKey: string,
  extra: Row = {},
): Row => ({
  id: `${personId}@${branchId ?? 'tenant'}`,
  tenantId: TENANT,
  personId,
  branchId,
  authRole: role(roleKey),
  branchStatus: StaffStatus.ACTIVE,
  enabledModules: ['registration'],
  defaultModuleId: 'registration',
  isDefault: true,
  isActive: true,
  deletedAt: null,
  ...extra,
});

function makeService() {
  const people = ['ann', 'asha', 'ben', 'sam', 'root', 'gone', 'lone'];
  const db: Record<string, Row[]> = {
    tenantStaffMembership: people.map((id, i) => ({
      id: `m-${id}`,
      tenantId: TENANT,
      personId: id,
      userCode: `USR-0000${i + 1}`,
      status: id === 'asha' ? StaffStatus.INACTIVE : StaffStatus.ACTIVE,
      isPrimaryAdmin: id === 'root',
      authRole: null,
      deletedAt: null,
    })),
    person: people.map((id) => ({
      id,
      firstName: id,
      email: `${id}@x.test`,
      phone: '9000000000',
      aadhaarNumber: null,
      deletedAt: null,
    })),
    personCredentials: people.map((id) => ({
      personId: id,
      systemUsername: `${id}.user`,
    })),
    userBranchProfile: [
      profile('ann', A, 'receptionist'),
      profile('asha', A, 'phlebotomist', {
        branchStatus: StaffStatus.INACTIVE,
      }),
      profile('ben', B, 'receptionist'),
      profile('sam', A, 'typist', { isDefault: false }),
      profile('sam', B, 'doctor', { defaultModuleId: 'finance' }),
      profile('root', null, 'business_admin'),
      profile('gone', A, 'receptionist', {
        isActive: false,
        deletedAt: new Date(),
      }),
    ],
    branch: [
      { id: A, tenantId: TENANT, name: 'Alpha', deletedAt: null },
      { id: B, tenantId: TENANT, name: 'Beta', deletedAt: null },
    ],
  };
  const model = (name: string) => ({
    findMany: jest.fn((a: { where?: Row } = {}) =>
      Promise.resolve(db[name]!.filter((r) => matches(r, a.where))),
    ),
    findFirst: jest.fn((a: { where?: Row } = {}) =>
      Promise.resolve(db[name]!.find((r) => matches(r, a.where)) ?? null),
    ),
    findUnique: jest.fn((a: { where?: Row } = {}) =>
      Promise.resolve(db[name]!.find((r) => matches(r, a.where)) ?? null),
    ),
  });
  const prisma = Object.fromEntries(Object.keys(db).map((n) => [n, model(n)]));
  const unused = {} as never;
  return new UsersService(
    prisma as never,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
  );
}

const ids = (r: { data: { id: string }[] }) => r.data.map((u) => u.id);

describe('resolveUserBranchScope', () => {
  it('limits every branch login to its branch, whatever the role', () => {
    for (const profileKey of ['branch_admin', 'lab_technician', null]) {
      expect(resolveUserBranchScope({ profileKey, branchId: A })).toBe(A);
    }
  });

  it('does not limit a tenant-level role', () => {
    for (const profileKey of ['business_admin', 'administrator']) {
      expect(resolveUserBranchScope({ profileKey, branchId: null })).toBeNull();
    }
  });

  it('refuses a session with neither a branch nor a role', () => {
    expect(() =>
      resolveUserBranchScope({ profileKey: null, branchId: null }),
    ).toThrow(UserBranchScopeException);
  });
});

describe('UsersService reads inside a branch scope', () => {
  const service = makeService();

  it.each([
    [A, ['ann', 'asha', 'sam']],
    [B, ['ben', 'sam']],
  ])('lists and counts only the users of %s', async (scope, expected) => {
    const res = await service.listUsers(TENANT, {}, scope);
    expect(ids(res)).toEqual(expected);
    expect(res.total).toBe(expected.length);
  });

  it('counts pages inside the branch', async () => {
    const res = await service.listUsers(TENANT, { page: 2, limit: 2 }, A);
    expect(ids(res)).toEqual(['sam']);
    expect(res.total).toBe(3);
  });

  it.each(['ben', 'ben.user', 'ben@x.test', 'USR-00003', 'root', 'lone'])(
    'does not find %s when searching from another branch',
    async (search) => {
      const res = await service.listUsers(TENANT, { search }, A);
      expect(res).toMatchObject({ data: [], total: 0 });
    },
  );

  it('filters by the role and module held at the own branch', async () => {
    const list = (query: object, scope: string) =>
      service.listUsers(TENANT, query, scope).then(ids);
    expect(await list({ role: 'receptionist' }, A)).toEqual(['ann']);
    expect(await list({ role: 'typist' }, A)).toEqual(['sam']);
    expect(await list({ role: 'typist' }, B)).toEqual([]);
    expect(await list({ moduleKey: 'finance' }, A)).toEqual([]);
    expect(await list({ moduleKey: 'finance' }, B)).toEqual(['sam']);
    expect(await list({ status: StaffStatus.INACTIVE }, A)).toEqual(['asha']);
    expect(await list({ status: StaffStatus.INACTIVE }, B)).toEqual([]);
  });

  it('returns only the own-branch assignment of a shared user', async () => {
    const res = await service.listUsers(TENANT, { search: 'sam' }, A);
    expect(res.data[0]).toMatchObject({
      assignedBranches: ['Alpha'],
      branches: [{ branchId: A, roleKey: 'typist' }],
      defaultBranch: 'Beta', // the real default is still shown
    });
    expect(res.data[0]!.branches).toHaveLength(1);

    const detail = await service.getUser(TENANT, 'sam', A);
    expect(detail.branches.map((b) => b.branchId)).toEqual([A]);
  });

  it('lists permission rows of the own branch only', async () => {
    const rows = await service.listProfilePermissions(TENANT, B);
    expect(rows.map((r) => r.id)).toEqual(['ben@branch-b', 'sam@branch-b']);
  });

  it('leaves a tenant-level caller unchanged', async () => {
    const all = await service.listUsers(TENANT, {});
    expect(all.total).toBe(7);
    expect(ids(await service.listUsers(TENANT, { branchId: B }))).toEqual([
      'ben',
      'sam',
    ]);
    // Any branch's role still matches, and every assignment is returned.
    expect(ids(await service.listUsers(TENANT, { role: 'typist' }))).toEqual([
      'sam',
    ]);
    const detail = await service.getUser(TENANT, 'sam');
    expect(detail.branches.map((b) => b.branchId)).toEqual([A, B]);
    expect(await service.listProfilePermissions(TENANT)).toHaveLength(4); // asha is inactive
  });

  it('knows who belongs to a branch', async () => {
    const at = (person: string, branch: string) =>
      service.isUserAtBranch(TENANT, person, branch);
    expect(await at('ann', A)).toBe(true);
    expect(await at('asha', A)).toBe(true); // paused there, still theirs
    expect(await at('sam', A)).toBe(true);
    expect(await at('ann', B)).toBe(false);
    expect(await at('gone', A)).toBe(false);
    expect(await at('root', A)).toBe(false);
    expect(await service.isUserAtBranch('t2', 'ann', A)).toBe(false);
  });
});

describe('findStaffOptions (names for tenant-wide pickers)', () => {
  const service = makeService();

  it('lists the same people as the full list, with three fields only', async () => {
    const res = await service.findStaffOptions(TENANT, {});
    expect(ids(res)).toEqual(ids(await service.listUsers(TENANT, {})));
    expect(res.data[0]).toEqual({
      id: 'ann',
      name: 'ann',
      userCode: 'USR-00001',
    });
  });

  it('searches the name and user code, never the contact details', async () => {
    const find = (search: string) =>
      service.findStaffOptions(TENANT, { search }).then(ids);
    expect(await find(' BEN ')).toEqual(['ben']);
    expect(await find('usr-00003')).toEqual(['ben']);
    expect(await find('ben@x.test')).toEqual([]);
    expect(await find('ben.user')).toEqual([]);
    expect(await find('9000000000')).toEqual([]);
  });

  it('can be narrowed to a branch and paginates', async () => {
    const res = await service.findStaffOptions(TENANT, {
      branchId: A,
      page: 2,
      limit: 2,
    });
    expect(ids(res)).toEqual(['sam']);
    expect(res.total).toBe(3);
  });
});

describe('UserBranchScopeGuard', () => {
  function run(
    user: { branch: string | null; role: string | null } | undefined,
    params: Record<string, string>,
    atBranch = true,
  ) {
    const isUserAtBranch = jest.fn((..._args: string[]) =>
      Promise.resolve(atBranch),
    );
    const runWithTenant = jest.fn((tenantId: string, cb: () => unknown) =>
      tenantContext.run({ tenantId }, cb),
    );
    const guard = new UserBranchScopeGuard(
      { isUserAtBranch } as never,
      { runWithTenant } as never,
    );
    const request = {
      params,
      user: user && {
        tenant_id: TENANT,
        active_branch_id: user.branch,
        active_profile_key: user.role,
      },
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    return {
      result: guard.canActivate(context),
      isUserAtBranch,
      runWithTenant,
    };
  }
  const branchAdmin = { branch: A, role: 'branch_admin' };

  it('allows a user of the own branch, looked up inside the tenant', async () => {
    const { result, isUserAtBranch, runWithTenant } = run(branchAdmin, {
      id: 'ann',
    });
    await expect(result).resolves.toBe(true);
    expect(isUserAtBranch).toHaveBeenCalledWith(TENANT, 'ann', A);
    expect(runWithTenant).toHaveBeenCalledTimes(1);
  });

  it('refuses a user outside the branch, known or not', async () => {
    const { result } = run(branchAdmin, { id: 'ben' }, false);
    await expect(result).rejects.toMatchObject({
      errorCode: 'USER_BRANCH_SCOPE_VIOLATION',
      status: 403,
    });
  });

  it("refuses another branch's assignment even for an own user", async () => {
    const { result } = run(branchAdmin, { id: 'sam', branchId: B });
    await expect(result).rejects.toBeInstanceOf(UserBranchScopeException);
  });

  it('limits a branch login that also has the Business Admin module', async () => {
    const mixed = { branch: A, role: 'lab_technician' };
    await expect(run(mixed, { id: 'ben' }, false).result).rejects.toThrow();
  });

  it('lets a tenant-level login through without a lookup', async () => {
    const { result, isUserAtBranch } = run(
      { branch: null, role: 'business_admin' },
      { id: 'ben', branchId: B },
    );
    await expect(result).resolves.toBe(true);
    expect(isUserAtBranch).not.toHaveBeenCalled();
  });

  it('refuses a session with no branch and no role', async () => {
    const { result } = run({ branch: null, role: null }, { id: 'ann' });
    await expect(result).rejects.toBeInstanceOf(UserBranchScopeException);
  });

  it('ignores routes that name no user (list, roles, me/permissions)', async () => {
    await expect(run({ branch: null, role: null }, {}).result).resolves.toBe(
      true,
    );
  });

  it('covers the whole controller, after the permission check', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, UserManagementController),
    ).toEqual([PermissionGuard, UserBranchScopeGuard]);
  });
});

describe('UserManagementController: branch ids sent in the query or body', () => {
  const own = { profileKey: 'branch_admin', branchId: A };
  const businessAdmin = { profileKey: 'business_admin', branchId: null };
  const item = (branchId: string) => ({ branchId, role: 'receptionist' });
  const make = () => {
    const service = {
      createUser: jest.fn(),
      listUsers: jest.fn(),
      assignBranches: jest.fn(),
      getBranchPermissions: jest.fn(),
      updateBranchPermissions: jest.fn(),
    };
    return {
      service,
      controller: new UserManagementController(service as never),
    };
  };

  it('scopes the list from the token, not from the query', () => {
    const { controller, service } = make();
    void controller.list(TENANT, own, {});
    expect(service.listUsers).toHaveBeenLastCalledWith(TENANT, {}, A);
    void controller.list(TENANT, own, { branchId: A });
    expect(service.listUsers).toHaveBeenCalledTimes(2);
    expect(() => controller.list(TENANT, own, { branchId: B })).toThrow(
      UserBranchScopeException,
    );
    void controller.list(TENANT, businessAdmin, { branchId: B });
    expect(service.listUsers).toHaveBeenLastCalledWith(
      TENANT,
      { branchId: B },
      null,
    );
  });

  it('assigns only the own branch and never revokes the others', () => {
    const { controller, service } = make();
    const assign = (caller: typeof own | typeof businessAdmin, dto: object) =>
      controller.assignBranches(TENANT, caller, 'actor', 'sam', dto as never);
    expect(() => assign(own, { branches: [item(A), item(B)] })).toThrow(
      UserBranchScopeException,
    );
    void assign(own, { branches: [item(A)], shouldRevokeUnlisted: true });
    expect(service.assignBranches).toHaveBeenLastCalledWith(
      TENANT,
      'sam',
      [item(A)],
      'actor',
      false,
    );
    void assign(businessAdmin, {
      branches: [item(B)],
      shouldRevokeUnlisted: true,
    });
    expect(service.assignBranches).toHaveBeenLastCalledWith(
      TENANT,
      'sam',
      [item(B)],
      'actor',
      true,
    );
  });

  it('creates users in the own branch only', () => {
    const { controller, service } = make();
    const create = (caller: typeof own | typeof businessAdmin, dto: object) =>
      controller.create(TENANT, caller, 'actor', dto as never);
    // No branch would allow creating a tenant-level admin.
    expect(() => create(own, { roleKey: 'business_admin' })).toThrow(
      UserBranchScopeException,
    );
    expect(() => create(own, { branches: [] })).toThrow();
    expect(() => create(own, { branches: [item(B)] })).toThrow();
    expect(service.createUser).not.toHaveBeenCalled();
    void create(own, { branches: [item(A)] });
    void create(businessAdmin, { roleKey: 'administrator' });
    expect(service.createUser).toHaveBeenCalledTimes(2);
  });

  it('reads and saves permissions at the own branch only', () => {
    const { controller, service } = make();
    const read = (branchId?: string) =>
      controller.getBranchPermissions(TENANT, own, 'sam', branchId as string);
    const save = (branchId: string) =>
      controller.updateBranchPermissions(TENANT, own, 'actor', 'sam', {
        branchId,
        items: [],
      });
    for (const bad of [B, undefined]) expect(() => read(bad)).toThrow();
    expect(() => save(B)).toThrow(UserBranchScopeException);
    void read(A);
    void save(A);
    expect(service.getBranchPermissions).toHaveBeenCalledTimes(1);
    expect(service.updateBranchPermissions).toHaveBeenCalledTimes(1);
  });
});
