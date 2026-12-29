import { OrderStatus, Prisma } from '@prisma/client';

/**
 * Row id → why it can't be deleted, one readable sentence per kind of linked
 * record. A row with no entry is free to delete.
 */
export type LinkReasons = Map<string, string[]>;

/** How many distinct orders of one status use a row. */
interface OrderUse {
  id: string;
  status: OrderStatus;
  orders: number;
}

/** How each blocking order status is worded, in the order it is listed. */
const ORDER_WORDS: ReadonlyArray<
  readonly [status: OrderStatus, one: string, many: string]
> = [
  [OrderStatus.ORDER, 'order', 'orders'],
  [OrderStatus.APPOINTMENT, 'appointment', 'appointments'],
  [OrderStatus.QUOTE, 'quotation', 'quotations'],
  [OrderStatus.DRAFT, 'draft order', 'draft orders'],
];

/** Most names spelled out in one sentence before "and N more". */
const MAX_NAMES = 3;

/**
 * What still depends on these branch lab tests. Deleting one is a soft delete, but
 * orders re-check their tests on every save, panels skip a deleted member when
 * creating samples and reports, and a machine drops results of a deleted test. So a
 * test is linked when it is:
 * - on an order that isn't cancelled (finished orders, quotations, appointments and
 *   drafts included), directly or through a report of that order: a panel member's, or
 *   one another branch works with this entry. A line removed from its order doesn't count;
 * - a member of a live lab panel;
 * - mapped to a live lab machine;
 * - selected in a live patient category.
 *
 * Must run inside `PrismaService.withTenant`: the counts use raw SQL, which sees no
 * rows under row-level security without the transaction's tenant setting.
 * @param tx the tenant transaction
 * @param tenantId tenant scope
 * @param testIds `BranchLabTest` ids
 */
export async function findLabTestLinks(
  tx: Prisma.TransactionClient,
  tenantId: string,
  testIds: string[],
): Promise<LinkReasons> {
  const links: LinkReasons = new Map();
  if (testIds.length === 0) return links;

  const ids = Prisma.join(testIds);
  const orderUses = await tx.$queryRaw<OrderUse[]>`
    SELECT used.id, o.status::text AS status, count(DISTINCT o.id)::int AS orders
    FROM (
      SELECT oi.branch_lab_test_id AS id, oi.order_id
      FROM order_items oi
      WHERE oi.tenant_id = ${tenantId} AND oi.deleted_at IS NULL
        AND oi.branch_lab_test_id IN (${ids})
      UNION ALL
      SELECT r.member_branch_lab_test_id, oi.order_id
      FROM lab_reports r
      JOIN order_items oi ON oi.id = r.order_item_id AND oi.deleted_at IS NULL
      WHERE r.tenant_id = ${tenantId} AND r.deleted_at IS NULL
        AND r.member_branch_lab_test_id IN (${ids})
      UNION ALL
      SELECT r.performing_branch_lab_test_id, oi.order_id
      FROM lab_reports r
      JOIN order_items oi ON oi.id = r.order_item_id AND oi.deleted_at IS NULL
      WHERE r.tenant_id = ${tenantId} AND r.deleted_at IS NULL
        AND r.performing_branch_lab_test_id IN (${ids})
    ) used
    JOIN orders o ON o.id = used.order_id
    WHERE o.deleted_at IS NULL AND o.status <> 'CANCELLED'
    GROUP BY used.id, o.status`;
  addOrderReasons(links, orderUses);

  // `BranchLabPanelTest` has no Prisma relations, so the panels are a second lookup.
  const memberships = await tx.branchLabPanelTest.findMany({
    where: { tenantId, branchLabTestId: { in: testIds }, deletedAt: null },
    select: { branchLabTestId: true, branchLabPanelId: true },
  });
  if (memberships.length > 0) {
    const panels = await tx.branchLabPanel.findMany({
      where: {
        tenantId,
        id: { in: [...new Set(memberships.map((m) => m.branchLabPanelId))] },
        deletedAt: null,
      },
      select: { id: true, panelName: true },
    });
    const panelNames = new Map(panels.map((p) => [p.id, p.panelName]));
    addNameReasons(
      links,
      'Part of lab panel',
      'Part of lab panels',
      memberships.map((m) => [
        m.branchLabTestId,
        panelNames.get(m.branchLabPanelId),
      ]),
    );
  }

  const machines = await tx.labAdapterTest.findMany({
    where: {
      tenantId,
      branchLabTestId: { in: testIds },
      deletedAt: null,
      labAdapter: { deletedAt: null },
    },
    select: { branchLabTestId: true, labAdapter: { select: { name: true } } },
  });
  addNameReasons(
    links,
    'Mapped to machine',
    'Mapped to machines',
    machines.map((m) => [m.branchLabTestId, m.labAdapter.name]),
  );

  const categories = await tx.patientCategoryLabTest.findMany({
    where: {
      tenantId,
      branchLabTestId: { in: testIds },
      patientCategory: { deletedAt: null },
    },
    select: {
      branchLabTestId: true,
      patientCategory: { select: { name: true } },
    },
  });
  addNameReasons(
    links,
    'Selected in patient category',
    'Selected in patient categories',
    categories.map((c) => [c.branchLabTestId, c.patientCategory.name]),
  );
  return links;
}

/**
 * What still depends on these branch lab panels: an order that isn't cancelled (same
 * rule as {@link findLabTestLinks}; its orders also read the panel's member tests live,
 * so even a finished one would lose them) or a live patient category.
 * Must run inside `PrismaService.withTenant`.
 * @param tx the tenant transaction
 * @param tenantId tenant scope
 * @param panelIds `BranchLabPanel` ids
 */
export async function findLabPanelLinks(
  tx: Prisma.TransactionClient,
  tenantId: string,
  panelIds: string[],
): Promise<LinkReasons> {
  const links: LinkReasons = new Map();
  if (panelIds.length === 0) return links;

  const orderUses = await tx.$queryRaw<OrderUse[]>`
    SELECT oi.branch_lab_panel_id AS id, o.status::text AS status,
      count(DISTINCT o.id)::int AS orders
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE oi.tenant_id = ${tenantId} AND oi.deleted_at IS NULL
      AND oi.branch_lab_panel_id IN (${Prisma.join(panelIds)})
      AND o.deleted_at IS NULL AND o.status <> 'CANCELLED'
    GROUP BY oi.branch_lab_panel_id, o.status`;
  addOrderReasons(links, orderUses);

  const categories = await tx.patientCategoryLabPanel.findMany({
    where: {
      tenantId,
      branchLabPanelId: { in: panelIds },
      patientCategory: { deletedAt: null },
    },
    select: {
      branchLabPanelId: true,
      patientCategory: { select: { name: true } },
    },
  });
  addNameReasons(
    links,
    'Selected in patient category',
    'Selected in patient categories',
    categories.map((c) => [c.branchLabPanelId, c.patientCategory.name]),
  );
  return links;
}

function addReason(links: LinkReasons, id: string, reason: string): void {
  links.set(id, [...(links.get(id) ?? []), reason]);
}

/** "Used in 55 orders, 1 quotation" — one sentence per row. */
function addOrderReasons(links: LinkReasons, uses: OrderUse[]): void {
  const countsById = new Map<string, Map<OrderStatus, number>>();
  for (const use of uses) {
    const counts = countsById.get(use.id) ?? new Map<OrderStatus, number>();
    counts.set(use.status, use.orders);
    countsById.set(use.id, counts);
  }
  for (const [id, counts] of countsById) {
    const parts = ORDER_WORDS.filter(([status]) => counts.get(status)).map(
      ([status, one, many]) => {
        const n = counts.get(status)!;
        return `${n} ${n === 1 ? one : many}`;
      },
    );
    addReason(links, id, `Used in ${parts.join(', ')}`);
  }
}

/** `Part of lab panels "A", "B", "C" and 2 more` — one sentence per row, names once each. */
function addNameReasons(
  links: LinkReasons,
  one: string,
  many: string,
  pairs: Array<readonly [id: string, name: string | undefined]>,
): void {
  const namesById = new Map<string, Set<string>>();
  for (const [id, name] of pairs) {
    if (name === undefined) continue;
    namesById.set(id, (namesById.get(id) ?? new Set<string>()).add(name));
  }
  for (const [id, set] of namesById) {
    const names = [...set].sort((a, b) => a.localeCompare(b));
    const shown = names
      .slice(0, MAX_NAMES)
      .map((n) => `"${n}"`)
      .join(', ');
    const more = names.length - MAX_NAMES;
    addReason(
      links,
      id,
      `${names.length === 1 ? one : many} ${shown}${more > 0 ? ` and ${more} more` : ''}`,
    );
  }
}
