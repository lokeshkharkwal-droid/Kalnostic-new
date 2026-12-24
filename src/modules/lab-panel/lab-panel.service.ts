import { Injectable } from '@nestjs/common';
import { DataSource, LabPanel, LabPanelTest, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import {
  ConflictException,
  ValidationException,
} from '../../common/exceptions/kaltros.exception';
import { MasterDataService } from '../master-data/master-data.service';
import { LabTestService } from '../lab-test/lab-test.service';
import {
  MASTER_DATA_SYNC_FULL,
  MasterDataSyncHooks,
  MasterDataSyncOptions,
  MasterDataSyncResult,
} from '../lab-test/master-data-sync-progress';

/**
 * Transaction timeout of the Tenant → Branch Master Data sync (see the note at
 * its use in `runTenantToBranchSync`). Also bounds how long an import job can
 * legitimately stay RUNNING without a progress write.
 */
export const MASTER_DATA_SYNC_TX_TIMEOUT_MS = 300_000;
import { CreateLabPanelDto } from './dto/create-lab-panel.dto';
import { UpdateLabPanelDto } from './dto/update-lab-panel.dto';
import { ListLabPanelsDto } from './dto/list-lab-panels.dto';
import {
  BulkEditLabPanelItemDto,
  BulkEditLabPanelsDto,
} from './dto/bulk-edit-lab-panels.dto';
import { LabPanelTestDto } from './dto/lab-panel-test.dto';
import {
  ClassificationRef,
  LabPanelListRow,
  LabPanelTestWithDetails,
  LabPanelWithRefs,
  LabPanelWithTests,
} from './entities/lab-panel.entity';
import {
  BranchPanelReactivationForbiddenException,
  LabPanelCodeConflictException,
  LabPanelNameConflictException,
  LabPanelNotFoundException,
  LabPanelTestNotFoundException,
} from './exceptions/lab-panel.exceptions';
import {
  TAT_SELECT,
  TatConfig,
  applyTatChanges,
  pickTat,
  shouldInheritTat,
} from '../../common/utils/tat-inheritance.util';

/** Result of a bulk edit: how many panels were updated. */
export interface BulkEditResult {
  updated: number;
}

/** Row keys that are re-derived (never copied) when cloning a panel. */
const PANEL_META_KEYS = [
  'id',
  'tenantId',
  'branchId',
  'masterDataId',
  'source',
  'sourceMasterLabPanelId',
  'createdAt',
  'updatedAt',
  'deletedAt',
];

/**
 * `LabPanel` columns a BRANCH may customise and that the master-data sync must
 * preserve (the test-side analogue is `BRANCH_EDITABLE_TEST_KEYS`). The spec
 * (§4) lists *every* panel field — identity, classification, pricing, TAT,
 * status, banner, and all flags — as fields that must sync Tenant→Branch, so a
 * panel is **fully business-owned**: this set is empty. Kept as a named constant
 * so the sync code reads the same for tests and panels and so a future
 * branch-tunable panel field has an obvious home.
 */
const BRANCH_EDITABLE_PANEL_KEYS: readonly string[] = [];

/** The cross-field configuration validated by `assertCoreInvariants`. */
interface PanelInvariants {
  priceMsrp: number;
  priceMaximum: number;
  priceMinimum: number;
  isAllowPartialBilling: boolean;
  maxTestsRemovable: number;
  testsCount: number;
}

/**
 * Lab-panel configuration management. Tenant-scoped + branch-level; every panel
 * lives inside a master data (`masterDataId`) whose tenant/branch it inherits. A
 * panel groups several lab tests (managed nested via `LabPanelTest`). Prisma-
 * direct; multi-step writes run in `withTenant` transactions. Cross-field
 * invariants are validated here (defence in front of the CHECK constraints in
 * prisma/rls.sql).
 */
@Injectable()
export class LabPanelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly masterDataService: MasterDataService,
    private readonly labTestService: LabTestService,
  ) {}

  /**
   * Create a lab panel inside a master data, with its included tests. The master
   * data is validated to belong to the caller's tenant (and supplies `branchId`).
   * Every `labTestId` is validated to reference an active lab test in the same
   * master data. All inserts run in one transaction.
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param dto validated payload
   * @returns the created lab panel with its tests
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws ValidationException on a cross-field invariant violation
   * @throws LabPanelTestNotFoundException if a test reference is invalid
   * @throws LabPanelNameConflictException / LabPanelCodeConflictException
   */
  async create(
    masterDataId: string,
    tenantId: string,
    dto: CreateLabPanelDto,
  ): Promise<LabPanelWithTests> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    const { tests = [], ...scalars } = dto;
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? 0,
      priceMaximum: dto.priceMaximum ?? 0,
      priceMinimum: dto.priceMinimum ?? 0,
      isAllowPartialBilling: dto.isAllowPartialBilling ?? false,
      maxTestsRemovable: dto.maxTestsRemovable ?? 0,
      testsCount: tests.length,
    });
    await this.assertTestRefs(masterDataId, tenantId, tests);
    let createdId: string;
    try {
      createdId = await this.prisma.withTenant(tenantId, async (tx) => {
        const panel = await tx.labPanel.create({
          data: {
            ...scalars,
            tenantId,
            branchId: masterData.branchId,
            masterDataId,
          },
        });
        await this.createTests(
          tx,
          tenantId,
          masterData.branchId,
          panel.id,
          tests,
        );
        return panel.id;
      });
    } catch (e) {
      this.rethrowConflict(e, dto.panelName, dto.panelCode);
      throw e;
    }
    return this.findById(masterDataId, createdId, tenantId);
  }

  /**
   * Fetch one lab panel composed with its included tests (ordered by sortOrder).
   * @param masterDataId parent master data id
   * @param panelId lab panel id
   * @param tenantId tenant scope
   * @throws LabPanelNotFoundException if missing/soft-deleted/other master data
   */
  async findById(
    masterDataId: string,
    panelId: string,
    tenantId: string,
  ): Promise<LabPanelWithTests> {
    const panel = await this.findCoreById(panelId, masterDataId, tenantId);
    const [withRefsList, tests] = await Promise.all([
      this.attachRefs(tenantId, [panel]),
      this.prisma.labPanelTest.findMany({
        where: { labPanelId: panelId, tenantId, deletedAt: null },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);
    const withRefs = withRefsList[0];
    if (!withRefs) {
      throw new LabPanelNotFoundException(panelId);
    }
    const testsWithDetails = await this.attachTestDetails(tenantId, tests);
    return { ...withRefs, tests: testsWithDetails };
  }

  /**
   * Lightweight `{ id, name }` options for the searchable selector
   * (`GET /lab-panels/options`). Tenant-scoped to active, non-deleted lab panels;
   * optionally filtered by `branchId` and a case-insensitive `panelName` search.
   * Returns the full array when `page` is omitted, or a paginated envelope when
   * `page` is supplied (mirrors `BranchService.findOptionsForTenant`).
   * @param tenantId tenant scope
   * @param filters optional `branchId`, `search`, and opt-in `page`/`limit`
   */
  async findOptions(
    tenantId: string,
    filters: {
      branchId?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    const where: Prisma.LabPanelWhereInput = {
      tenantId,
      deletedAt: null,
      isActive: true,
    };
    if (filters.branchId) {
      where.branchId = filters.branchId;
    }
    const search = filters.search?.trim();
    if (search) {
      where.panelName = { contains: search, mode: 'insensitive' };
    }

    const select = { id: true, panelName: true } as const;
    const orderBy = { panelName: 'asc' } as const;

    if (filters.page === undefined) {
      const rows = await this.prisma.labPanel.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map((r) => ({ id: r.id, name: r.panelName }));
    }

    const page = filters.page;
    const limit = filters.limit ?? 20;
    const [rows, total] = await Promise.all([
      this.prisma.labPanel.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.labPanel.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({ id: r.id, name: r.panelName })),
      total,
      page,
      limit,
    };
  }

  /**
   * List active lab panels in a master data (offset pagination; core rows only).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async findAll(
    masterDataId: string,
    tenantId: string,
    page = 1,
    limit = 20,
  ): Promise<PaginatedResult<LabPanelWithRefs>> {
    await this.masterDataService.findById(masterDataId, tenantId);
    const where = { masterDataId, tenantId, deletedAt: null };
    const panels = await this.prisma.labPanel.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    });
    const total = await this.prisma.labPanel.count({ where });
    const data = await this.attachRefs(tenantId, panels);
    return { data, total, page, limit };
  }

  /**
   * List lab panels in a master data for the listing screen: search by
   * `panelName`/`panelCode`, filter by parent category/department + status, and
   * paginate. Each row carries resolved category/department names and the count
   * of included tests.
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param query search + filters + pagination
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async listForListing(
    masterDataId: string,
    tenantId: string,
    query: ListLabPanelsDto,
  ): Promise<PaginatedResult<LabPanelListRow>> {
    await this.masterDataService.findById(masterDataId, tenantId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.LabPanelWhereInput = {
      masterDataId,
      tenantId,
      deletedAt: null,
    };
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { panelName: { contains: search, mode: 'insensitive' } },
        { panelCode: { contains: search, mode: 'insensitive' } },
      ];
    }
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.departmentId) where.departmentId = query.departmentId;
    if (query.status) where.isActive = query.status === 'ACTIVE';

    const sort = this.buildListOrderBy(query.sortBy, query.sortOrder);

    // Derived sorts (category name / included-test count) can't be expressed as a
    // Prisma `orderBy`, so sort the whole filtered set by the computed value
    // first, then paginate.
    if (sort.kind === 'derived') {
      const panels = await this.sortByDerived(
        where,
        tenantId,
        sort.field,
        sort.dir,
        page,
        limit,
      );
      const total = await this.prisma.labPanel.count({ where });
      const data = await this.projectListRows(tenantId, panels);
      return { data, total, page, limit };
    }

    const [panels, total] = await Promise.all([
      this.prisma.labPanel.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: sort.orderBy,
      }),
      this.prisma.labPanel.count({ where }),
    ]);

    const data = await this.projectListRows(tenantId, panels);
    return { data, total, page, limit };
  }

  /**
   * Resolve a listing `sortBy`/`sortOrder` (`1` asc / `-1` desc) into either a
   * Prisma `orderBy` (scalar column) or a `derived` marker for the category-name
   * / test-count sorts handled in-memory. Falls back to `createdAt desc` when no
   * sort is requested.
   */
  private buildListOrderBy(
    sortBy: ListLabPanelsDto['sortBy'],
    sortOrder: ListLabPanelsDto['sortOrder'],
  ):
    | { kind: 'prisma'; orderBy: Prisma.LabPanelOrderByWithRelationInput }
    | {
        kind: 'derived';
        field: 'panelCategory' | 'testsCount';
        dir: 'asc' | 'desc';
      } {
    const dir: 'asc' | 'desc' = sortOrder === -1 ? 'desc' : 'asc';
    if (!sortBy) {
      return { kind: 'prisma', orderBy: { createdAt: 'desc' } };
    }
    if (sortBy === 'panelCategory' || sortBy === 'testsCount') {
      return { kind: 'derived', field: sortBy, dir };
    }
    // `homeCollectionAvailable` is exposed under the model's `isHomeCollection`.
    const column =
      sortBy === 'homeCollectionAvailable' ? 'isHomeCollection' : sortBy;
    return { kind: 'prisma', orderBy: { [column]: dir } };
  }

  /**
   * Sort the whole filtered set of panels by a derived value — the resolved
   * category name (`panelCategory`) or the active included-test count
   * (`testsCount`) — then return the requested page's rows in sorted order.
   * Null/empty category names sink to the bottom (matching the grid); ties break
   * by newest-first so paging is stable. Runs before pagination so the order is
   * global.
   */
  private async sortByDerived(
    where: Prisma.LabPanelWhereInput,
    tenantId: string,
    field: 'panelCategory' | 'testsCount',
    dir: 'asc' | 'desc',
    page: number,
    limit: number,
  ): Promise<LabPanel[]> {
    const all = await this.prisma.labPanel.findMany({
      where,
      select: { id: true, categoryId: true, createdAt: true },
    });
    if (all.length === 0) {
      return [];
    }
    const factor = dir === 'asc' ? 1 : -1;

    let pageIds: string[];
    if (field === 'testsCount') {
      const counts = await this.countTestsByPanel(
        tenantId,
        all.map((p) => p.id),
      );
      pageIds = all
        .map((p) => ({
          id: p.id,
          createdAt: p.createdAt,
          value: counts.get(p.id) ?? 0,
        }))
        .sort((a, b) =>
          a.value !== b.value
            ? (a.value - b.value) * factor
            : b.createdAt.getTime() - a.createdAt.getTime(),
        )
        .slice((page - 1) * limit, page * limit)
        .map((x) => x.id);
    } else {
      const cats = await this.resolveRefs(
        'category',
        tenantId,
        all.map((p) => p.categoryId),
      );
      pageIds = all
        .map((p) => ({
          id: p.id,
          createdAt: p.createdAt,
          value: this.refOf(cats, p.categoryId)?.name ?? '',
        }))
        .sort((a, b) => {
          // Empty names always sink to the bottom, regardless of direction.
          if (!a.value && !b.value)
            return b.createdAt.getTime() - a.createdAt.getTime();
          if (!a.value) return 1;
          if (!b.value) return -1;
          const cmp = a.value.localeCompare(b.value, undefined, {
            numeric: true,
            sensitivity: 'base',
          });
          return cmp !== 0
            ? cmp * factor
            : b.createdAt.getTime() - a.createdAt.getTime();
        })
        .slice((page - 1) * limit, page * limit)
        .map((x) => x.id);
    }

    const rows = await this.prisma.labPanel.findMany({
      where: { id: { in: pageIds } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return pageIds
      .map((id) => byId.get(id))
      .filter((r): r is LabPanel => r !== undefined);
  }

  /**
   * Update a lab panel. Core fields are patched; when `tests` is provided, the
   * whole included-test set is replaced (old active rows soft-deleted, the new set
   * created) in one transaction. For a Branch Master Data panel, the resulting
   * TAT is propagated to its Lab Panel List copies in every list (see
   * `propagateTatToBranchLabPanelCopies`; branch-customised TAT is kept).
   * @param masterDataId parent master data id
   * @param panelId lab panel id
   * @param tenantId tenant scope
   * @param dto partial update
   * @throws LabPanelNotFoundException / ValidationException / conflict exceptions
   * @throws LabPanelTestNotFoundException if a test reference is invalid
   */
  async update(
    masterDataId: string,
    panelId: string,
    tenantId: string,
    dto: UpdateLabPanelDto,
  ): Promise<LabPanelWithTests> {
    const existing = await this.findCoreById(panelId, masterDataId, tenantId);

    // Branch Admin may deactivate a panel but never reactivate it — only Business
    // Admin controls activation (spec §3). A branch Master Data row carries a
    // non-null `branchId`; the tenant catalogue (branchId null) and the
    // server-side sync propagation are unaffected.
    if (
      existing.branchId !== null &&
      dto.isActive === true &&
      existing.isActive === false
    ) {
      throw new BranchPanelReactivationForbiddenException(panelId);
    }

    // Effective test count after this update: the replacement set if provided,
    // else the current active count.
    const testsCount =
      dto.tests !== undefined
        ? dto.tests.length
        : await this.prisma.labPanelTest.count({
            where: { labPanelId: panelId, tenantId, deletedAt: null },
          });
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? existing.priceMsrp,
      priceMaximum: dto.priceMaximum ?? existing.priceMaximum,
      priceMinimum: dto.priceMinimum ?? existing.priceMinimum,
      isAllowPartialBilling:
        dto.isAllowPartialBilling ?? existing.isAllowPartialBilling,
      maxTestsRemovable: dto.maxTestsRemovable ?? existing.maxTestsRemovable,
      testsCount,
    });
    if (dto.tests !== undefined) {
      await this.assertTestRefs(masterDataId, tenantId, dto.tests);
    }

    const { tests, ...scalars } = dto;
    const now = new Date();
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        await tx.labPanel.update({ where: { id: panelId }, data: scalars });
        if (existing.branchId) {
          await this.propagateTatToBranchLabPanelCopies(
            tx,
            tenantId,
            existing.branchId,
            [
              {
                branchPanelId: panelId,
                prev: pickTat(existing),
                next: applyTatChanges(pickTat(existing), scalars),
              },
            ],
          );
        }
        if (tests !== undefined) {
          await tx.labPanelTest.updateMany({
            where: { labPanelId: panelId, tenantId, deletedAt: null },
            data: { deletedAt: now },
          });
          await this.createTests(
            tx,
            tenantId,
            existing.branchId,
            panelId,
            tests,
          );
        }
      });
    } catch (e) {
      this.rethrowConflict(e, dto.panelName ?? '', dto.panelCode ?? '');
      throw e;
    }
    return this.findById(masterDataId, panelId, tenantId);
  }

  /**
   * Bulk-edit lab panels: apply each item's scalar changes to its own
   * `labPanelId` (all scoped to the caller's tenant + the path's master data).
   * All-or-nothing — every item is validated up front (against the panel's
   * existing values + test count) and the updates run in one transaction, so if
   * any item is invalid or its `labPanelId` can't be resolved nothing changes.
   * For a Branch Master Data, each panel's resulting TAT is propagated to its
   * Lab Panel List copies in the same transaction (see
   * `propagateTatToBranchLabPanelCopies`).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param dto the array of per-panel edits
   * @returns the number of panels updated
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws ValidationException on duplicate ids, an empty item, or a broken invariant
   * @throws LabPanelNotFoundException if a `labPanelId` doesn't resolve to an active panel
   */
  async bulkEdit(
    masterDataId: string,
    tenantId: string,
    dto: BulkEditLabPanelsDto,
  ): Promise<BulkEditResult> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    const isBranchMasterData = masterData.branchId !== null;

    const items = dto.data;
    const ids = items.map((i) => i.labPanelId);
    if (new Set(ids).size !== ids.length) {
      throw new ValidationException('Duplicate labPanelId in payload');
    }

    // Split each item into its target id + the (defined) fields to change.
    const edits = items.map((item) => {
      const { labPanelId, ...changes } = item;
      const data = this.pickDefined(changes);
      if (Object.keys(data).length === 0) {
        throw new ValidationException(
          `No changes provided for panel ${labPanelId}`,
        );
      }
      return { labPanelId, changes, data };
    });

    const panels = await this.prisma.labPanel.findMany({
      where: { id: { in: ids }, masterDataId, tenantId, deletedAt: null },
    });
    const panelById = new Map(panels.map((p) => [p.id, p]));
    const missing = ids.find((id) => !panelById.has(id));
    if (missing) {
      throw new LabPanelNotFoundException(missing);
    }

    const counts = await this.countTestsByPanel(tenantId, ids);
    for (const { labPanelId, changes } of edits) {
      const panel = panelById.get(labPanelId)!;
      // Branch Admin may deactivate but never reactivate a panel (spec §3).
      if (isBranchMasterData && changes.isActive === true && !panel.isActive) {
        throw new BranchPanelReactivationForbiddenException(labPanelId);
      }
      this.assertCoreInvariants({
        priceMsrp: changes.priceMsrp ?? panel.priceMsrp,
        priceMaximum: changes.priceMaximum ?? panel.priceMaximum,
        priceMinimum: changes.priceMinimum ?? panel.priceMinimum,
        isAllowPartialBilling:
          changes.isAllowPartialBilling ?? panel.isAllowPartialBilling,
        maxTestsRemovable: changes.maxTestsRemovable ?? panel.maxTestsRemovable,
        testsCount: counts.get(labPanelId) ?? 0,
      });
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      for (const { labPanelId, data } of edits) {
        await tx.labPanel.update({ where: { id: labPanelId }, data });
      }
      // All panels share the path's master data, so one branch scope (if any).
      const branchId = panels[0]?.branchId;
      if (branchId) {
        await this.propagateTatToBranchLabPanelCopies(
          tx,
          tenantId,
          branchId,
          edits.map(({ labPanelId, changes }) => {
            const prev = pickTat(panelById.get(labPanelId)!);
            return {
              branchPanelId: labPanelId,
              prev,
              next: applyTatChanges(prev, changes),
            };
          }),
        );
      }
    });
    return { updated: edits.length };
  }

  /**
   * Soft-delete a lab panel and cascade soft-delete its included tests in one
   * transaction.
   * @param masterDataId parent master data id
   * @param panelId lab panel id
   * @param tenantId tenant scope
   * @throws LabPanelNotFoundException if missing/soft-deleted/other master data
   */
  async remove(
    masterDataId: string,
    panelId: string,
    tenantId: string,
  ): Promise<LabPanel> {
    await this.findCoreById(panelId, masterDataId, tenantId);
    return this.prisma.withTenant(tenantId, (tx) =>
      this.cascadeDeletePanel(tx, panelId, tenantId, new Date()),
    );
  }

  /**
   * Soft-delete cascade body shared by `remove()` (user-initiated) and
   * `syncPanelsIntoBranch` (orphan cleanup for a tenant-deleted source panel).
   * Assumes the caller has already validated the panel and owns the tx.
   */
  private async cascadeDeletePanel(
    tx: Prisma.TransactionClient,
    panelId: string,
    tenantId: string,
    now: Date,
  ): Promise<LabPanel> {
    await tx.labPanelTest.updateMany({
      where: { labPanelId: panelId, tenantId, deletedAt: null },
      data: { deletedAt: now },
    });
    return tx.labPanel.update({
      where: { id: panelId },
      data: { deletedAt: now },
    });
  }

  // ── Site Admin global templates ─────────────────────────────────────────────────

  /**
   * Create a SITE_ADMIN global template lab panel (no tenant/branch/master data).
   * Reuses `CreateLabPanelDto` but forces the (tenant-scoped) category/department
   * refs NULL. Every included `labTestId` must reference an active SITE_ADMIN
   * template lab test. Runs in a plain transaction (no tenant GUC).
   * @param dto validated payload (classification refs ignored)
   * @throws ValidationException on a cross-field invariant violation
   * @throws LabPanelTestNotFoundException if a test reference isn't a live template test
   * @throws LabPanelNameConflictException / LabPanelCodeConflictException
   */
  async createTemplate(dto: CreateLabPanelDto): Promise<LabPanelWithTests> {
    const { tests = [], ...scalars } = dto;
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? 0,
      priceMaximum: dto.priceMaximum ?? 0,
      priceMinimum: dto.priceMinimum ?? 0,
      isAllowPartialBilling: dto.isAllowPartialBilling ?? false,
      maxTestsRemovable: dto.maxTestsRemovable ?? 0,
      testsCount: tests.length,
    });
    await this.assertTemplateTestRefs(tests);
    let createdId: string;
    try {
      createdId = await this.prisma.$transaction(async (tx) => {
        const panel = await tx.labPanel.create({
          data: {
            ...scalars,
            categoryId: null,
            departmentId: null,
            tenantId: null,
            branchId: null,
            masterDataId: null,
            source: DataSource.SITE_ADMIN,
          },
        });
        await this.createTests(tx, null, null, panel.id, tests);
        return panel.id;
      });
    } catch (e) {
      this.rethrowConflict(e, dto.panelName, dto.panelCode);
      throw e;
    }
    return this.findTemplateById(createdId);
  }

  /**
   * List SITE_ADMIN template lab panels (with test counts; no tenant
   * classification refs). Supports `search` and `status` → `isActive`.
   * @param query search + status + pagination
   */
  async findAllTemplates(
    query: ListLabPanelsDto,
  ): Promise<PaginatedResult<LabPanelListRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.LabPanelWhereInput = {
      source: DataSource.SITE_ADMIN,
      deletedAt: null,
    };
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { panelName: { contains: search, mode: 'insensitive' } },
        { panelCode: { contains: search, mode: 'insensitive' } },
      ];
    }
    if (query.status) {
      where.isActive = query.status === 'ACTIVE';
    }
    const [panels, total] = await Promise.all([
      this.prisma.labPanel.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.labPanel.count({ where }),
    ]);
    const counts = await this.countTestsByPanel(
      null,
      panels.map((p) => p.id),
    );
    const data: LabPanelListRow[] = panels.map((p) => ({
      ...p,
      category: null,
      department: null,
      testsCount: counts.get(p.id) ?? 0,
    }));
    return { data, total, page, limit };
  }

  /**
   * Fetch one SITE_ADMIN template lab panel composed with its included tests.
   * @param panelId template id
   * @throws LabPanelNotFoundException if missing/soft-deleted/not a template
   */
  async findTemplateById(panelId: string): Promise<LabPanelWithTests> {
    const panel = await this.findCoreTemplateById(panelId);
    const tests = await this.prisma.labPanelTest.findMany({
      where: { labPanelId: panelId, tenantId: null, deletedAt: null },
      orderBy: { sortOrder: 'asc' },
    });
    const testsWithDetails = await this.attachTestDetails(null, tests);
    return {
      ...panel,
      category: null,
      department: null,
      tests: testsWithDetails,
    };
  }

  /**
   * Update a SITE_ADMIN template lab panel (same test-replacement semantics as
   * `update`). Classification refs stay NULL; replacement tests must be SITE_ADMIN
   * template tests. Runs in a plain transaction.
   * @param panelId template id
   * @param dto partial update (classification refs ignored)
   * @throws LabPanelNotFoundException / ValidationException / conflict exceptions
   * @throws LabPanelTestNotFoundException if a test reference isn't a live template test
   */
  async updateTemplate(
    panelId: string,
    dto: UpdateLabPanelDto,
  ): Promise<LabPanelWithTests> {
    const existing = await this.findCoreTemplateById(panelId);
    const testsCount =
      dto.tests !== undefined
        ? dto.tests.length
        : await this.prisma.labPanelTest.count({
            where: { labPanelId: panelId, tenantId: null, deletedAt: null },
          });
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? existing.priceMsrp,
      priceMaximum: dto.priceMaximum ?? existing.priceMaximum,
      priceMinimum: dto.priceMinimum ?? existing.priceMinimum,
      isAllowPartialBilling:
        dto.isAllowPartialBilling ?? existing.isAllowPartialBilling,
      maxTestsRemovable: dto.maxTestsRemovable ?? existing.maxTestsRemovable,
      testsCount,
    });
    if (dto.tests !== undefined) {
      await this.assertTemplateTestRefs(dto.tests);
    }
    const { tests, ...scalars } = dto;
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.labPanel.update({
          where: { id: panelId },
          data: { ...scalars, categoryId: null, departmentId: null },
        });
        if (tests !== undefined) {
          await tx.labPanelTest.updateMany({
            where: { labPanelId: panelId, tenantId: null, deletedAt: null },
            data: { deletedAt: now },
          });
          await this.createTests(tx, null, null, panelId, tests);
        }
      });
    } catch (e) {
      this.rethrowConflict(e, dto.panelName ?? '', dto.panelCode ?? '');
      throw e;
    }
    return this.findTemplateById(panelId);
  }

  /**
   * Soft-delete a SITE_ADMIN template lab panel and cascade soft-delete its
   * included tests, in one transaction.
   * @param panelId template id
   * @throws LabPanelNotFoundException if missing/soft-deleted/not a template
   */
  async removeTemplate(panelId: string): Promise<LabPanel> {
    await this.findCoreTemplateById(panelId);
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      await tx.labPanelTest.updateMany({
        where: { labPanelId: panelId, tenantId: null, deletedAt: null },
        data: { deletedAt: now },
      });
      return tx.labPanel.update({
        where: { id: panelId },
        data: { deletedAt: now },
      });
    });
  }

  /**
   * Clone a SITE_ADMIN template lab panel into a tenant's catalogue (business-user
   * flow). `tenantId` comes from the caller's JWT; `branchId` from the target
   * master data; only `masterDataId` is client-supplied. The template's referenced
   * SITE_ADMIN lab tests are cloned into the tenant FIRST (deduplicated within the
   * request) so the new panel references tenant-owned tests, not the templates.
   * The whole operation — panel, cloned tests, and join rows — is one transaction.
   * @param templateId the SITE_ADMIN template panel to clone
   * @param tenantId caller's tenant
   * @param masterDataId target master data (validated against the tenant)
   * @returns the newly-created tenant lab panel with its tests
   * @throws LabPanelNotFoundException if `templateId` is not a live template
   * @throws LabTestNotFoundException if a referenced template test is missing
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws LabPanelNameConflictException / LabPanelCodeConflictException on a clash
   */
  async cloneToTenant(
    templateId: string,
    tenantId: string,
    masterDataId: string,
  ): Promise<LabPanelWithTests> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    const template = await this.findCoreTemplateById(templateId);
    let newId: string;
    try {
      newId = await this.prisma.withTenant(tenantId, async (tx) => {
        const templateTests = await tx.labPanelTest.findMany({
          where: { labPanelId: templateId, tenantId: null, deletedAt: null },
          orderBy: { sortOrder: 'asc' },
        });
        const panel = await tx.labPanel.create({
          data: {
            ...this.stripMeta(template),
            tenantId,
            branchId: masterData.branchId,
            masterDataId,
            source: DataSource.TENANT,
          } as Prisma.LabPanelUncheckedCreateInput,
        });

        // Clone each referenced template test into the tenant once, remapping the
        // join rows to the new tenant test ids.
        const clonedTestIds = new Map<string, string>();
        const joinRows: {
          labTestId: string;
          sortOrder: number;
          isRemovable: boolean;
          discountPercent: number | null;
        }[] = [];
        for (const t of templateTests) {
          let newTestId = clonedTestIds.get(t.labTestId);
          if (!newTestId) {
            const cloned = await this.labTestService.cloneTemplateTestWithinTx(
              tx,
              t.labTestId,
              { tenantId, branchId: masterData.branchId, masterDataId },
            );
            newTestId = cloned.id;
            clonedTestIds.set(t.labTestId, newTestId);
          }
          joinRows.push({
            labTestId: newTestId,
            sortOrder: t.sortOrder,
            isRemovable: t.isRemovable,
            discountPercent: t.discountPercent,
          });
        }
        if (joinRows.length) {
          await tx.labPanelTest.createMany({
            data: joinRows.map((r) => ({
              ...r,
              tenantId,
              branchId: masterData.branchId,
              labPanelId: panel.id,
            })),
          });
        }
        return panel.id;
      });
    } catch (e) {
      this.rethrowConflict(e, template.panelName, template.panelCode);
      throw e;
    }
    return this.findById(masterDataId, newId, tenantId);
  }

  /**
   * Orchestrate the **Tenant Master Data → Branch Master Data** sync ("Import
   * Master Data"). Resolves both master datas (get-or-create), then in ONE
   * transaction: (1) syncs lab tests via `LabTestService.syncTestsIntoBranch`
   * (update-or-create-or-delete, full overwrite) building a
   * `tenantTestId → branchTestId` map, and (2) syncs panels + their membership
   * remapped through that map. All or nothing. Hand-created branch data
   * cannot exist (branch admins can't create), so no dedup beyond the
   * provenance/code keys is needed. A branch test/panel whose tenant source
   * has been soft-deleted is itself soft-deleted (cascading to children),
   * unless it was never sync-derived (`sourceMasterLabTestId`/
   * `sourceMasterLabPanelId` NULL) — those are always left untouched.
   * @param tenantId tenant scope
   * @param branchId the target branch (from the JWT)
   * @param actorId person recorded on version bumps (or null)
   */
  async syncTenantToBranch(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    options: MasterDataSyncOptions = MASTER_DATA_SYNC_FULL,
    hooks: MasterDataSyncHooks = {},
  ): Promise<MasterDataSyncResult> {
    const tenantMd =
      await this.masterDataService.getOrCreateTenantMasterData(tenantId);
    const branchMd = await this.masterDataService.getOrCreateBranchMasterData(
      tenantId,
      branchId,
    );
    try {
      return await this.runTenantToBranchSync(
        tenantId,
        branchId,
        actorId,
        tenantMd.id,
        branchMd.id,
        options,
        hooks,
      );
    } catch (e) {
      // A unique violation that slipped past the test sync's pre-flight
      // (e.g. data changed mid-import) — surface which constraint as a 409
      // instead of a generic 500. The transaction has already rolled back.
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const rawTarget = (e.meta as { target?: unknown } | undefined)?.target;
        const target = Array.isArray(rawTarget)
          ? rawTarget.join(', ')
          : typeof rawTarget === 'string'
            ? rawTarget
            : 'unknown';
        throw new ConflictException(
          'MASTER_DATA_IMPORT_CONFLICT',
          `Import failed: a duplicate value on (${target}) in the branch master data. Nothing was changed.`,
          { target },
        );
      }
      throw e;
    }
  }

  /** The single atomic transaction behind `syncTenantToBranch`. */
  private async runTenantToBranchSync(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    tenantMasterDataId: string,
    branchMasterDataId: string,
    options: MasterDataSyncOptions,
    { onProgress, beforeCommit }: MasterDataSyncHooks,
  ): Promise<MasterDataSyncResult> {
    let listRefreshes: Awaited<
      ReturnType<LabTestService['syncTestsIntoBranch']>
    >['listRefreshes'] = [];
    const result = await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        // Serialise imports per branch (double-click, two admins): a second
        // import waits here until the first commits, then re-syncs against the
        // committed state instead of racing it into a unique violation.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`master-data-import:${branchId}`}))`;
        const t = await this.labTestService.syncTestsIntoBranch(
          tx,
          {
            tenantId,
            branchId,
            tenantMasterDataId,
            branchMasterDataId,
            actorId,
          },
          options,
          onProgress,
        );
        listRefreshes = t.listRefreshes;
        await onProgress?.({ type: 'phase', phase: 'PANELS' });
        const p = await this.syncPanelsIntoBranch(
          tx,
          {
            tenantId,
            branchId,
            tenantMasterDataId,
            branchMasterDataId,
          },
          t.testIdMap,
          options,
        );
        // Everything is written; the commit happens as this callback returns.
        await onProgress?.({ type: 'phase', phase: 'SAVING' });
        const result: MasterDataSyncResult = {
          tests: { created: t.created, updated: t.updated, deleted: t.deleted },
          panels: {
            created: p.created,
            updated: p.updated,
            deleted: p.deleted,
          },
        };
        await beforeCommit?.(tx, result);
        return result;
      },
      // Per-test/panel loop (update-or-clone + child-table rebuild) over a
      // full catalogue can run well past Prisma's default 5s transaction
      // timeout; panels can't sync in a separate transaction from tests
      // (they need the complete in-memory testIdMap), so the whole sync must
      // stay atomic — widen the bound instead of splitting it.
      //
      // 60s (the original bound, matching India location sync's comparable
      // bulk seed/sync) turned out to be too tight once the tenant catalogue
      // grew past ~1400 tests: confirmed live 2026-09-10 — importing the full
      // catalogue into a BRAND-NEW branch (0 existing tests, so every single
      // test must be freshly cloned rather than just updated, the heaviest
      // case) ran past 60s and failed with a Prisma transaction-timeout,
      // surfaced to the user as a generic 500. Widened well past the
      // observed failure point to leave real headroom as the catalogue
      // keeps growing, rather than re-tuning this again at the next size
      // milestone.
      //
      // maxWait 30s (was 15s): under load the pool (20 conns) can take longer
      // than 15s to hand out a connection, failing the import before it starts.
      // Note DATABASE_URL's `pool_timeout=20` still caps the connection wait.
      { timeout: MASTER_DATA_SYNC_TX_TIMEOUT_MS, maxWait: 30_000 },
    );
    // Committed: carry the overwritten tests on into the branch's Lab Test List
    // copies (name/code/etc.), as the Business Admin edit propagation does.
    await this.labTestService.refreshBranchListCopies(
      { tenantId, branchId, branchMasterDataId, actorId },
      listRefreshes,
    );
    return result;
  }

  /**
   * Sync (update-or-create-or-delete) all active panels from a Tenant Master
   * Data into a Branch Master Data, keyed on `sourceMasterLabPanelId` (falling
   * back to `panelCode`). A matched branch panel is fully overwritten and its
   * membership rebuilt; an unmatched one is created. Panel membership
   * `labTestId`s are remapped through `testIdMap` (built by the test sync) to
   * the branch test copies; members with no mapping are dropped. A branch
   * panel whose tenant source has been soft-deleted is itself soft-deleted
   * (cascading its membership rows) — UNLESS its `sourceMasterLabPanelId` is
   * NULL (hand-created/never synced), which is always left untouched. Each
   * matched panel's TAT is then carried on into its branch Lab Panel List copies
   * across every list (see `propagateTatToBranchLabPanelCopies`). Runs inside
   * the caller's tx.
   */
  private async syncPanelsIntoBranch(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      branchId: string;
      tenantMasterDataId: string;
      branchMasterDataId: string;
    },
    testIdMap: Map<string, string>,
    options: MasterDataSyncOptions,
  ): Promise<{ created: number; updated: number; deleted: number }> {
    const { tenantId, branchId, tenantMasterDataId, branchMasterDataId } =
      params;
    const sourcePanels = await tx.labPanel.findMany({
      where: { masterDataId: tenantMasterDataId, tenantId, deletedAt: null },
    });
    const branchPanels = await tx.labPanel.findMany({
      where: { masterDataId: branchMasterDataId, tenantId, deletedAt: null },
    });
    const bySource = new Map<string, LabPanel>();
    const byCode = new Map<string, LabPanel>();
    for (const p of branchPanels) {
      if (p.sourceMasterLabPanelId) bySource.set(p.sourceMasterLabPanelId, p);
      byCode.set(p.panelCode, p);
    }
    const sourcePanelIds = new Set(sourcePanels.map((p) => p.id));

    const tatChanges: {
      branchPanelId: string;
      prev: TatConfig;
      next: TatConfig;
    }[] = [];
    let created = 0;
    let updated = 0;
    for (const src of sourcePanels) {
      const target = bySource.get(src.id) ?? byCode.get(src.panelCode);

      // Additive mode (Import "No"): a panel already present in the branch is
      // left completely untouched (fields + membership). Only brand-new panels
      // are created below.
      if (target && !options.updateExisting) {
        continue;
      }

      const members = await tx.labPanelTest.findMany({
        where: { labPanelId: src.id, tenantId, deletedAt: null },
        orderBy: { sortOrder: 'asc' },
      });
      const joinRows = members
        .map((m) => ({
          labTestId: testIdMap.get(m.labTestId),
          sortOrder: m.sortOrder,
          isRemovable: m.isRemovable,
        }))
        .filter(
          (
            r,
          ): r is {
            labTestId: string;
            sortOrder: number;
            isRemovable: boolean;
          } => Boolean(r.labTestId),
        );

      let panelId: string;
      if (target) {
        tatChanges.push({
          branchPanelId: target.id,
          prev: pickTat(target),
          next: pickTat(src),
        });
        await tx.labPanel.update({
          where: { id: target.id },
          data: {
            ...this.buildBranchSyncData(src, options.overrideBranchEditable),
            sourceMasterLabPanelId: src.id,
          },
        });
        await tx.labPanelTest.deleteMany({
          where: { labPanelId: target.id, tenantId },
        });
        panelId = target.id;
        updated += 1;
      } else {
        const panel = await tx.labPanel.create({
          data: {
            ...this.stripMeta(src),
            tenantId,
            branchId,
            masterDataId: branchMasterDataId,
            source: DataSource.TENANT,
            sourceMasterLabPanelId: src.id,
          } as Prisma.LabPanelUncheckedCreateInput,
        });
        panelId = panel.id;
        created += 1;
      }
      if (joinRows.length) {
        await tx.labPanelTest.createMany({
          data: joinRows.map((r) => ({
            ...r,
            tenantId,
            branchId,
            labPanelId: panelId,
          })),
        });
      }
    }

    // Carry the (possibly new) TAT on into the branch's Lab Panel List copies —
    // also fills copies that went stale before this propagation existed.
    await this.propagateTatToBranchLabPanelCopies(
      tx,
      tenantId,
      branchId,
      tatChanges,
    );

    // Orphan cleanup is skipped in additive mode (Import "No" never deletes).
    const orphanPanels = options.deleteOrphans
      ? branchPanels.filter(
          (p) =>
            p.sourceMasterLabPanelId !== null &&
            !sourcePanelIds.has(p.sourceMasterLabPanelId),
        )
      : [];
    const now = new Date();
    let deleted = 0;
    for (const orphan of orphanPanels) {
      await this.cascadeDeletePanel(tx, orphan.id, tenantId, now);
      deleted += 1;
    }
    if (orphanPanels.length) {
      await this.cascadeDeleteBranchLabPanelCopies(
        tx,
        tenantId,
        branchId,
        orphanPanels.map((p) => p.id),
        now,
      );
    }

    return { created, updated, deleted };
  }

  /**
   * Propagate a Business Admin (Tenant Master Data) lab-panel change to EVERY
   * branch that already holds a copy of it — the "sync to all branches" step
   * (spec §4). For each live branch whose Branch Master Data has a matching copy
   * (by `sourceMasterLabPanelId`, then `panelCode`):
   * - an edited source overwrites the copy (panels are fully business-owned) and
   *   rebuilds its membership, remapped onto the branch's own test copies;
   * - a soft-deleted source (a Business Admin delete) soft-deletes the branch copy.
   * Brand-new panels are NOT pushed — a branch pulls those in via "Import Master
   * Data". Each branch runs in its OWN `withTenant` transaction. Call this right
   * AFTER the Tenant Master Data panel edit/delete has been saved.
   * @param tenantId tenant scope
   * @param masterDataId the Tenant Master Data the edited panel belongs to
   * @param tenantLabPanelId the edited/removed Tenant Master Data lab-panel id
   * @returns branch copy counts: how many were updated vs removed
   * @throws LabPanelNotFoundException if the panel isn't in that master data/tenant
   */
  async propagatePanelToAllBranches(
    tenantId: string,
    masterDataId: string,
    tenantLabPanelId: string,
  ): Promise<{ branchesUpdated: number; branchesDeleted: number }> {
    // Look the source up INCLUDING soft-deleted so a Business Admin delete can
    // cascade; scoped to the given (tenant-level) master data.
    const source = await this.prisma.labPanel.findFirst({
      where: { id: tenantLabPanelId, masterDataId, tenantId },
    });
    if (!source) {
      throw new LabPanelNotFoundException(tenantLabPanelId);
    }
    const isDeleted = source.deletedAt !== null;
    const branches = await this.prisma.branch.findMany({
      where: { tenantId, deletedAt: null },
      select: { id: true },
    });
    let branchesUpdated = 0;
    let branchesDeleted = 0;
    for (const { id: branchId } of branches) {
      const branchMd = await this.masterDataService.findBranchMasterData(
        tenantId,
        branchId,
      );
      if (!branchMd) continue; // branch never imported — nothing to sync
      const outcome = await this.prisma.withTenant(tenantId, (tx) =>
        this.propagatePanelIntoBranch(tx, {
          tenantId,
          branchId,
          branchMasterDataId: branchMd.id,
          source,
          isDeleted,
        }),
      );
      if (outcome === 'updated') branchesUpdated += 1;
      else if (outcome === 'deleted') branchesDeleted += 1;
    }
    return { branchesUpdated, branchesDeleted };
  }

  /**
   * Apply one Tenant→Branch panel propagation inside the caller's transaction:
   * find the branch copy (source link, then code), then either overwrite it and
   * rebuild its membership (remapped onto the branch's test copies), or
   * soft-delete it when the source is gone. Returns which happened (`'skipped'`
   * when the branch holds no copy).
   */
  private async propagatePanelIntoBranch(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      branchId: string;
      branchMasterDataId: string;
      source: LabPanel;
      isDeleted: boolean;
    },
  ): Promise<'updated' | 'deleted' | 'skipped'> {
    const { tenantId, branchId, branchMasterDataId, source, isDeleted } =
      params;
    const copy =
      (await tx.labPanel.findFirst({
        where: {
          masterDataId: branchMasterDataId,
          tenantId,
          sourceMasterLabPanelId: source.id,
          deletedAt: null,
        },
      })) ??
      (await tx.labPanel.findFirst({
        where: {
          masterDataId: branchMasterDataId,
          tenantId,
          panelCode: source.panelCode,
          deletedAt: null,
        },
      }));
    if (!copy) {
      return 'skipped';
    }

    if (isDeleted) {
      const now = new Date();
      await this.cascadeDeletePanel(tx, copy.id, tenantId, now);
      await this.cascadeDeleteBranchLabPanelCopies(
        tx,
        tenantId,
        branchId,
        [copy.id],
        now,
      );
      return 'deleted';
    }

    await tx.labPanel.update({
      where: { id: copy.id },
      data: {
        ...this.buildBranchSyncData(source, false),
        sourceMasterLabPanelId: source.id,
      },
    });

    // Rebuild membership, remapping each source member's tenant test onto this
    // branch's own copy of that test; members with no branch copy are dropped
    // (same as the Import path).
    const members = await tx.labPanelTest.findMany({
      where: { labPanelId: source.id, tenantId, deletedAt: null },
      orderBy: { sortOrder: 'asc' },
    });
    const testIdMap = await this.resolveBranchTestIdMap(
      tx,
      tenantId,
      branchMasterDataId,
      members.map((m) => m.labTestId),
    );
    await tx.labPanelTest.deleteMany({
      where: { labPanelId: copy.id, tenantId },
    });
    const joinRows = members
      .map((m) => ({
        labTestId: testIdMap.get(m.labTestId),
        sortOrder: m.sortOrder,
        isRemovable: m.isRemovable,
      }))
      .filter(
        (
          r,
        ): r is {
          labTestId: string;
          sortOrder: number;
          isRemovable: boolean;
        } => Boolean(r.labTestId),
      );
    if (joinRows.length) {
      await tx.labPanelTest.createMany({
        data: joinRows.map((r) => ({
          ...r,
          tenantId,
          branchId,
          labPanelId: copy.id,
        })),
      });
    }

    await this.propagateTatToBranchLabPanelCopies(tx, tenantId, branchId, [
      { branchPanelId: copy.id, prev: pickTat(copy), next: pickTat(source) },
    ]);
    return 'updated';
  }

  /**
   * Map a set of Tenant Master Data lab-test ids to the equivalent Branch Master
   * Data test copies in `branchMasterDataId` (matched by `sourceMasterLabTestId`,
   * then `testCode`). Tenant tests with no branch copy are simply absent from the
   * map — their panel membership is dropped on sync, exactly as the Import path
   * does. Used by `propagatePanelIntoBranch` to remap panel membership.
   */
  private async resolveBranchTestIdMap(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchMasterDataId: string,
    tenantTestIds: string[],
  ): Promise<Map<string, string>> {
    if (!tenantTestIds.length) {
      return new Map();
    }
    const tenantTests = await tx.labTest.findMany({
      where: { id: { in: tenantTestIds }, tenantId, deletedAt: null },
      select: { id: true, testCode: true },
    });
    const codeByTenantId = new Map(tenantTests.map((t) => [t.id, t.testCode]));
    const codes = tenantTests.map((t) => t.testCode);
    const branchCopies = await tx.labTest.findMany({
      where: {
        masterDataId: branchMasterDataId,
        tenantId,
        deletedAt: null,
        OR: [
          { sourceMasterLabTestId: { in: tenantTestIds } },
          { testCode: { in: codes } },
        ],
      },
      select: { id: true, sourceMasterLabTestId: true, testCode: true },
    });
    const bySource = new Map<string, string>();
    const byCode = new Map<string, string>();
    for (const c of branchCopies) {
      if (c.sourceMasterLabTestId) bySource.set(c.sourceMasterLabTestId, c.id);
      if (!byCode.has(c.testCode)) byCode.set(c.testCode, c.id);
    }
    const map = new Map<string, string>();
    for (const tid of tenantTestIds) {
      const branchTestId =
        bySource.get(tid) ?? byCode.get(codeByTenantId.get(tid) ?? '');
      if (branchTestId) {
        map.set(tid, branchTestId);
      }
    }
    return map;
  }

  /**
   * Soft-delete the branch's operational `BranchLabPanel` copies (Lab Panel List)
   * whose `sourceLabPanelId` points at a Branch Master Data panel that was just
   * soft-deleted as an orphan (its tenant source is gone) — cascading to their
   * `BranchLabPanelTest` join rows. Scoped to the branch's default (Walk-in) panel
   * list only, matching `BranchLabPanelService.syncFromMasterData`'s own scope,
   * and excludes user duplicates (`isDuplicate: true`), already independently
   * decoupled. Promotes a remaining active sibling (same `sourceLabPanelId`) to
   * default when the deleted copy held that spot, mirroring
   * `BranchLabPanelService.remove()`. Runs inside the caller's tx; no-op if the
   * branch has never imported into its Lab Panel List. Underlying member
   * `BranchLabTest` rows are left untouched (out of scope, same as `remove()`).
   */
  private async cascadeDeleteBranchLabPanelCopies(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    orphanSourceIds: string[],
    now: Date,
  ): Promise<void> {
    const walkInPanel = await tx.branchLabPanelList.findFirst({
      where: { tenantId, branchId, isDefault: true, deletedAt: null },
      select: { id: true },
    });
    if (!walkInPanel) {
      return;
    }
    const copies = await tx.branchLabPanel.findMany({
      where: {
        tenantId,
        branchId,
        listId: walkInPanel.id,
        deletedAt: null,
        isDuplicate: false,
        sourceLabPanelId: { in: orphanSourceIds },
      },
      select: { id: true, isDefault: true, sourceLabPanelId: true },
    });
    for (const copy of copies) {
      await tx.branchLabPanelTest.updateMany({
        where: { branchLabPanelId: copy.id, tenantId, deletedAt: null },
        data: { deletedAt: now },
      });
      await tx.branchLabPanel.update({
        where: { id: copy.id },
        data: { deletedAt: now },
      });
      if (copy.isDefault && copy.sourceLabPanelId) {
        const sibling = await tx.branchLabPanel.findFirst({
          where: {
            tenantId,
            branchId,
            sourceLabPanelId: copy.sourceLabPanelId,
            deletedAt: null,
          },
          orderBy: { createdAt: 'asc' },
        });
        if (sibling) {
          await tx.branchLabPanel.update({
            where: { id: sibling.id },
            data: { isDefault: true },
          });
        }
      }
    }
  }

  /**
   * Push Branch Master Data panels' TAT into their operational `BranchLabPanel`
   * copies — the rows the Create-Order Diagnostic Items table (`/branch-lab-panels/
   * options`) and the TAT engine read. Mirrors `LabTestService.
   * propagateTatToBranchLabTestCopies`: every list of the branch, user duplicates
   * excluded, and a copy only takes the new TAT when {@link shouldInheritTat}
   * says it wasn't customised at branch level. Runs inside the caller's tx.
   * @param changes each branch master panel's TAT before/after the write
   */
  private async propagateTatToBranchLabPanelCopies(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    changes: { branchPanelId: string; prev: TatConfig; next: TatConfig }[],
  ): Promise<void> {
    if (changes.length === 0) {
      return;
    }
    const copies = await tx.branchLabPanel.findMany({
      where: {
        tenantId,
        branchId,
        deletedAt: null,
        isDuplicate: false,
        sourceLabPanelId: { in: changes.map((c) => c.branchPanelId) },
      },
      select: { id: true, sourceLabPanelId: true, ...TAT_SELECT },
    });
    for (const { branchPanelId, prev, next } of changes) {
      const ids = copies
        .filter(
          (c) =>
            c.sourceLabPanelId === branchPanelId &&
            shouldInheritTat(pickTat(c), prev, next),
        )
        .map((c) => c.id);
      if (ids.length) {
        await tx.branchLabPanel.updateMany({
          where: { id: { in: ids } },
          data: next,
        });
      }
    }
  }

  /**
   * Fetch one active SITE_ADMIN template lab panel (core row only).
   * @throws LabPanelNotFoundException if missing/soft-deleted/not a template
   */
  private async findCoreTemplateById(panelId: string): Promise<LabPanel> {
    const panel = await this.prisma.labPanel.findFirst({
      where: { id: panelId, source: DataSource.SITE_ADMIN, deletedAt: null },
    });
    if (!panel) {
      throw new LabPanelNotFoundException(panelId);
    }
    return panel;
  }

  /**
   * Validate that every `labTestId` references an active SITE_ADMIN template lab
   * test, with no duplicates within the panel (template equivalent of
   * `assertTestRefs`, which is scoped to a tenant master data).
   * @throws ValidationException on duplicate test references
   * @throws LabPanelTestNotFoundException on missing/non-template test references
   */
  private async assertTemplateTestRefs(
    tests: LabPanelTestDto[],
  ): Promise<void> {
    if (!tests.length) {
      return;
    }
    const ids = tests.map((t) => t.labTestId);
    const unique = new Set(ids);
    if (unique.size !== ids.length) {
      throw new ValidationException('Duplicate test references in panel');
    }
    const found = await this.prisma.labTest.findMany({
      where: {
        id: { in: [...unique] },
        source: DataSource.SITE_ADMIN,
        deletedAt: null,
      },
      select: { id: true, discountCapPct: true },
    });
    if (found.length !== unique.size) {
      const foundIds = new Set(found.map((t) => t.id));
      const missing = [...unique].filter((id) => !foundIds.has(id));
      throw new LabPanelTestNotFoundException(missing);
    }
    const capById = new Map(found.map((t) => [t.id, t.discountCapPct]));
    for (const test of tests) {
      if (test.discountPercent == null) continue;
      const cap = capById.get(test.labTestId) ?? 0;
      if (test.discountPercent > cap) {
        throw new ValidationException(
          `discountPercent (${test.discountPercent}) exceeds this test's discount cap (${cap})`,
        );
      }
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────

  /**
   * Project a page of panels into listing rows: the full panel enriched with its
   * `category`/`department` objects plus the count of included tests. Classification
   * refs and counts are batched over the page's ids (no N+1).
   */
  private async projectListRows(
    tenantId: string,
    panels: LabPanel[],
  ): Promise<LabPanelListRow[]> {
    if (panels.length === 0) {
      return [];
    }
    const [withRefs, testCounts] = await Promise.all([
      this.attachRefs(tenantId, panels),
      this.countTestsByPanel(
        tenantId,
        panels.map((p) => p.id),
      ),
    ]);
    return withRefs.map((p) => ({
      ...p,
      testsCount: testCounts.get(p.id) ?? 0,
    }));
  }

  /**
   * Fetch one active lab panel (core row only) scoped to its tenant + master data.
   * @throws LabPanelNotFoundException if missing/soft-deleted/other master data
   */
  private async findCoreById(
    panelId: string,
    masterDataId: string,
    tenantId: string,
  ): Promise<LabPanel> {
    const panel = await this.prisma.labPanel.findFirst({
      where: { id: panelId, masterDataId, tenantId, deletedAt: null },
    });
    if (!panel) {
      throw new LabPanelNotFoundException(panelId);
    }
    return panel;
  }

  /**
   * Insert a panel's included-test rows (no-op for an empty/absent list).
   * `tenantId` / `branchId` are NULL when the parent panel is a SITE_ADMIN template.
   */
  private async createTests(
    tx: Prisma.TransactionClient,
    tenantId: string | null,
    branchId: string | null,
    labPanelId: string,
    tests: LabPanelTestDto[],
  ): Promise<void> {
    if (!tests.length) {
      return;
    }
    await tx.labPanelTest.createMany({
      data: tests.map((t) => ({ ...t, tenantId, branchId, labPanelId })),
    });
  }

  /** A shallow copy of a row with the re-derived meta keys removed (for cloning). */
  private stripMeta(row: Record<string, unknown>): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...row };
    for (const key of PANEL_META_KEYS) {
      delete copy[key];
    }
    return copy;
  }

  /**
   * Build the scalar UPDATE payload for syncing a Tenant Master Data panel onto an
   * existing Branch Master Data copy. Starts from `stripMeta` and — unless
   * `overrideBranchEditable` — also drops {@link BRANCH_EDITABLE_PANEL_KEYS}
   * (empty today: panels are fully business-owned, so this always returns the full
   * scalar set). Mirrors `LabTestService.buildBranchSyncData` so the test and
   * panel sync paths stay symmetric.
   * @param src the tenant (source) lab panel row
   * @param overrideBranchEditable when true, branch-editable columns are also overwritten
   */
  private buildBranchSyncData(
    src: LabPanel,
    overrideBranchEditable: boolean,
  ): Record<string, unknown> {
    const data = this.stripMeta(src);
    if (!overrideBranchEditable) {
      for (const key of BRANCH_EDITABLE_PANEL_KEYS) {
        delete data[key];
      }
    }
    return data;
  }

  /**
   * Validate that every `labTestId` references an active lab test in the same
   * master data, that there are no duplicates within the panel, and that each
   * test's `discountPercent` (if set) doesn't exceed that test's own
   * `discountCapPct`.
   * @throws ValidationException on duplicate test references or a discount
   *   exceeding its test's cap
   * @throws LabPanelTestNotFoundException on missing/foreign test references
   */
  private async assertTestRefs(
    masterDataId: string,
    tenantId: string,
    tests: LabPanelTestDto[],
  ): Promise<void> {
    if (!tests.length) {
      return;
    }
    const ids = tests.map((t) => t.labTestId);
    const unique = new Set(ids);
    if (unique.size !== ids.length) {
      throw new ValidationException('Duplicate test references in panel');
    }
    const found = await this.prisma.labTest.findMany({
      where: {
        id: { in: [...unique] },
        masterDataId,
        tenantId,
        deletedAt: null,
      },
      select: { id: true, discountCapPct: true },
    });
    if (found.length !== unique.size) {
      const foundIds = new Set(found.map((t) => t.id));
      const missing = [...unique].filter((id) => !foundIds.has(id));
      throw new LabPanelTestNotFoundException(missing);
    }
    const capById = new Map(found.map((t) => [t.id, t.discountCapPct]));
    for (const test of tests) {
      if (test.discountPercent == null) continue;
      const cap = capById.get(test.labTestId) ?? 0;
      if (test.discountPercent > cap) {
        throw new ValidationException(
          `discountPercent (${test.discountPercent}) exceeds this test's discount cap (${cap})`,
        );
      }
    }
  }

  /**
   * Enrich a page of panels with their resolved `category`/`department` objects
   * (`{ id, name }` or `null`). Batches the category + department lookups over the
   * page's ids (no N+1) and maps each panel to a `LabPanelWithRefs`.
   */
  private async attachRefs(
    tenantId: string,
    panels: LabPanel[],
  ): Promise<LabPanelWithRefs[]> {
    if (panels.length === 0) {
      return [];
    }
    const [cats, depts] = await Promise.all([
      this.resolveRefs(
        'category',
        tenantId,
        panels.map((p) => p.categoryId),
      ),
      this.resolveRefs(
        'department',
        tenantId,
        panels.map((p) => p.departmentId),
      ),
    ]);
    return panels.map((p) => ({
      ...p,
      category: this.refOf(cats, p.categoryId),
      department: this.refOf(depts, p.departmentId),
    }));
  }

  /**
   * Resolve a set of classification ids to an `id → { id, name }` map
   * (tenant-scoped). Used to embed category/department objects into panel reads.
   */
  private async resolveRefs(
    model: 'category' | 'department',
    tenantId: string,
    idsRaw: (string | null)[],
  ): Promise<Map<string, ClassificationRef>> {
    const ids = [...new Set(idsRaw.filter((x): x is string => Boolean(x)))];
    const map = new Map<string, ClassificationRef>();
    if (ids.length === 0) {
      return map;
    }
    const where = { id: { in: ids }, tenantId };
    const select = { id: true, name: true };
    const rows =
      model === 'category'
        ? await this.prisma.category.findMany({ where, select })
        : await this.prisma.department.findMany({ where, select });
    for (const r of rows) {
      map.set(r.id, { id: r.id, name: r.name });
    }
    return map;
  }

  /** Look up a resolved classification ref by (possibly null) id. */
  private refOf(
    map: Map<string, ClassificationRef>,
    id: string | null,
  ): ClassificationRef | null {
    return id ? (map.get(id) ?? null) : null;
  }

  /**
   * Enrich a panel's included-test rows with their referenced `LabTest`'s
   * display/pricing details (batched, no N+1). `labTestId` is a logical
   * reference (no Prisma relation), so a test that no longer resolves (e.g.
   * hard-deleted) falls back to `null` fields rather than dropping the row —
   * the panel composition itself is preserved even if a referenced test is
   * gone.
   */
  private async attachTestDetails(
    tenantId: string | null,
    tests: LabPanelTest[],
  ): Promise<LabPanelTestWithDetails[]> {
    if (tests.length === 0) {
      return [];
    }
    const ids = [...new Set(tests.map((t) => t.labTestId))];
    const [labTests, samples] = await Promise.all([
      this.prisma.labTest.findMany({
        where: { id: { in: ids }, tenantId },
        select: {
          id: true,
          testName: true,
          testCode: true,
          priceMsrp: true,
          priceOriginal: true,
          priceMinimum: true,
          priceMaximum: true,
          discountCapPct: true,
          isActive: true,
          deletedAt: true,
        },
      }),
      // `LabTestSample` has no Prisma relation back to `LabTest` (logical ref
      // only, same as `LabPanelTest.labTestId`) — resolved as a second batched
      // query, preferring each test's default sample when it has one.
      this.prisma.labTestSample.findMany({
        where: { labTestId: { in: ids }, tenantId, deletedAt: null },
        orderBy: { isDefault: 'desc' },
        select: { labTestId: true, sampleType: true },
      }),
    ]);
    const testMap = new Map(labTests.map((r) => [r.id, r]));
    const sampleMap = new Map<string, string | null>();
    for (const s of samples) {
      if (!sampleMap.has(s.labTestId)) {
        sampleMap.set(s.labTestId, s.sampleType);
      }
    }
    return tests.map((t) => {
      const src = testMap.get(t.labTestId);
      return {
        ...t,
        testName: src?.testName ?? null,
        testCode: src?.testCode ?? null,
        sampleType: sampleMap.get(t.labTestId) ?? null,
        priceMsrp: src?.priceMsrp ?? null,
        priceOriginal: src?.priceOriginal ?? null,
        priceMinimum: src?.priceMinimum ?? null,
        priceMaximum: src?.priceMaximum ?? null,
        discountCapPct: src?.discountCapPct ?? null,
        isActive: src?.isActive ?? null,
        // "Disabled" when the member test is inactive, soft-deleted, or missing.
        isDisabled: !src || src.isActive === false || src.deletedAt !== null,
      };
    });
  }

  /**
   * Count active included tests per panel, keyed by `labPanelId`. `tenantId` is
   * NULL when counting tests of SITE_ADMIN template panels.
   */
  private async countTestsByPanel(
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (ids.length === 0) {
      return map;
    }
    const grouped = await this.prisma.labPanelTest.groupBy({
      by: ['labPanelId'],
      where: { labPanelId: { in: ids }, tenantId, deletedAt: null },
      _count: { _all: true },
    });
    for (const g of grouped) {
      map.set(g.labPanelId, g._count._all);
    }
    return map;
  }

  /** Strip undefined keys from one item's changes, yielding a Prisma update. */
  private pickDefined(
    changes: Omit<BulkEditLabPanelItemDto, 'labPanelId'>,
  ): Prisma.LabPanelUpdateInput {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changes)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  }

  /** Validate cross-field invariants that class-validator can't express per-field. */
  private assertCoreInvariants(c: PanelInvariants): void {
    if (c.priceMaximum > c.priceMsrp) {
      throw new ValidationException('priceMaximum must be ≤ priceMsrp', {
        priceMaximum: String(c.priceMaximum),
        priceMsrp: String(c.priceMsrp),
      });
    }
    if (c.priceMinimum > c.priceMaximum) {
      throw new ValidationException('priceMinimum must be ≤ priceMaximum', {
        priceMinimum: String(c.priceMinimum),
        priceMaximum: String(c.priceMaximum),
      });
    }
    if (c.maxTestsRemovable > 0 && !c.isAllowPartialBilling) {
      throw new ValidationException(
        'maxTestsRemovable can only be set when isAllowPartialBilling is true',
        { maxTestsRemovable: String(c.maxTestsRemovable) },
      );
    }
    if (c.maxTestsRemovable > c.testsCount) {
      throw new ValidationException(
        'maxTestsRemovable cannot exceed the number of tests in the panel',
        {
          maxTestsRemovable: String(c.maxTestsRemovable),
          testsCount: String(c.testsCount),
        },
      );
    }
  }

  /**
   * Map a Prisma unique-constraint violation (P2002) to the matching typed 409.
   * The violated index name arrives in `error.meta.target`.
   */
  private rethrowConflict(
    e: unknown,
    panelName: string,
    panelCode: string,
  ): void {
    if (
      !(e instanceof Prisma.PrismaClientKnownRequestError) ||
      e.code !== 'P2002'
    ) {
      return;
    }
    const rawTarget = (e.meta as { target?: unknown } | undefined)?.target;
    const target = Array.isArray(rawTarget)
      ? rawTarget.join(',')
      : typeof rawTarget === 'string'
        ? rawTarget
        : '';
    if (target.includes('panel_code')) {
      throw new LabPanelCodeConflictException(panelCode);
    }
    throw new LabPanelNameConflictException(panelName);
  }
}
