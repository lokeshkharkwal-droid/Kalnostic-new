import { UsersService } from './users.service';
import {
  InvalidModuleKeyException,
  ModuleNotAssignedToUserException,
} from './exceptions/users.exceptions';
import { MODULE_PERMISSION_CATALOG } from '../permissions/constants/module-permissions.constant';

/**
 * The modules assigned to a user at a branch (`UserBranchProfile.enabledModules`)
 * are a hard ceiling on access: a user-level or branch-role allow override for
 * any other module must NOT surface that module (the production bug where a
 * Branch Admin with one module saw every module in the top nav).
 *
 * Prisma is stubbed; only the reads these resolvers make are modelled.
 */
const TENANT = 't1';
const PERSON = 'p1';
const BRANCH = 'b1';
const MISC_DISCOUNT = 'miscellaneous:discount_allowed';
const MISC_PRINT = 'miscellaneous:access_to_print_restricted_reports';
const ALL_BRANCH_MODULES = [
  'branch_admin',
  'business_admin',
  'registration',
  'accession',
  'finance',
  'lab_operations',
];

/** Every catalogue key of a module, as allowed overrides. */
function allowAll(moduleKey: string) {
  return MODULE_PERMISSION_CATALOG.filter((e) => e.moduleKey === moduleKey).map(
    (e) => ({ moduleKey, permissionKey: e.permissionKey, allowed: true }),
  );
}

function firstKey(moduleKey: string): string {
  const entry = MODULE_PERMISSION_CATALOG.find(
    (e) => e.moduleKey === moduleKey,
  );
  if (!entry) throw new Error(`no catalogue entry for ${moduleKey}`);
  return entry.permissionKey;
}

function makeService(opts: {
  enabledModules: string[];
  userOverrides?: {
    permissionKey: string;
    allowed: boolean;
    numberValue?: number;
  }[];
  branchRoleOverrides?: {
    permissionKey: string;
    allowed: boolean;
    numberValue?: number;
  }[];
  hasProfile?: boolean;
  defaultModuleId?: string | null;
  role?: { key: string; name: string };
}) {
  const role = opts.role ?? { key: 'branch_admin', name: 'Branch Admin' };
  const profile = {
    id: 'ubp1',
    tenantId: TENANT,
    personId: PERSON,
    branchId: BRANCH,
    authRoleId: `role-${role.key}`,
    authRole: {
      id: `role-${role.key}`,
      key: role.key,
      name: role.name,
    },
    enabledModules: opts.enabledModules,
    defaultModuleId: opts.defaultModuleId ?? null,
  };
  const tx = {
    userBranchPermission: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const prisma = {
    tenantStaffMembership: {
      findFirst: jest.fn().mockResolvedValue({ id: 'm1', authRole: null }),
    },
    branchModule: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          ALL_BRANCH_MODULES.map((moduleKey) => ({ moduleKey })),
        ),
    },
    userBranchProfile: {
      findMany: jest
        .fn()
        .mockResolvedValue(opts.hasProfile === false ? [] : [profile]),
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.hasProfile === false ? null : profile),
    },
    userBranchPermission: {
      findMany: jest.fn().mockResolvedValue(opts.userOverrides ?? []),
    },
    branchRolePermission: {
      findMany: jest.fn().mockResolvedValue(opts.branchRoleOverrides ?? []),
    },
    withTenant: jest.fn((_id: string, cb: (t: unknown) => unknown) => cb(tx)),
  };
  const branchService = {
    findById: jest.fn().mockResolvedValue({ id: BRANCH }),
  };
  const service = new UsersService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    branchService as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, tx };
}

const moduleKeysOf = (r: { modules: { moduleKey: string }[] }) =>
  r.modules.map((m) => m.moduleKey).sort();

describe('UsersService permissions — assigned modules are the ceiling', () => {
  describe('getMyPermissions', () => {
    it('shows only the assigned module despite allow overrides for others', async () => {
      const { service } = makeService({
        enabledModules: ['branch_admin'],
        userOverrides: [
          ...allowAll('registration'),
          ...allowAll('business_admin'),
          ...allowAll('finance'),
        ],
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(moduleKeysOf(res)).toEqual(['branch_admin']);
      expect(res.allowed.every((k) => k.startsWith('branch_admin:'))).toBe(
        true,
      );
    });

    it('ignores branch-role allow overrides for unassigned modules', async () => {
      const { service } = makeService({
        enabledModules: ['branch_admin'],
        branchRoleOverrides: allowAll('accession'),
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(moduleKeysOf(res)).toEqual(['branch_admin']);
    });

    it('returns every assigned module', async () => {
      const { service } = makeService({
        enabledModules: ['branch_admin', 'registration', 'finance'],
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(moduleKeysOf(res)).toEqual([
        'branch_admin',
        'finance',
        'registration',
      ]);
    });

    it('still applies overrides inside an assigned module', async () => {
      const denied = firstKey('registration');
      const { service } = makeService({
        enabledModules: ['registration'],
        userOverrides: [{ permissionKey: denied, allowed: false }],
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(moduleKeysOf(res)).toEqual(['registration']);
      expect(res.allowed).not.toContain(denied);
    });

    it('falls back to the role template when no modules are assigned', async () => {
      const { service } = makeService({
        enabledModules: [],
        userOverrides: allowAll('finance'),
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      // branch_admin's template is ['branch_admin'].
      expect(moduleKeysOf(res)).toEqual(['branch_admin']);
    });
    it('typist with no modules assigned gets the whole Laboratory + Registration modules', async () => {
      const { service } = makeService({
        enabledModules: [],
        role: { key: 'typist', name: 'Typist' },
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(moduleKeysOf(res)).toEqual(['lab_operations', 'registration']);
      const expected = MODULE_PERMISSION_CATALOG.filter(
        (e) =>
          e.moduleKey === 'lab_operations' || e.moduleKey === 'registration',
      ).map((e) => e.permissionKey);
      expect([...res.allowed].sort()).toEqual([...expected].sort());
    });

    it('typist still honours a branch-role deny override (e.g. Approve off)', async () => {
      const approve = 'lab_operations:reporting__access_to_result_done';
      const { service } = makeService({
        enabledModules: ['lab_operations', 'registration'],
        role: { key: 'typist', name: 'Typist' },
        branchRoleOverrides: [{ permissionKey: approve, allowed: false }],
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(res.allowed).not.toContain(approve);
      expect(res.allowed).toContain(
        'lab_operations:reporting__access_to_enter_result',
      );
    });

    describe('defaultModule (where the app opens after login)', () => {
      it('returns the Default Module saved on the assignment', async () => {
        const { service } = makeService({
          enabledModules: ['registration', 'accession', 'lab_operations'],
          defaultModuleId: 'lab_operations',
        });

        const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

        expect(res.defaultModule).toBe('lab_operations');
      });

      it('is null when no Default Module is set', async () => {
        const { service } = makeService({
          enabledModules: ['registration', 'accession'],
        });

        const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

        expect(res.defaultModule).toBeNull();
      });

      it('is null when the user has no role at the branch', async () => {
        const { service } = makeService({
          enabledModules: [],
          hasProfile: false,
        });

        const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

        expect(res.defaultModule).toBeNull();
        expect(res.allowed).toEqual([]);
      });

      it('does not widen access: a default outside the assigned modules grants nothing', async () => {
        const { service } = makeService({
          enabledModules: ['registration'],
          defaultModuleId: 'finance',
        });

        const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

        // The value is only a hint for the landing page; access is unchanged.
        expect(res.defaultModule).toBe('finance');
        expect(moduleKeysOf(res)).toEqual(['registration']);
        expect(res.allowed.some((k) => k.startsWith('finance:'))).toBe(false);
      });
    });
  });

  describe('getBranchPermissions', () => {
    it('lists only assigned modules in the permission editor', async () => {
      const { service } = makeService({
        enabledModules: ['branch_admin', 'finance'],
        userOverrides: allowAll('registration'),
      });

      const rows = await service.getBranchPermissions(TENANT, PERSON, BRANCH);

      expect([...new Set(rows.map((r) => r.moduleKey))].sort()).toEqual([
        'branch_admin',
        'finance',
        // Not a module: always listed (last), whatever the user is assigned.
        'miscellaneous',
      ]);
      expect(rows.slice(-6).map((r) => r.moduleKey)).toEqual(
        Array(6).fill('miscellaneous'),
      );
    });

    it("resolves Miscellaneous as user value ?? role's value", async () => {
      const { service } = makeService({
        enabledModules: ['finance'],
        userOverrides: [{ permissionKey: MISC_PRINT, allowed: false }],
        branchRoleOverrides: [
          { permissionKey: MISC_PRINT, allowed: true },
          { permissionKey: MISC_DISCOUNT, allowed: true, numberValue: 20 },
        ],
      });

      const rows = await service.getBranchPermissions(TENANT, PERSON, BRANCH);

      const byKey = new Map(rows.map((r) => [r.permissionKey, r]));
      expect(byKey.get(MISC_PRINT)).toMatchObject({
        allowed: false,
        baseline: true,
      });
      expect(byKey.get(MISC_DISCOUNT)).toMatchObject({
        value: 20,
        baselineValue: 20,
      });
    });

    it('never reaches getMyPermissions, even when set', async () => {
      const { service } = makeService({
        enabledModules: ['finance'],
        userOverrides: [
          { permissionKey: MISC_PRINT, allowed: true },
          { permissionKey: MISC_DISCOUNT, allowed: true, numberValue: 20 },
        ],
      });

      const res = await service.getMyPermissions(TENANT, PERSON, BRANCH);

      expect(moduleKeysOf(res)).toEqual(['finance']);
      expect(res.allowed.some((k) => k.startsWith('miscellaneous'))).toBe(
        false,
      );
    });
  });

  describe('updateBranchPermissions', () => {
    const saveMisc = (
      service: UsersService,
      permissionKey: string,
      value?: number,
    ) =>
      service.updateBranchPermissions(
        TENANT,
        PERSON,
        {
          branchId: BRANCH,
          items: [
            { moduleKey: 'miscellaneous', permissionKey, allowed: true, value },
          ],
        },
        'actor',
      );

    it('stores a Miscellaneous number without needing a module', async () => {
      const { service, tx } = makeService({ enabledModules: ['finance'] });

      await saveMisc(service, MISC_DISCOUNT, 0);

      expect(tx.userBranchPermission.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            moduleKey: 'miscellaneous',
            permissionKey: MISC_DISCOUNT,
            numberValue: 0,
          }),
        ],
      });
    });

    it('rejects an unknown Miscellaneous key, and a user with no role here', async () => {
      const { service } = makeService({ enabledModules: ['finance'] });
      await expect(
        saveMisc(service, 'miscellaneous:nope'),
      ).rejects.toBeInstanceOf(InvalidModuleKeyException);

      const none = makeService({ enabledModules: [], hasProfile: false });
      await expect(saveMisc(none.service, MISC_PRINT)).rejects.toBeInstanceOf(
        ModuleNotAssignedToUserException,
      );
    });

    it('rejects an override for an unassigned module', async () => {
      const { service, tx } = makeService({ enabledModules: ['branch_admin'] });

      await expect(
        service.updateBranchPermissions(
          TENANT,
          PERSON,
          {
            branchId: BRANCH,
            items: [
              {
                moduleKey: 'registration',
                permissionKey: firstKey('registration'),
                allowed: true,
              },
            ],
          },
          'actor',
        ),
      ).rejects.toBeInstanceOf(ModuleNotAssignedToUserException);
      expect(tx.userBranchPermission.createMany).not.toHaveBeenCalled();
    });

    it('rejects any override when the user has no assignment at the branch', async () => {
      const { service } = makeService({
        enabledModules: [],
        hasProfile: false,
      });

      await expect(
        service.updateBranchPermissions(
          TENANT,
          PERSON,
          {
            branchId: BRANCH,
            items: [
              {
                moduleKey: 'branch_admin',
                permissionKey: firstKey('branch_admin'),
                allowed: true,
              },
            ],
          },
          'actor',
        ),
      ).rejects.toBeInstanceOf(ModuleNotAssignedToUserException);
    });

    it('accepts overrides inside assigned modules', async () => {
      const { service, tx } = makeService({ enabledModules: ['branch_admin'] });

      await service.updateBranchPermissions(
        TENANT,
        PERSON,
        {
          branchId: BRANCH,
          items: [
            {
              moduleKey: 'branch_admin',
              permissionKey: firstKey('branch_admin'),
              allowed: false,
            },
          ],
        },
        'actor',
      );

      expect(tx.userBranchPermission.deleteMany).toHaveBeenCalled();
      expect(tx.userBranchPermission.createMany).toHaveBeenCalledTimes(1);
    });
  });
});
