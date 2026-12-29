import { InvalidModuleKeyException } from '../../users/exceptions/users.exceptions';
import { BranchRolePermissionService } from './branch-role-permission.service';

/** Miscellaneous on the (branch + role) tier. Prisma is stubbed. */
const DISCOUNT = 'miscellaneous:discount_allowed';
const EMERGENCY = 'miscellaneous:override_emergency_prices';

function makeService(
  overrides: {
    permissionKey: string;
    allowed: boolean;
    numberValue: number | null;
  }[] = [],
  modules = ['registration', 'phlebotomist'],
) {
  const tx = {
    branchRolePermission: { deleteMany: jest.fn(), createMany: jest.fn() },
  };
  const prisma = {
    branchModule: {
      findMany: jest
        .fn()
        .mockResolvedValue(modules.map((moduleKey) => ({ moduleKey }))),
    },
    branchRolePermission: { findMany: jest.fn().mockResolvedValue(overrides) },
    withTenant: jest.fn((_id: string, cb: (t: unknown) => unknown) => cb(tx)),
  };
  const service = new BranchRolePermissionService(
    prisma as never,
    { findById: jest.fn() } as never,
    { findById: jest.fn().mockResolvedValue({ key: 'receptionist' }) } as never,
  );
  return { service, tx };
}

describe('BranchRolePermissionService — Miscellaneous', () => {
  it('lists the six items after the last module, with their saved values', async () => {
    const { service } = makeService([
      { permissionKey: DISCOUNT, allowed: true, numberValue: 15 },
    ]);

    const rows = await service.getForBranchRole('t1', 'b1', 'r1');

    expect(rows.slice(-6).map((r) => r.moduleKey)).toEqual(
      Array(6).fill('miscellaneous'),
    );
    expect(rows.at(-7)?.moduleKey).toBe('phlebotomist');
    expect(rows.find((r) => r.permissionKey === DISCOUNT)).toMatchObject({
      value: 15,
      baselineValue: null,
    });
  });

  it('still returns nothing for a branch with no modules enabled', async () => {
    const { service } = makeService([], []);
    expect(await service.getForBranchRole('t1', 'b1', 'r1')).toEqual([]);
  });

  it('stores the number and the on/off items, and refuses unknown keys', async () => {
    const { service, tx } = makeService();
    const item = (permissionKey: string, value?: number) => ({
      moduleKey: 'miscellaneous',
      permissionKey,
      allowed: true,
      value,
    });

    await service.updateForBranchRole(
      't1',
      'b1',
      'r1',
      { items: [item(DISCOUNT, 15), item(EMERGENCY)] },
      'actor',
    );
    expect(tx.branchRolePermission.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ permissionKey: DISCOUNT, numberValue: 15 }),
        expect.objectContaining({
          permissionKey: EMERGENCY,
          numberValue: null,
        }),
      ],
    });

    await expect(
      service.updateForBranchRole(
        't1',
        'b1',
        'r1',
        { items: [item('miscellaneous:nope')] },
        'actor',
      ),
    ).rejects.toBeInstanceOf(InvalidModuleKeyException);
  });
});

describe('BranchRolePermissionService — grid', () => {
  const branches = [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta' },
  ];
  const roles = ['doctor', 'typist'].map((key) => ({
    id: key,
    key,
    name: key,
    isActive: true,
  }));
  const service = new BranchRolePermissionService(
    {
      branchRolePermission: {
        groupBy: jest.fn().mockResolvedValue([
          { branchId: 'a', authRoleId: 'typist', _count: { _all: 3 } },
          { branchId: 'b', authRoleId: 'typist', _count: { _all: 7 } },
        ]),
      },
    } as never,
    { findOptionsForTenant: jest.fn().mockResolvedValue(branches) } as never,
    { findAllForTenant: jest.fn().mockResolvedValue({ data: roles }) } as never,
  );
  const cells = (rows: Awaited<ReturnType<typeof service.listGrid>>) =>
    rows.map((r) => `${r.branchId}:${r.roleKey}:${r.overriddenCount}`);

  it('lists every branch for the Business Admin', async () => {
    expect(cells(await service.listGrid('t1'))).toEqual([
      'a:doctor:0',
      'a:typist:3',
      'b:doctor:0',
      'b:typist:7',
    ]);
  });

  it('lists only the own branch for a branch login', async () => {
    expect(cells(await service.listGrid('t1', 'b'))).toEqual([
      'b:doctor:0',
      'b:typist:7',
    ]);
  });
});
