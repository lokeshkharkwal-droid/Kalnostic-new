import { DataSource, LabPanel, Prisma, TatUnit } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';
import { LabTestService } from '../lab-test/lab-test.service';
import { LabPanelService } from './lab-panel.service';
import {
  MASTER_DATA_SYNC_FULL,
  MasterDataSyncOptions,
} from '../lab-test/master-data-sync-progress';

/**
 * Unit coverage for the Tenant→Branch Master Data sync's panel add/update/
 * delete reconciliation (`syncPanelsIntoBranch`, private — exercised directly
 * since it holds 100% of the panel-side sync logic and the controller/
 * `syncTenantToBranch` orchestration around it is a thin passthrough): a new
 * tenant panel is cloned, a matched one is overwritten + membership rebuilt,
 * and a branch panel whose tenant source has been soft-deleted is itself
 * soft-deleted (cascading its membership) — UNLESS it was never sync-derived
 * (`sourceMasterLabPanelId` null), which must always be left untouched.
 */
describe('LabPanelService.syncPanelsIntoBranch', () => {
  const panel = (overrides: Partial<LabPanel>) =>
    ({
      id: 'id',
      tenantId: 'tenant-1',
      panelCode: 'CODE',
      panelName: 'Panel',
      source: DataSource.TENANT,
      sourceMasterLabPanelId: null,
      ...overrides,
    }) as unknown as LabPanel;

  const baseParams = {
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    tenantMasterDataId: 'tenant-md',
    branchMasterDataId: 'branch-md',
  };

  let prismaMock: {
    labPanel: { findMany: jest.Mock; create: jest.Mock; update: jest.Mock };
    labPanelTest: {
      findMany: jest.Mock;
      createMany: jest.Mock;
      deleteMany: jest.Mock;
      updateMany: jest.Mock;
    };
    branchLabPanelList: { findFirst: jest.Mock };
    branchLabPanel: {
      findMany: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      findFirst: jest.Mock;
    };
    branchLabPanelTest: { updateMany: jest.Mock };
  };
  let masterDataMock: Record<string, jest.Mock>;
  let labTestServiceMock: Record<string, jest.Mock>;
  let service: LabPanelService;
  /** `syncPanelsIntoBranch` is private — call it via this narrowly-typed accessor. */
  let syncPanelsIntoBranch: (
    tx: Prisma.TransactionClient,
    params: typeof baseParams,
    testIdMap: Map<string, string>,
    options: MasterDataSyncOptions,
  ) => Promise<{ created: number; updated: number; deleted: number }>;

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock = {
      labPanel: {
        findMany: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 'new-branch-panel' }),
        update: jest.fn().mockResolvedValue({}),
      },
      labPanelTest: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn(),
        deleteMany: jest.fn(),
        updateMany: jest.fn(),
      },
      // Branch Lab Panel List cascade: no default (Walk-in) panel list by
      // default, so `cascadeDeleteBranchLabPanelCopies` no-ops unless a test
      // opts in.
      branchLabPanelList: { findFirst: jest.fn().mockResolvedValue(null) },
      branchLabPanel: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      branchLabPanelTest: { updateMany: jest.fn() },
    };
    masterDataMock = {};
    labTestServiceMock = {};
    service = new LabPanelService(
      prismaMock as unknown as PrismaService,
      masterDataMock as unknown as MasterDataService,
      labTestServiceMock as unknown as LabTestService,
    );
    syncPanelsIntoBranch = (
      service as unknown as {
        syncPanelsIntoBranch: typeof syncPanelsIntoBranch;
      }
    ).syncPanelsIntoBranch.bind(service);
  });

  it('clones an unmatched tenant panel into the branch (add)', async () => {
    const src = panel({ id: 'src-1', panelCode: 'P1' });
    prismaMock.labPanel.findMany
      .mockResolvedValueOnce([src]) // sourcePanels
      .mockResolvedValueOnce([]); // branchPanels

    const result = await syncPanelsIntoBranch(
      prismaMock as unknown as Prisma.TransactionClient,
      baseParams,
      new Map(),
      MASTER_DATA_SYNC_FULL,
    );

    expect(result).toMatchObject({ created: 1, updated: 0, deleted: 0 });
    expect(prismaMock.labPanel.create).toHaveBeenCalledTimes(1);
  });

  it('overwrites a matched branch panel and rebuilds its membership (update)', async () => {
    const src = panel({ id: 'src-1', panelCode: 'P1' });
    const branch = panel({
      id: 'branch-1',
      panelCode: 'P1',
      sourceMasterLabPanelId: 'src-1',
    });
    prismaMock.labPanel.findMany
      .mockResolvedValueOnce([src])
      .mockResolvedValueOnce([branch]);

    const result = await syncPanelsIntoBranch(
      prismaMock as unknown as Prisma.TransactionClient,
      baseParams,
      new Map(),
      MASTER_DATA_SYNC_FULL,
    );

    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 0 });
    expect(prismaMock.labPanel.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'branch-1' } }),
    );
  });

  it("propagates a matched panel's TAT to its Lab Panel List copies in every list, keeping branch-customised TAT", async () => {
    const hours = (min: number | null, max: number | null) => ({
      tatMinValue: min,
      tatMinUnit: TatUnit.HOURS,
      tatMaxValue: max,
      tatMaxUnit: TatUnit.HOURS,
    });
    const src = panel({ id: 'src-1', panelCode: 'P1', ...hours(4, 8) });
    const branch = panel({
      id: 'branch-1',
      panelCode: 'P1',
      sourceMasterLabPanelId: 'src-1',
      ...hours(2, 6),
    });
    prismaMock.labPanel.findMany
      .mockResolvedValueOnce([src])
      .mockResolvedValueOnce([branch]);
    prismaMock.branchLabPanel.findMany.mockResolvedValueOnce([
      {
        id: 'walk-in-empty',
        sourceLabPanelId: 'branch-1',
        ...hours(null, null),
      },
      { id: 'pt-list-old', sourceLabPanelId: 'branch-1', ...hours(2, 6) },
      { id: 'referral-custom', sourceLabPanelId: 'branch-1', ...hours(1, 3) },
    ]);

    await syncPanelsIntoBranch(
      prismaMock as unknown as Prisma.TransactionClient,
      baseParams,
      new Map(),
      MASTER_DATA_SYNC_FULL,
    );

    const [[findArgs]] = prismaMock.branchLabPanel.findMany.mock.calls as [
      [{ where: unknown }],
    ];
    expect(findArgs.where).toEqual({
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deletedAt: null,
      isDuplicate: false,
      sourceLabPanelId: { in: ['branch-1'] },
    });
    expect(prismaMock.branchLabPanel.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.branchLabPanel.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['walk-in-empty', 'pt-list-old'] } },
      data: hours(4, 8),
    });
  });

  it('soft-deletes (cascading membership) a previously-synced branch panel whose tenant source no longer exists', async () => {
    const orphan = panel({
      id: 'orphan-1',
      panelCode: 'GONE',
      sourceMasterLabPanelId: 'deleted-tenant-panel',
    });
    prismaMock.labPanel.findMany
      .mockResolvedValueOnce([]) // sourcePanels: nothing active tenant-side
      .mockResolvedValueOnce([orphan]); // branchPanels

    const result = await syncPanelsIntoBranch(
      prismaMock as unknown as Prisma.TransactionClient,
      baseParams,
      new Map(),
      MASTER_DATA_SYNC_FULL,
    );

    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 1 });
    expect(prismaMock.labPanelTest.updateMany).toHaveBeenCalledWith({
      where: { labPanelId: 'orphan-1', tenantId: 'tenant-1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(prismaMock.labPanel.update).toHaveBeenCalledWith({
      where: { id: 'orphan-1' },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it('also soft-deletes (cascading joins) the branch Lab Panel List copy of an orphaned branch panel, promoting a duplicate sibling to default', async () => {
    const orphan = panel({
      id: 'orphan-1',
      panelCode: 'GONE',
      sourceMasterLabPanelId: 'deleted-tenant-panel',
    });
    prismaMock.labPanel.findMany
      .mockResolvedValueOnce([]) // sourcePanels: nothing active tenant-side
      .mockResolvedValueOnce([orphan]); // branchPanels
    prismaMock.branchLabPanelList.findFirst.mockResolvedValueOnce({
      id: 'walk-in-panel-list',
    });
    const copy = {
      id: 'branch-panel-copy-1',
      isDefault: true,
      sourceLabPanelId: 'orphan-1',
    };
    prismaMock.branchLabPanel.findMany.mockResolvedValueOnce([copy]);
    const sibling = { id: 'branch-panel-copy-dup', isDefault: false };
    prismaMock.branchLabPanel.findFirst.mockResolvedValueOnce(sibling);

    const result = await syncPanelsIntoBranch(
      prismaMock as unknown as Prisma.TransactionClient,
      baseParams,
      new Map(),
      MASTER_DATA_SYNC_FULL,
    );

    expect(result).toMatchObject({ created: 0, updated: 0, deleted: 1 });
    expect(prismaMock.branchLabPanel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          listId: 'walk-in-panel-list',
          isDuplicate: false,
          sourceLabPanelId: { in: ['orphan-1'] },
        }),
      }),
    );
    expect(prismaMock.branchLabPanelTest.updateMany).toHaveBeenCalledWith({
      where: {
        branchLabPanelId: 'branch-panel-copy-1',
        tenantId: 'tenant-1',
        deletedAt: null,
      },
      data: { deletedAt: expect.any(Date) },
    });
    expect(prismaMock.branchLabPanel.update).toHaveBeenCalledWith({
      where: { id: 'branch-panel-copy-1' },
      data: { deletedAt: expect.any(Date) },
    });
    expect(prismaMock.branchLabPanel.update).toHaveBeenCalledWith({
      where: { id: 'branch-panel-copy-dup' },
      data: { isDefault: true },
    });
  });

  it('never touches a branch panel that was never synced from the tenant (sourceMasterLabPanelId null)', async () => {
    const independent = panel({
      id: 'indep-1',
      panelCode: 'INDEPENDENT',
      sourceMasterLabPanelId: null,
    });
    prismaMock.labPanel.findMany
      .mockResolvedValueOnce([]) // sourcePanels: nothing tenant-side, even by code
      .mockResolvedValueOnce([independent]); // branchPanels

    const result = await syncPanelsIntoBranch(
      prismaMock as unknown as Prisma.TransactionClient,
      baseParams,
      new Map(),
      MASTER_DATA_SYNC_FULL,
    );

    expect(result.deleted).toBe(0);
    expect(prismaMock.labPanel.update).not.toHaveBeenCalled();
    expect(prismaMock.labPanelTest.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * `syncTenantToBranch` orchestration: the per-branch advisory lock is taken
 * first inside the transaction, and a unique violation that slips past the
 * test sync's pre-flight surfaces as a 409 instead of a generic 500.
 */
describe('LabPanelService.syncTenantToBranch', () => {
  let txMock: { $executeRaw: jest.Mock };
  let labTestServiceMock: {
    syncTestsIntoBranch: jest.Mock;
    refreshBranchListCopies: jest.Mock;
  };
  let service: LabPanelService;

  beforeEach(() => {
    txMock = { $executeRaw: jest.fn().mockResolvedValue(1) };
    const prismaMock = {
      withTenant: jest.fn(
        (_tenantId: string, work: (tx: unknown) => Promise<unknown>) =>
          work(txMock),
      ),
    };
    const masterDataMock = {
      getOrCreateTenantMasterData: jest.fn().mockResolvedValue({ id: 'tmd' }),
      getOrCreateBranchMasterData: jest.fn().mockResolvedValue({ id: 'bmd' }),
    };
    labTestServiceMock = {
      syncTestsIntoBranch: jest.fn().mockResolvedValue({
        testIdMap: new Map(),
        created: 0,
        updated: 0,
        deleted: 0,
        listRefreshes: [],
      }),
      refreshBranchListCopies: jest.fn().mockResolvedValue(0),
    };
    service = new LabPanelService(
      prismaMock as unknown as PrismaService,
      masterDataMock as unknown as MasterDataService,
      labTestServiceMock as unknown as LabTestService,
    );
    jest
      .spyOn(
        service as unknown as { syncPanelsIntoBranch: () => Promise<unknown> },
        'syncPanelsIntoBranch',
      )
      .mockResolvedValue({ created: 0, updated: 0, deleted: 0 });
  });

  it('takes the per-branch advisory lock before syncing tests', async () => {
    await service.syncTenantToBranch('tenant-1', 'branch-1', 'actor-1');

    expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, key] = txMock.$executeRaw.mock.calls[0] as [
      TemplateStringsArray,
      string,
    ];
    expect(strings.join('?')).toContain('pg_advisory_xact_lock');
    expect(key).toBe('master-data-import:branch-1');
    const [lockOrder] = txMock.$executeRaw.mock.invocationCallOrder;
    const [syncOrder] =
      labTestServiceMock.syncTestsIntoBranch.mock.invocationCallOrder;
    expect(lockOrder).toBeLessThan(syncOrder!);
  });

  it('passes the progress listener to the test sync, then reports PANELS and SAVING', async () => {
    const events: unknown[] = [];
    const listener = (e: unknown) => {
      events.push(e);
    };

    await service.syncTenantToBranch(
      'tenant-1',
      'branch-1',
      'actor-1',
      MASTER_DATA_SYNC_FULL,
      { onProgress: listener },
    );

    // onProgress is now the 4th arg of syncTestsIntoBranch (options is the 3rd).
    const [, , , passed] = labTestServiceMock.syncTestsIntoBranch.mock
      .calls[0] as unknown[];
    expect(passed).toBe(listener);
    expect(events).toEqual([
      { type: 'phase', phase: 'PANELS' },
      { type: 'phase', phase: 'SAVING' },
    ]);
  });

  it('runs beforeCommit inside the transaction, after SAVING, with the result', async () => {
    const order: string[] = [];
    const beforeCommit = jest.fn((tx: unknown, result: unknown) => {
      order.push('beforeCommit');
      expect(tx).toBe(txMock);
      expect(result).toEqual({
        tests: { created: 0, updated: 0, deleted: 0 },
        panels: { created: 0, updated: 0, deleted: 0 },
      });
      return Promise.resolve();
    });

    await service.syncTenantToBranch(
      'tenant-1',
      'branch-1',
      'actor-1',
      MASTER_DATA_SYNC_FULL,
      {
        onProgress: (e) => {
          if (e.type === 'phase') order.push(e.phase);
        },
        beforeCommit,
      },
    );

    expect(order).toEqual(['PANELS', 'SAVING', 'beforeCommit']);
  });

  it('a throwing beforeCommit fails (rolls back) the import', async () => {
    const boom = new Error('job row write failed');
    await expect(
      service.syncTenantToBranch(
        'tenant-1',
        'branch-1',
        'actor-1',
        MASTER_DATA_SYNC_FULL,
        {
          beforeCommit: () => Promise.reject(boom),
        },
      ),
    ).rejects.toBe(boom);
  });

  it('maps a unique violation (P2002) to a 409 naming the constraint', async () => {
    labTestServiceMock.syncTestsIntoBranch.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['tenant_id', 'master_data_id', 'test_name'] },
      }),
    );

    await expect(
      service.syncTenantToBranch('tenant-1', 'branch-1', 'actor-1'),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        error: {
          code: 'MASTER_DATA_IMPORT_CONFLICT',
          message: expect.stringContaining('test_name') as unknown,
        },
      },
    });
  });

  it('rethrows any other error unchanged', async () => {
    const boom = new Error('boom');
    labTestServiceMock.syncTestsIntoBranch.mockRejectedValue(boom);

    await expect(
      service.syncTenantToBranch('tenant-1', 'branch-1', 'actor-1'),
    ).rejects.toBe(boom);
  });
});
