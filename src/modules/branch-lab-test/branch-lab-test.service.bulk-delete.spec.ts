import { BranchLabTestService } from './branch-lab-test.service';
import { BranchLabTestsNotDeletableException } from './exceptions/branch-lab-test.exceptions';

type Row = Record<string, unknown> & { id: string };

const row = (id: string, over: Record<string, unknown> = {}): Row => ({
  id,
  testName: `Name ${id}`,
  testCode: `C-${id}`,
  listId: 'L1',
  sourceLabTestId: `src-${id}`,
  isDefault: true,
  ...over,
});

/** `rows` are the selected live rows; `orders` the links the SQL count finds. */
function build(rows: Row[], orders: unknown[] = [], remaining: Row[] = []) {
  const calls: string[] = [];
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  const branchLabTest = {
    findMany: jest
      .fn()
      .mockResolvedValueOnce(rows)
      .mockResolvedValue(remaining),
    updateMany: jest.fn().mockImplementation(() => {
      calls.push('write');
      return Promise.resolve({ count: 1 });
    }),
  };
  const tx = {
    $queryRaw: jest.fn().mockImplementation((sql: string[]) => {
      const lock = sql.join('?').includes('FOR UPDATE');
      calls.push(lock ? 'lock' : 'links');
      return Promise.resolve(lock ? [] : orders);
    }),
    branchLabTest,
    branchLabPanelTest: { ...none, updateMany: jest.fn() },
    labAdapterTest: none,
    patientCategoryLabTest: none,
    patientCategoryLabPanel: none,
  };
  const prisma = {
    withTenant: jest.fn((_t: string, fn: (t: unknown) => unknown) => fn(tx)),
  };
  const svc = new BranchLabTestService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, tx, calls };
}

const linked = (id: string) => ({ id, status: 'ORDER', orders: 3 });

describe('BranchLabTestService bulk delete', () => {
  it('check: splits the selection and changes nothing', async () => {
    const { svc, tx } = build([row('a'), row('b')], [linked('b')]);
    await expect(
      svc.checkBulkRemove('t', 'br', ['a', 'b', 'gone']),
    ).resolves.toEqual({
      deletable: [{ id: 'a', name: 'Name a', code: 'C-a' }],
      blocked: [
        { id: 'b', name: 'Name b', code: 'C-b', reasons: ['Used in 3 orders'] },
      ],
      missing: ['gone'],
    });
    expect(tx.branchLabTest.updateMany).not.toHaveBeenCalled();
  });

  it('delete: locks, re-reads the links, then deletes only the free rows', async () => {
    const { svc, tx, calls } = build([row('a'), row('b')], [linked('b')]);
    const result = await svc.bulkRemove('t', 'br', 'me', ['a', 'b', 'gone']);
    expect(result.deleted).toEqual(['a']);
    expect(result.blocked.map((b) => b.id)).toEqual(['b']);
    expect(result.missing).toEqual(['gone']);
    expect(calls).toEqual(['lock', 'links', 'write']);
    expect(tx.branchLabTest.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['a'] },
        tenantId: 't',
        branchId: 'br',
        deletedAt: null,
      },
      data: { deletedAt: expect.any(Date) as Date, updatedBy: 'me' },
    });
  });

  it("reads only rows of the caller's tenant and branch", async () => {
    const { svc, tx } = build([row('a')]);
    await svc.checkBulkRemove('t', 'br', ['a']);
    expect(tx.branchLabTest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ['a'] },
          tenantId: 't',
          branchId: 'br',
          deletedAt: null,
        },
      }),
    );
  });

  it('delete: refuses, without writing, when every row is linked', async () => {
    const { svc, tx } = build([row('a')], [linked('a')]);
    await expect(svc.bulkRemove('t', 'br', 'me', ['a'])).rejects.toThrow(
      BranchLabTestsNotDeletableException,
    );
    expect(tx.branchLabTest.updateMany).not.toHaveBeenCalled();
  });

  it('delete: promotes the next variant in the same list when a default goes', async () => {
    const { svc, tx } = build(
      [row('a', { sourceLabTestId: 's' })],
      [],
      [row('copy', { sourceLabTestId: 's', isDefault: false })],
    );
    await svc.bulkRemove('t', 'br', 'me', ['a']);
    expect(tx.branchLabTest.updateMany).toHaveBeenLastCalledWith({
      where: { id: { in: ['copy'] }, tenantId: 't' },
      data: { isDefault: true },
    });
  });
});
