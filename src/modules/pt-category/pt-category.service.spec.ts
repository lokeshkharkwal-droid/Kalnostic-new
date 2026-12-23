import { PrismaService } from '../../prisma/prisma.service';
import {
  GENERAL_PT_CATEGORY_NAME,
  PtCategoryService,
} from './pt-category.service';
import { GeneralPtCategoryIsDefaultException } from './exceptions/pt-category.exceptions';

interface Row {
  id: string;
  tenantId: string;
  branchId: string;
  categoryName: string;
  branchLabTestListId: string | null;
  branchLabPanelListId: string | null;
  isDefault: boolean;
  isActive: boolean;
  deletedAt: Date | null;
}
type Where = Record<string, unknown>;

/**
 * "A branch always has one active default PT category", against a small in-memory
 * table that also enforces the one-default-per-branch unique index.
 */
describe('PtCategoryService — one active default per branch', () => {
  let rows: Row[];
  let service: PtCategoryService;

  const matches = (row: Row, where: Where) =>
    Object.entries(where).every(([key, value]) => {
      const actual = row[key as keyof Row];
      return value !== null && typeof value === 'object' && 'not' in value
        ? actual !== value.not
        : actual === value;
    });
  const apply = (row: Row, data: Partial<Row>) => {
    Object.assign(row, data);
    const defaults = rows.filter(
      (r) => r.branchId === row.branchId && r.isDefault,
    );
    if (defaults.length > 1) throw new Error('unique index: two defaults');
  };
  const row = (id: string, name: string, over: Partial<Row> = {}): Row => ({
    id,
    tenantId: 't1',
    branchId: 'b1',
    categoryName: name,
    branchLabTestListId: 'list',
    branchLabPanelListId: null,
    isDefault: false,
    isActive: true,
    deletedAt: null,
    ...over,
  });
  /** `name` of every default, with whether it is active. */
  const defaults = (branchId = 'b1') =>
    rows
      .filter((r) => r.branchId === branchId && r.isDefault)
      .map((r) => [r.categoryName, r.isActive]);

  const ptCategory = {
    findFirst: jest.fn(({ where }: { where: Where }) =>
      Promise.resolve(rows.find((r) => matches(r, where)) ?? null),
    ),
    create: jest.fn(({ data }: { data: Partial<Row> }) => {
      const created = row(`c${rows.length}`, data.categoryName ?? '');
      rows.push(created);
      apply(created, data);
      return Promise.resolve(created);
    }),
    update: jest.fn(
      ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const found = rows.find((r) => r.id === where.id);
        if (!found) throw new Error('not found');
        apply(found, data);
        return Promise.resolve(found);
      },
    ),
    updateMany: jest.fn(
      ({ where, data }: { where: Where; data: Partial<Row> }) => {
        rows.filter((r) => matches(r, where)).forEach((r) => apply(r, data));
        return Promise.resolve({ count: 0 });
      },
    ),
  };
  const prisma = {
    ptCategory,
    branchLabTestList: { findFirst: () => Promise.resolve({ id: 'list' }) },
    withTenant: (_tenantId: string, work: (tx: object) => Promise<unknown>) =>
      work({ ptCategory }),
  };

  beforeEach(() => {
    rows = [
      row('g', GENERAL_PT_CATEGORY_NAME, { branchLabTestListId: null }),
      row('c', 'Corporate', { isDefault: true }),
      row('other', 'Other branch', { branchId: 'b2', isDefault: true }),
    ];
    service = new PtCategoryService(prisma as unknown as PrismaService);
  });

  it('switching the default off makes General the default', async () => {
    await service.setActive('c', 't1', 'b1', false);
    expect(defaults()).toEqual([['General', true]]);
    expect(defaults('b2')).toEqual([['Other branch', true]]);
  });

  it('un-setting the default makes General the default', async () => {
    await service.update('c', 't1', 'b1', null, { isDefault: false });
    expect(defaults()).toEqual([['General', true]]);
  });

  it('General is switched on again when it has to take over', async () => {
    await service.setActive('g', 't1', 'b1', false);
    expect(defaults()).toEqual([['Corporate', true]]);
    await service.setActive('c', 't1', 'b1', false);
    expect(defaults()).toEqual([['General', true]]);
  });

  it('a new category that is default but switched off does not become the default', async () => {
    await service.create('t1', 'b1', null, {
      categoryName: 'Off',
      branchLabTestListId: 'list',
      isDefault: true,
      isActive: false,
    });
    expect(defaults()).toEqual([['General', true]]);
  });

  it('a branch already left without a default recovers on the next change', async () => {
    rows = rows.map((r) => ({ ...r, isDefault: r.branchId === 'b2' }));
    await service.update('c', 't1', 'b1', null, { categoryName: 'Corporates' });
    expect(defaults()).toEqual([['General', true]]);
  });

  it('refuses to switch General off while it is the default', async () => {
    await service.setActive('c', 't1', 'b1', false);
    await expect(service.setActive('g', 't1', 'b1', false)).rejects.toThrow(
      GeneralPtCategoryIsDefaultException,
    );
    expect(defaults()).toEqual([['General', true]]);
  });

  it('leaves an active default alone', async () => {
    await service.setActive('c', 't1', 'b1', true);
    expect(defaults()).toEqual([['Corporate', true]]);
  });
});
