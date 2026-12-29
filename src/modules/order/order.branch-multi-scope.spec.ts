import { Prisma } from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';

/**
 * The Finance reports' branch multi-select sends `branchIds` (comma-separated).
 * `buildOrderWhere` must scope to exactly those branches (`branchId IN (...)`),
 * take precedence over the single `branchId` and the active-branch default, and
 * fall back to the active branch when nothing is selected — always ANDed with the
 * tenant (so a client-supplied id can only ever narrow within the caller's tenant).
 */
describe('OrderService — buildOrderWhere multi-branch scope', () => {
  const deps = Array(13).fill(undefined) as unknown[];
  deps[0] = { order: { findMany: jest.fn() } };
  const service = new OrderService(
    ...(deps as ConstructorParameters<typeof OrderService>),
  );

  const build = async (query: ListOrdersDto, activeBranch: string | null) => {
    const { where } = await (
      service as unknown as {
        buildOrderWhere: (
          q: ListOrdersDto,
          tenantId: string,
          branchId: string | null,
        ) => Promise<{ where: Prisma.OrderWhereInput }>;
      }
    ).buildOrderWhere(query, 'tenant-1', activeBranch);
    return where;
  };

  const A = '11111111-1111-1111-1111-111111111111';
  const B = '22222222-2222-2222-2222-222222222222';
  const ACTIVE = '99999999-9999-9999-9999-999999999999';

  it('scopes to the selected branches (branchId IN) when branchIds is present', async () => {
    const where = await build({ branchIds: [A, B] }, ACTIVE);
    expect(where.branchId).toEqual({ in: [A, B] });
    expect(where.tenantId).toBe('tenant-1');
  });

  it('branchIds takes precedence over a single branchId and the active branch', async () => {
    const where = await build({ branchIds: [A], branchId: B }, ACTIVE);
    expect(where.branchId).toEqual({ in: [A] });
  });

  it('falls back to the active branch when no branch is selected', async () => {
    const where = await build({}, ACTIVE);
    expect(where.branchId).toBe(ACTIVE);
  });

  it('honours an explicit single branchId when no multi-selection is sent', async () => {
    const where = await build({ branchId: B }, ACTIVE);
    expect(where.branchId).toBe(B);
  });

  it('an empty branchIds array is ignored (active-branch default)', async () => {
    const where = await build({ branchIds: [] }, ACTIVE);
    expect(where.branchId).toBe(ACTIVE);
  });
});
