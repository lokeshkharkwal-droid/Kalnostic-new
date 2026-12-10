import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  AbnormalFlag,
  LabPanel,
  LabTest,
  MasterData,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { NotFoundException } from '../../common/exceptions/kaltros.exception';
import { BranchService } from '../branch/branch.service';
import { CreateMasterDataDto } from './dto/create-master-data.dto';
import { UpdateMasterDataDto } from './dto/update-master-data.dto';
import {
  BranchAlreadyHasMasterDataException,
  CannotDeleteMainBranchMasterDataException,
  MasterDataNameConflictException,
  MasterDataNotFoundException,
  MasterDataNotMappedToBranchException,
} from './exceptions/master-data.exceptions';

/** Payload of the `branch.created` event emitted by BranchService. */
interface BranchCreatedEvent {
  tenantId: string;
  branchId: string;
  branchName: string;
}

/** Fixed name of the tenant-level Tenant Master Data singleton. */
export const TENANT_MASTER_DATA_NAME = 'Tenant Master Data';

/** A {@link LabTest} row enriched with its resolved classification names, as
 * returned by {@link MasterDataService.getImportableLabTests}. */
export type ImportableLabTestRow = LabTest & {
  departmentName: string | null;
  categoryName: string | null;
  subCategoryName: string | null;
};

/** A {@link LabPanel} row enriched with its resolved classification names, as
 * returned by {@link MasterDataService.getImportableLabPanels}. Panels have no
 * sub-category (unlike LabTest). */
export type ImportableLabPanelRow = LabPanel & {
  departmentName: string | null;
  categoryName: string | null;
};

/**
 * Master-data management. Tenant-scoped + branch-level (CLAUDE.md §4.6). Every
 * query carries `tenantId` (defence in depth on top of RLS, §4.3) and filters
 * soft-deleted rows. A non-main branch may hold several master data; the main
 * branch is capped at its single auto-created default. Lab tests inside a master
 * data are owned by the lab-test module (`LabTest` + children).
 */
@Injectable()
export class MasterDataService {
  private readonly logger = new Logger(MasterDataService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly branchService: BranchService,
  ) {}

  /**
   * React to a branch being created by auto-provisioning that branch's default
   * master data (named after the branch). Idempotent — does nothing if the
   * branch already has an active master data — so a redelivered event is a safe
   * no-op. Runs outside a request, so all work goes through `withTenant` to set
   * the RLS tenant context. Errors are logged and swallowed: a failed
   * auto-provision must never fail the (already-committed) branch creation.
   * @param payload the `branch.created` event
   */
  @OnEvent('branch.created')
  async handleBranchCreated(payload: BranchCreatedEvent): Promise<void> {
    try {
      await this.createDefaultForBranch(
        payload.tenantId,
        payload.branchId,
        payload.branchName,
      );
    } catch (e) {
      this.logger.error(
        `Failed to auto-create master data for branch ${payload.branchId}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  /**
   * Create the default master data for a branch if it has none. Used by the
   * `branch.created` handler. Idempotent via an existence check in the same
   * transaction.
   * @param tenantId owning tenant
   * @param branchId the branch to provision
   * @param branchName seeds the master data's name
   * @returns the created master data, or null if one already existed
   */
  async createDefaultForBranch(
    tenantId: string,
    branchId: string,
    branchName: string,
  ): Promise<MasterData | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const existing = await tx.masterData.count({
        where: { tenantId, branchId, deletedAt: null },
      });
      if (existing > 0) {
        return null;
      }
      return tx.masterData.create({
        data: { tenantId, branchId, name: branchName, description: null },
      });
    });
  }

  /**
   * Manually create a master data for a branch. The branch is validated to
   * belong to the caller's tenant (CLAUDE.md §4.7). A branch maps to **exactly
   * one** master data (1:1), so creation is rejected when the branch already has
   * an active one — in practice each branch is auto-provisioned its single master
   * data on `branch.created`, making this a fallback for branches that somehow
   * lack one.
   * @param tenantId owning tenant
   * @param dto validated payload (branchId, name, optional description)
   * @returns the created master data
   * @throws BranchNotFoundException if the branch is missing/other tenant
   * @throws BranchAlreadyHasMasterDataException if the branch already has one
   * @throws MasterDataNameConflictException if the name is taken on this branch
   */
  async create(
    tenantId: string,
    dto: CreateMasterDataDto,
  ): Promise<MasterData> {
    // Validate the client-supplied branch belongs to this tenant (§4.7).
    await this.branchService.findById(dto.branchId, tenantId);

    // Enforce the 1:1 branch ↔ master data relationship (defence in depth on top
    // of the partial-unique index `master_data_branch_active_unique`).
    const existing = await this.prisma.masterData.count({
      where: { tenantId, branchId: dto.branchId, deletedAt: null },
    });
    if (existing > 0) {
      throw new BranchAlreadyHasMasterDataException(dto.branchId);
    }

    try {
      return await this.prisma.masterData.create({
        data: {
          tenantId,
          branchId: dto.branchId,
          name: dto.name,
          description: dto.description ?? null,
        },
      });
    } catch (e) {
      if (this.isUniqueViolation(e)) {
        throw new MasterDataNameConflictException(dto.name);
      }
      throw e;
    }
  }

  /**
   * Fetch one active master data scoped to its tenant.
   * @param id master data id
   * @param tenantId tenant scope
   * @throws MasterDataNotFoundException if missing or soft-deleted
   */
  async findById(id: string, tenantId: string): Promise<MasterData> {
    const masterData = await this.prisma.masterData.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!masterData) {
      throw new MasterDataNotFoundException(id);
    }
    return masterData;
  }

  /**
   * Resolve the single active master data mapped to a branch (the 1:1 pointer).
   * The branch is validated to belong to the caller's tenant first (§4.7) so a
   * client-supplied branch id can never leak another tenant's data.
   * @param branchId the branch whose master data to resolve
   * @param tenantId tenant scope
   * @throws BranchNotFoundException if the branch is missing/other tenant
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   */
  async findByBranch(branchId: string, tenantId: string): Promise<MasterData> {
    await this.branchService.findById(branchId, tenantId);
    const masterData = await this.prisma.masterData.findFirst({
      where: { branchId, tenantId, deletedAt: null },
    });
    if (!masterData) {
      throw new MasterDataNotMappedToBranchException(branchId);
    }
    return masterData;
  }

  /**
   * Resolve (creating on first access) the tenant-level **Tenant Master Data**
   * singleton — the one master data with no branch (`branchId = NULL`), always
   * named "Tenant Master Data". This is the destination for Site Admin imports
   * and the source for the Tenant→Branch sync. Enforced unique per tenant by the
   * partial index `master_data_tenant_singleton_active_unique`.
   * @param tenantId tenant scope
   */
  async getOrCreateTenantMasterData(tenantId: string): Promise<MasterData> {
    const existing = await this.prisma.masterData.findFirst({
      where: { tenantId, branchId: null, deletedAt: null },
    });
    if (existing) {
      return existing;
    }
    try {
      return await this.prisma.masterData.create({
        data: {
          tenantId,
          branchId: null,
          name: TENANT_MASTER_DATA_NAME,
          description: null,
        },
      });
    } catch (e) {
      // A concurrent request may have created it first — re-read and return.
      if (this.isUniqueViolation(e)) {
        const created = await this.prisma.masterData.findFirst({
          where: { tenantId, branchId: null, deletedAt: null },
        });
        if (created) {
          return created;
        }
      }
      throw e;
    }
  }

  /**
   * Resolve (creating on first access) a branch's single **Branch Master Data**.
   * Reuses `findByBranch`, falling back to auto-provisioning so a branch that
   * predates auto-creation still gets one. Validates the branch belongs to the
   * tenant first (§4.7).
   * @param tenantId tenant scope
   * @param branchId the branch whose master data to resolve
   */
  async getOrCreateBranchMasterData(
    tenantId: string,
    branchId: string,
  ): Promise<MasterData> {
    const branch = await this.branchService.findById(branchId, tenantId);
    const existing = await this.prisma.masterData.findFirst({
      where: { branchId, tenantId, deletedAt: null },
    });
    if (existing) {
      return existing;
    }
    const created = await this.createDefaultForBranch(
      tenantId,
      branchId,
      branch.name,
    );
    // `createDefaultForBranch` returns null only if one already existed (race);
    // re-resolve in that case.
    return created ?? this.findByBranch(branchId, tenantId);
  }

  /**
   * The branch's Master Data, or `null` if the branch has never had one (never
   * imported). Unlike `getOrCreateBranchMasterData` this NEVER creates — used by
   * the Tenant → all-branches propagation so it touches only branches that
   * already hold copies, and does not materialise empty branch master data.
   * @param tenantId tenant scope
   * @param branchId the branch whose master data to resolve
   */
  async findBranchMasterData(
    tenantId: string,
    branchId: string,
  ): Promise<MasterData | null> {
    return this.prisma.masterData.findFirst({
      where: { branchId, tenantId, deletedAt: null },
    });
  }

  /**
   * Import source: the active lab tests of the master data mapped to `branchId`.
   * Resolves the branch's master data (1:1), then returns its lab tests paginated
   * so the frontend can present them for selection. Read-only — the actual import
   * into a branch's list is a client-side action.
   * @param branchId active branch (from the JWT, supplied by the client)
   * @param tenantId tenant scope
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @param search optional case-insensitive match on `testName`/`testCode`
   * @param classificationFilters optional case-insensitive match on the test's
   *   department/category/sub-category name (each independent — all given
   *   filters must match, AND'd with `search`)
   * @param excludeListId when given, tests already present in this
   *   `BranchLabTestList` (matched via `BranchLabTest.sourceLabTestId`) are
   *   excluded server-side — the "Available to Add" / "Already in this list"
   *   split then needs no client-side dedup and no full up-front fetch of the
   *   existing list to stay correct, so that side can go back to plain
   *   lazy/scroll-triggered pagination.
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   */
  /**
   * Build the `LabTest` `where` clause shared by {@link getImportableLabTests}
   * (paginated listing) and `BranchLabTestService.importFromMasterDataByFilter`
   * (bulk "select all" import) — both must match the identical set of rows, so
   * the filter logic lives in exactly one place.
   */
  async buildImportableLabTestWhere(
    masterDataId: string,
    tenantId: string,
    search?: string,
    classificationFilters: {
      department?: string;
      category?: string;
      subCategory?: string;
    } = {},
    excludeListIds?: string[],
  ): Promise<Prisma.LabTestWhereInput> {
    const where: Prisma.LabTestWhereInput = {
      masterDataId,
      tenantId,
      deletedAt: null,
    };
    // Exclude a source lab test only when it is already present in EVERY list in
    // `excludeListIds` (union availability): with one list this is the single-list
    // "not already in this list" behaviour; with several it keeps a source visible
    // as long as it is missing from at least one selected list (importing then
    // tops up only the lists that lack it — the per-list copies are separate rows).
    const lists = [...new Set((excludeListIds ?? []).filter(Boolean))];
    if (lists.length > 0) {
      const existing = await this.prisma.branchLabTest.findMany({
        where: {
          tenantId,
          listId: { in: lists },
          deletedAt: null,
          sourceLabTestId: { not: null },
        },
        select: { sourceLabTestId: true, listId: true },
      });
      const coverage = new Map<string, Set<string>>();
      for (const r of existing) {
        if (!r.sourceLabTestId || !r.listId) continue;
        const set = coverage.get(r.sourceLabTestId) ?? new Set<string>();
        set.add(r.listId);
        coverage.set(r.sourceLabTestId, set);
      }
      const fullyCovered = [...coverage.entries()]
        .filter(([, listSet]) => listSet.size >= lists.length)
        .map(([sourceId]) => sourceId);
      if (fullyCovered.length > 0) {
        where.id = { notIn: fullyCovered };
      }
    }
    const term = search?.trim();
    if (term) {
      where.OR = [
        { testName: { contains: term, mode: 'insensitive' } },
        { testCode: { contains: term, mode: 'insensitive' } },
      ];
    }
    const dept = classificationFilters.department?.trim();
    if (dept) {
      where.department = { name: { contains: dept, mode: 'insensitive' } };
    }
    const cat = classificationFilters.category?.trim();
    if (cat) {
      where.category = { name: { contains: cat, mode: 'insensitive' } };
    }
    const subCat = classificationFilters.subCategory?.trim();
    if (subCat) {
      where.subCategory = { name: { contains: subCat, mode: 'insensitive' } };
    }
    return where;
  }

  async getImportableLabTests(
    branchId: string,
    tenantId: string,
    page = 1,
    limit = 20,
    search?: string,
    classificationFilters: {
      department?: string;
      category?: string;
      subCategory?: string;
    } = {},
    excludeListIds?: string[],
  ): Promise<PaginatedResult<ImportableLabTestRow>> {
    const masterData = await this.findByBranch(branchId, tenantId);
    const where = await this.buildImportableLabTestWhere(
      masterData.id,
      tenantId,
      search,
      classificationFilters,
      excludeListIds,
    );
    const data = await this.prisma.labTest.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { testName: 'asc' },
    });
    const total = await this.prisma.labTest.count({ where });
    const [deptNames, catNames, subCatNames] = await Promise.all([
      this.resolveClassificationNames(
        'department',
        tenantId,
        data.map((t) => t.departmentId),
      ),
      this.resolveClassificationNames(
        'category',
        tenantId,
        data.map((t) => t.categoryId),
      ),
      this.resolveClassificationNames(
        'subCategory',
        tenantId,
        data.map((t) => t.subCategoryId),
      ),
    ]);
    const enriched: ImportableLabTestRow[] = data.map((t) => ({
      ...t,
      departmentName: this.nameOfClassification(deptNames, t.departmentId),
      categoryName: this.nameOfClassification(catNames, t.categoryId),
      subCategoryName: this.nameOfClassification(subCatNames, t.subCategoryId),
    }));
    return { data: enriched, total, page, limit };
  }

  /**
   * Resolve a set of classification ids to a `id → name` map (tenant-scoped).
   * Mirrors `BranchLabTestService`'s private helper of the same shape — used
   * to denormalise department/category/sub-category names into import rows.
   */
  private async resolveClassificationNames(
    model: 'department' | 'category' | 'subCategory',
    tenantId: string,
    idsRaw: (string | null)[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(idsRaw.filter((x): x is string => Boolean(x)))];
    const map = new Map<string, string>();
    if (ids.length === 0) {
      return map;
    }
    const where = { id: { in: ids }, tenantId };
    const select = { id: true, name: true };
    const rows =
      model === 'department'
        ? await this.prisma.department.findMany({ where, select })
        : model === 'category'
          ? await this.prisma.category.findMany({ where, select })
          : await this.prisma.subCategory.findMany({ where, select });
    for (const r of rows) {
      map.set(r.id, r.name);
    }
    return map;
  }

  /** Look up a resolved classification name by (possibly null) id. */
  private nameOfClassification(
    map: Map<string, string>,
    id: string | null,
  ): string | null {
    return id ? (map.get(id) ?? null) : null;
  }

  /**
   * Import source: the active lab panels of the master data mapped to `branchId`.
   * Resolves the branch's master data (1:1), then returns its lab panels paginated
   * for selection. Read-only, mirroring {@link getImportableLabTests}.
   * @param branchId active branch (from the JWT, supplied by the client)
   * @param tenantId tenant scope
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @param search optional case-insensitive match on `panelName`/`panelCode`
   * @param classificationFilters optional case-insensitive match on the panel's
   *   department/category name (each independent — all given filters must
   *   match, AND'd with `search`). Panels have no sub-category.
   * @param excludeListId when given, panels already present in this
   *   `BranchLabPanelList` (matched via `BranchLabPanel.sourceLabPanelId`) are
   *   excluded server-side.
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   */
  /**
   * Build the `LabPanel` `where` clause shared by {@link getImportableLabPanels}
   * (paginated listing) and `BranchLabPanelService.importFromMasterDataByFilter`
   * (bulk "select all" import) — both must match the identical set of rows, so
   * the filter logic lives in exactly one place.
   */
  async buildImportableLabPanelWhere(
    masterDataId: string,
    tenantId: string,
    search?: string,
    classificationFilters: { department?: string; category?: string } = {},
    excludeListIds?: string[],
  ): Promise<Prisma.LabPanelWhereInput> {
    const where: Prisma.LabPanelWhereInput = {
      masterDataId,
      tenantId,
      deletedAt: null,
    };
    // Union availability across the given panel lists — see
    // {@link buildImportableLabTestWhere} for the semantics (a panel stays visible
    // while it is missing from at least one selected list).
    const lists = [...new Set((excludeListIds ?? []).filter(Boolean))];
    if (lists.length > 0) {
      const existing = await this.prisma.branchLabPanel.findMany({
        where: {
          tenantId,
          listId: { in: lists },
          deletedAt: null,
          sourceLabPanelId: { not: null },
        },
        select: { sourceLabPanelId: true, listId: true },
      });
      const coverage = new Map<string, Set<string>>();
      for (const r of existing) {
        if (!r.sourceLabPanelId || !r.listId) continue;
        const set = coverage.get(r.sourceLabPanelId) ?? new Set<string>();
        set.add(r.listId);
        coverage.set(r.sourceLabPanelId, set);
      }
      const fullyCovered = [...coverage.entries()]
        .filter(([, listSet]) => listSet.size >= lists.length)
        .map(([sourceId]) => sourceId);
      if (fullyCovered.length > 0) {
        where.id = { notIn: fullyCovered };
      }
    }
    const term = search?.trim();
    if (term) {
      where.OR = [
        { panelName: { contains: term, mode: 'insensitive' } },
        { panelCode: { contains: term, mode: 'insensitive' } },
      ];
    }
    // LabPanel's departmentId/categoryId are logical refs only (no Prisma
    // relation, unlike LabTest) — resolve matching ids first, then filter on
    // the plain id column.
    const dept = classificationFilters.department?.trim();
    if (dept) {
      const rows = await this.prisma.department.findMany({
        where: { tenantId, name: { contains: dept, mode: 'insensitive' } },
        select: { id: true },
      });
      where.departmentId = { in: rows.map((r) => r.id) };
    }
    const cat = classificationFilters.category?.trim();
    if (cat) {
      const rows = await this.prisma.category.findMany({
        where: { tenantId, name: { contains: cat, mode: 'insensitive' } },
        select: { id: true },
      });
      where.categoryId = { in: rows.map((r) => r.id) };
    }
    return where;
  }

  async getImportableLabPanels(
    branchId: string,
    tenantId: string,
    page = 1,
    limit = 20,
    search?: string,
    classificationFilters: { department?: string; category?: string } = {},
    excludeListIds?: string[],
  ): Promise<PaginatedResult<ImportableLabPanelRow>> {
    const masterData = await this.findByBranch(branchId, tenantId);
    const where = await this.buildImportableLabPanelWhere(
      masterData.id,
      tenantId,
      search,
      classificationFilters,
      excludeListIds,
    );
    const data = await this.prisma.labPanel.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { panelName: 'asc' },
    });
    const total = await this.prisma.labPanel.count({ where });
    const [deptNames, catNames] = await Promise.all([
      this.resolveClassificationNames(
        'department',
        tenantId,
        data.map((p) => p.departmentId),
      ),
      this.resolveClassificationNames(
        'category',
        tenantId,
        data.map((p) => p.categoryId),
      ),
    ]);
    const enriched: ImportableLabPanelRow[] = data.map((p) => ({
      ...p,
      departmentName: this.nameOfClassification(deptNames, p.departmentId),
      categoryName: this.nameOfClassification(catNames, p.categoryId),
    }));
    return { data: enriched, total, page, limit };
  }

  /**
   * List active master data for a tenant (offset pagination). Also feeds the
   * "copy data from" dropdown when seeding a new master data's lab tests.
   * @param tenantId tenant scope
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @param filters optional case-insensitive name `search` and a `branchId`
   *   filter (read filter only — tenant scoping + RLS guard cross-tenant access)
   */
  async findAllForTenant(
    tenantId: string,
    page = 1,
    limit = 20,
    filters: { search?: string; branchId?: string } = {},
  ): Promise<PaginatedResult<MasterData>> {
    // Only per-branch master datas — the tenant-level Tenant Master Data
    // (branchId NULL) is fetched via its dedicated `getOrCreateTenantMasterData`
    // endpoint, so it never appears in the branch list / pricing-tab consumers.
    const where: Prisma.MasterDataWhereInput = {
      tenantId,
      branchId: { not: null },
      deletedAt: null,
    };
    const search = filters.search?.trim();
    if (search) {
      where.name = { contains: search, mode: 'insensitive' };
    }
    if (filters.branchId) {
      where.branchId = filters.branchId;
    }
    // Sequential (not array-`$transaction`) so each call flows through the RLS
    // extension and carries the tenant GUC when RLS is enabled.
    const data = await this.prisma.masterData.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    });
    const total = await this.prisma.masterData.count({ where });
    return { data, total, page, limit };
  }

  /**
   * Update a master data's name/description. `branchId` is immutable.
   * @param id master data id
   * @param tenantId tenant scope
   * @param dto partial update
   * @throws MasterDataNotFoundException if missing/soft-deleted
   * @throws MasterDataNameConflictException if the new name collides on this branch
   */
  async update(
    id: string,
    tenantId: string,
    dto: UpdateMasterDataDto,
  ): Promise<MasterData> {
    await this.findById(id, tenantId);
    const data: Prisma.MasterDataUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined)
      data.description = dto.description ?? null;
    try {
      return await this.prisma.masterData.update({ where: { id }, data });
    } catch (e) {
      if (this.isUniqueViolation(e)) {
        throw new MasterDataNameConflictException(dto.name ?? '');
      }
      throw e;
    }
  }

  /**
   * Soft-delete a master data and cascade soft-delete its active lab tests and
   * all of their children (samples, params, reference ranges/values) in one
   * transaction. Master data belonging to the tenant's main branch cannot be
   * deleted.
   * @param id master data id
   * @param tenantId tenant scope
   * @throws MasterDataNotFoundException if missing/soft-deleted
   * @throws CannotDeleteMainBranchMasterDataException if it belongs to the main branch
   */
  async remove(id: string, tenantId: string): Promise<MasterData> {
    const masterData = await this.findById(id, tenantId);
    if (
      masterData.branchId &&
      (await this.isMainBranch(tenantId, masterData.branchId))
    ) {
      throw new CannotDeleteMainBranchMasterDataException(id);
    }
    const now = new Date();
    return this.prisma.withTenant(tenantId, async (tx) => {
      const labTests = await tx.labTest.findMany({
        where: { masterDataId: id, tenantId, deletedAt: null },
        select: { id: true },
      });
      const labTestIds = labTests.map((t) => t.id);
      if (labTestIds.length) {
        const childWhere = {
          labTestId: { in: labTestIds },
          tenantId,
          deletedAt: null,
        };
        await tx.labTestReferenceRange.updateMany({
          where: childWhere,
          data: { deletedAt: now },
        });
        await tx.labTestReferenceValue.updateMany({
          where: childWhere,
          data: { deletedAt: now },
        });
        await tx.labTestResultParam.updateMany({
          where: childWhere,
          data: { deletedAt: now },
        });
        await tx.labTestSample.updateMany({
          where: childWhere,
          data: { deletedAt: now },
        });
        await tx.labTest.updateMany({
          where: { id: { in: labTestIds }, tenantId, deletedAt: null },
          data: { deletedAt: now },
        });
      }
      return tx.masterData.update({
        where: { id },
        data: { deletedAt: now },
      });
    });
  }

  /**
   * Whether `branchId` is the tenant's current main branch (reads the single
   * `TenantMainBranch` pointer).
   * @param tenantId tenant scope
   * @param branchId the branch to check
   */
  private async isMainBranch(
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const pointer = await this.prisma.tenantMainBranch.findUnique({
      where: { tenantId },
    });
    return pointer?.branchId === branchId;
  }

  /**
   * Narrow an unknown caught error to a Prisma unique-constraint violation
   * (P2002). Used to map the per-branch name index to a typed 409.
   * @param e the caught error
   */
  private isUniqueViolation(
    e: unknown,
  ): e is Prisma.PrismaClientKnownRequestError {
    return (
      e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
    );
  }

  /**
   * SiteAdmin maintenance: normalise the "Abnormal Flag Logic" of all of a
   * tenant's existing result parameters from `BOLD_AND_RED` ("Bold and Red") to
   * `BOLD_ONLY` ("Bold"). Parameters carrying any other style (`ITALIC`, …) are
   * left untouched, and no other parameter setting is changed. (Since Abnormal Flag
   * Logic v1.3 the style lives on the parameter, not on its reference ranges / values.)
   *
   * Runs inside {@link PrismaService.withTenant} so it works whether or not RLS is
   * enabled — the tenant GUC is set and every `where` stays tenant-scoped (defence
   * in depth, CLAUDE.md §4.3/§4.7). SITE_ADMIN template rows (`tenantId IS NULL`)
   * are platform content, not a tenant's master data, so they are out of scope.
   * Soft-deleted rows (`deletedAt`) are skipped.
   *
   * @param tenantId the tenant whose tests should be updated (from the query string)
   * @returns how many result parameters were updated
   * @throws NotFoundException if `tenantId` does not exist
   */
  async resetAbnormalFlagLogicToBold(tenantId: string): Promise<{
    parametersUpdated: number;
  }> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) {
      throw new NotFoundException('Tenant', tenantId);
    }

    const FROM = AbnormalFlag.BOLD_AND_RED;
    const TO = AbnormalFlag.BOLD_ONLY;

    return this.prisma.withTenant(tenantId, async (tx) => {
      const params = await tx.labTestResultParam.updateMany({
        where: { tenantId, abnormalFlagLogic: FROM, deletedAt: null },
        data: { abnormalFlagLogic: TO },
      });

      this.logger.log(
        `Reset Abnormal Flag Logic to BOLD_ONLY for tenant ${tenantId}: ` +
          `${params.count} result parameter(s)`,
      );

      return { parametersUpdated: params.count };
    });
  }
}
