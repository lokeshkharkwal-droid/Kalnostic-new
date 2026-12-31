import {
  findLabPanelLinks,
  findLabTestLinks,
} from './branch-catalogue-links.util';

/** A fake transaction: each table returns fixed rows (the SQL itself is covered end-to-end). */
function fakeTx(rows: {
  orders?: unknown[];
  memberships?: unknown[];
  panels?: unknown[];
  machines?: unknown[];
  testCategories?: unknown[];
  panelCategories?: unknown[];
}) {
  const many = (r: unknown[] = []) => ({
    findMany: jest.fn().mockResolvedValue(r),
  });
  return {
    $queryRaw: jest.fn().mockResolvedValue(rows.orders ?? []),
    branchLabPanelTest: many(rows.memberships),
    branchLabPanel: many(rows.panels),
    labAdapterTest: many(rows.machines),
    patientCategoryLabTest: many(rows.testCategories),
    patientCategoryLabPanel: many(rows.panelCategories),
  };
}

const sqlOf = (tx: ReturnType<typeof fakeTx>): string => {
  const [call] = tx.$queryRaw.mock.calls as string[][][];
  return (call?.[0] ?? []).join('?');
};

describe('findLabTestLinks', () => {
  it('returns nothing for a test nothing links to', async () => {
    const tx = fakeTx({});
    expect((await findLabTestLinks(tx as never, 't', ['a'])).size).toBe(0);
  });

  it('runs no query for an empty selection', async () => {
    const tx = fakeTx({});
    await findLabTestLinks(tx as never, 't', []);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('words the orders of each status in one sentence', async () => {
    const tx = fakeTx({
      orders: [
        { id: 'a', status: 'DRAFT', orders: 1 },
        { id: 'a', status: 'QUOTE', orders: 2 },
        { id: 'a', status: 'ORDER', orders: 55 },
        { id: 'a', status: 'APPOINTMENT', orders: 1 },
        { id: 'b', status: 'ORDER', orders: 1 },
      ],
    });
    const links = await findLabTestLinks(tx as never, 't', ['a', 'b']);
    expect(links.get('a')).toEqual([
      'Used in 55 orders, 1 appointment, 2 quotations, 1 draft order',
    ]);
    expect(links.get('b')).toEqual(['Used in 1 order']);
  });

  it('skips cancelled orders, deleted orders and removed lines', async () => {
    const tx = fakeTx({});
    await findLabTestLinks(tx as never, 't', ['a']);
    const sql = sqlOf(tx);
    expect(sql).toContain("o.status <> 'CANCELLED'");
    expect(sql).toContain('o.deleted_at IS NULL');
    expect(sql.match(/oi\.deleted_at IS NULL/g)).toHaveLength(3);
  });

  it('names the live panels a test is in, once each', async () => {
    const tx = fakeTx({
      memberships: ['p1', 'p2', 'p3', 'p4', 'p5', 'gone'].map((p) => ({
        branchLabTestId: 'a',
        branchLabPanelId: p,
      })),
      panels: [
        { id: 'p1', panelName: 'Delta' },
        { id: 'p2', panelName: 'Alpha' },
        { id: 'p3', panelName: 'Charlie' },
        { id: 'p4', panelName: 'Bravo' },
        // The same panel copied into a second list.
        { id: 'p5', panelName: 'Alpha' },
      ],
    });
    const links = await findLabTestLinks(tx as never, 't', ['a']);
    expect(links.get('a')).toEqual([
      'Part of lab panels "Alpha", "Bravo", "Charlie" and 1 more',
    ]);
  });

  it('does not link a test whose only panel is deleted', async () => {
    const tx = fakeTx({
      memberships: [{ branchLabTestId: 'a', branchLabPanelId: 'gone' }],
    });
    expect((await findLabTestLinks(tx as never, 't', ['a'])).size).toBe(0);
  });

  it('lists every kind of link', async () => {
    const tx = fakeTx({
      orders: [{ id: 'a', status: 'ORDER', orders: 2 }],
      memberships: [{ branchLabTestId: 'a', branchLabPanelId: 'p1' }],
      panels: [{ id: 'p1', panelName: 'Lipid' }],
      machines: [{ branchLabTestId: 'a', labAdapter: { name: 'XN-1000' } }],
      testCategories: [
        { branchLabTestId: 'a', patientCategory: { name: 'Staff' } },
      ],
    });
    const links = await findLabTestLinks(tx as never, 't', ['a']);
    expect(links.get('a')).toEqual([
      'Used in 2 orders',
      'Part of lab panel "Lipid"',
      'Mapped to machine "XN-1000"',
      'Selected in patient category "Staff"',
    ]);
  });
});

describe('findLabPanelLinks', () => {
  it('reports orders and patient categories, and nothing for a free panel', async () => {
    const tx = fakeTx({
      orders: [{ id: 'p', status: 'ORDER', orders: 1 }],
      panelCategories: [
        { branchLabPanelId: 'p', patientCategory: { name: 'VIP' } },
        { branchLabPanelId: 'p', patientCategory: { name: 'Staff' } },
      ],
    });
    const links = await findLabPanelLinks(tx as never, 't', ['p', 'free']);
    expect(links.get('p')).toEqual([
      'Used in 1 order',
      'Selected in patient categories "Staff", "VIP"',
    ]);
    expect(links.has('free')).toBe(false);
  });
});
