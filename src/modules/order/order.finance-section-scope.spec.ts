import { OrderKind, OrderSection, OrderStatus, Prisma } from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';

/**
 * Finance reports (Billing / Collection / Outstanding / Refund / Cancel) on a
 * COMBINED branch must scope to ONE service section at the SUB-ORDER level, not
 * the whole combined family. A combined order is a PARENT aggregate (no
 * items/payments) plus one DIAGNOSTICS and one RADIOLOGY CHILD sub-order, each
 * holding its own items + payment ledger.
 *
 * This guards the mechanism behind that guarantee in `buildOrderWhere` (the one
 * `where` every report shares via `loadBillingOrders`):
 *   • the PARENT aggregate is ALWAYS excluded (`orderKind: { not: PARENT }`), so
 *     its figures are never double-counted;
 *   • `section=RADIOLOGY` matches only the radiology CHILD (or a radiology-item
 *     order), `section=DIAGNOSTICS` only the diagnostic CHILD (or a lab-item
 *     order).
 * Together these make the radiology rows + the diagnostic rows the exact two
 * halves of the "All" set — so Radiology + Diagnostics reconciles to All.
 */
describe('OrderService — finance reports scope combined orders at the sub-order level', () => {
  const findMany = jest.fn<
    Promise<unknown[]>,
    [{ where: Prisma.OrderWhereInput }]
  >();
  const deps = Array(13).fill(undefined) as unknown[];
  deps[0] = { order: { findMany } };
  const service = new OrderService(
    ...(deps as ConstructorParameters<typeof OrderService>),
  );

  const build = async (query: ListOrdersDto) => {
    const { where } = await (
      service as unknown as {
        buildOrderWhere: (
          q: ListOrdersDto,
          tenantId: string,
          branchId: string | null,
        ) => Promise<{ where: Prisma.OrderWhereInput }>;
      }
    ).buildOrderWhere(query, 'tenant-1', 'branch-1');
    return where;
  };

  /** The billing-report status set (every real bill). */
  const STATUSES = [
    OrderStatus.ORDER,
    OrderStatus.APPOINTMENT,
    OrderStatus.CANCELLED,
  ];

  // A CHILD is matched by its `section` field ALONE (mutually exclusive across a
  // combined order's two children → Radiology + Diagnostics reconcile to All). The
  // item-based arm applies only to non-CHILD (STANDALONE) orders.
  const RADIOLOGY_SCOPE = {
    OR: [
      { orderKind: OrderKind.CHILD, section: OrderSection.RADIOLOGY },
      {
        orderKind: { not: OrderKind.CHILD },
        items: {
          some: {
            deletedAt: null,
            OR: [
              { branchRadiologyTestId: { not: null } },
              { branchRadiologyPanelId: { not: null } },
            ],
          },
        },
      },
    ],
  };

  const DIAGNOSTICS_SCOPE = {
    OR: [
      { orderKind: OrderKind.CHILD, section: OrderSection.DIAGNOSTICS },
      {
        orderKind: { not: OrderKind.CHILD },
        items: {
          some: {
            deletedAt: null,
            OR: [
              { branchLabTestId: { not: null } },
              { branchLabPanelId: { not: null } },
              { direct: { not: null } },
            ],
          },
        },
      },
    ],
  };

  beforeEach(() => {
    findMany.mockReset().mockResolvedValue([]);
  });

  it('always excludes the combined PARENT aggregate (never grouped in reports)', async () => {
    // Reports never pass `groupCombinedParents`, so the list is CHILD + STANDALONE
    // — the real ledger rows — whatever the section.
    for (const section of ['RADIOLOGY', 'DIAGNOSTICS', undefined] as const) {
      const where = await build({ statuses: STATUSES, section });
      expect(where.orderKind).toEqual({ not: OrderKind.PARENT });
    }
  });

  it('scopes to the radiology sub-order for section=RADIOLOGY', async () => {
    const where = await build({ statuses: STATUSES, section: 'RADIOLOGY' });
    expect(where.AND).toContainEqual(RADIOLOGY_SCOPE);
    // ...and not the diagnostics half.
    expect(where.AND).not.toContainEqual(DIAGNOSTICS_SCOPE);
  });

  it('scopes to the diagnostic sub-order for section=DIAGNOSTICS', async () => {
    const where = await build({ statuses: STATUSES, section: 'DIAGNOSTICS' });
    expect(where.AND).toContainEqual(DIAGNOSTICS_SCOPE);
    expect(where.AND).not.toContainEqual(RADIOLOGY_SCOPE);
  });

  it('adds no section clause for the "All" view (default report path)', async () => {
    const where = await build({ statuses: STATUSES });
    const and = (where.AND as Prisma.OrderWhereInput[] | undefined) ?? [];
    expect(and).not.toContainEqual(RADIOLOGY_SCOPE);
    expect(and).not.toContainEqual(DIAGNOSTICS_SCOPE);
    // Still the real-ledger view (parent excluded), so All = Radiology + Diagnostics.
    expect(where.orderKind).toEqual({ not: OrderKind.PARENT });
  });

  it('keeps the section scope inside the tenant + branch scope', async () => {
    const where = await build({ statuses: STATUSES, section: 'RADIOLOGY' });
    expect(where).toMatchObject({ tenantId: 'tenant-1', branchId: 'branch-1' });
  });
});
