import { Injectable, Logger } from '@nestjs/common';
import { DataSource, Prisma, RadiologyTest } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import {
  KaltrosException,
  ValidationException,
} from '../../common/exceptions/kaltros.exception';
import { MasterDataService } from '../master-data/master-data.service';
import { CreateRadiologyTestDto } from './dto/create-radiology-test.dto';
import { UpdateRadiologyTestDto } from './dto/update-radiology-test.dto';
import {
  BrowseRadiologyTestTemplatesDto,
  ListRadiologyTestsDto,
} from './dto/list-radiology-tests.dto';
import { ImportRadiologyTestTemplatesDto } from './dto/import-radiology-test-templates.dto';
import { SyncRadiologyTestTemplatesDto } from './dto/sync-radiology-test-templates.dto';
import {
  ImportableRadiologyTemplateRow,
  RadiologyTestCloneResult,
  RadiologyTestImportResult,
  RadiologyTestListRow,
  RadiologyTestListView,
  RadiologyTestSyncResult,
  RadiologyTestVersionEntry,
} from './entities/radiology-test.entity';
import {
  RadiologyTestCodeConflictException,
  RadiologyTestNameConflictException,
  RadiologyTestNotFoundException,
} from './exceptions/radiology-test.exceptions';

/**
 * Row keys that are re-derived (never copied) when cloning a radiology test.
 */
const META_KEYS = [
  'id',
  'tenantId',
  'branchId',
  'masterDataId',
  'source',
  'clonedFromId',
  'templateSyncedAt',
  'sourceMasterRadiologyTestId',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'versionHistory',
];

/**
 * Classification refs that are real FKs to tenant-scoped catalogue tables. A
 * SITE_ADMIN global template belongs to no tenant, so it cannot reference them —
 * they are forced NULL when creating/updating a template.
 */
const TEMPLATE_NULLED_REFS = {
  departmentId: null,
  categoryId: null,
  subCategoryId: null,
} as const;

/**
 * The `RadiologyTest` scalar columns a BRANCH may customise on its own Branch
 * Master Data copy — pricing overrides, TAT/schedule, report template, workflow,
 * and the CMS/outsource/bill-only flags. The master-data propagation
 * (`propagateTestToAllBranches`) PRESERVES these (keeps the branch's value) so a
 * Business Admin edit never clobbers a branch customisation; everything NOT
 * listed here is business-owned and always wins. `isActive` is intentionally
 * business-owned (not listed) — Business Admin controls activation. Mirrors
 * lab's `BRANCH_EDITABLE_TEST_KEYS`, intersected with the flat radiology columns
 * (RadiologyTest has no pdf/image settings, processing/approval/reporting
 * windows, or mandatory refs). Shared with `BranchRadiologyTestService`, which
 * preserves the same keys when refreshing the operational Radiology Test List.
 */
export const BRANCH_EDITABLE_RADIOLOGY_TEST_KEYS = [
  // (a) Branch Details
  'reportTemplateId',
  'approvalWorkflow',
  // (b) Pricing
  'priceMaximum',
  'priceMinimum',
  'priceOriginal',
  'emergencyPrice',
  'discountCapPct',
  'isAllowPriceOverride',
  'isAllowDiscounts',
  // (c) TAT
  'tatMinValue',
  'tatMinUnit',
  'tatMaxValue',
  'tatMaxUnit',
  // (d) Branch Schedule
  'scheduleDays',
  'scheduleFrom',
  'scheduleTo',
  // (e) Flags
  'isEnableCms',
  'isBillOnlyTest',
  'isOutsource',
] as const;

/**
 * Refreshes a branch's Radiology Test List rows (`BranchRadiologyTest`) from a
 * Branch Master Data radiology test that a Business Admin edit just propagated
 * into. Registered by `BranchRadiologyTestService` (which owns the list snapshot
 * logic and already depends on this service — a direct injection here would be
 * circular). Mirrors lab's `BranchListRefresher`.
 */
export type BranchRadiologyListRefresher = (params: {
  tenantId: string;
  branchId: string;
  /** The Branch Master Data test (already updated) whose list copies to refresh. */
  branchTestId: string;
  /** The Branch Master Data test as it was BEFORE this propagation. */
  prevCopy: RadiologyTest;
  actorId: string | null;
}) => Promise<number>;

/**
 * Radiology-test configuration management. Tenant-scoped + branch-level; every
 * test lives inside a master data (`masterDataId`) whose tenant/branch it
 * inherits. The radiology model is FLAT (no samples/result-params/reference
 * ranges), so this service mirrors `LabTestService` for the CRUD, SITE_ADMIN
 * template, clone, import and sync flows only. Prisma-direct; multi-step writes
 * run in `withTenant` transactions. Price ordering is validated here (defence in
 * front of the CHECK constraints in prisma/rls.sql).
 */
@Injectable()
export class RadiologyTestService {
  private readonly logger = new Logger(RadiologyTestService.name);
  private branchRadiologyListRefresher: BranchRadiologyListRefresher | null =
    null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly masterDataService: MasterDataService,
  ) {}

  /** Wire the Radiology Test List refresh step into the Tenant→Branch propagation. */
  registerBranchRadiologyListRefresher(
    refresher: BranchRadiologyListRefresher,
  ): void {
    this.branchRadiologyListRefresher = refresher;
  }

  /**
   * Create a radiology test inside a master data. The master data is validated to
   * belong to the caller's tenant (and supplies `branchId`). Seeds
   * `versionHistory` with v1.
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param actorId person id recorded as `modifiedBy` on the seeded v1
   * @param dto validated payload
   * @returns the created radiology test
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws ValidationException on a price-ordering violation
   * @throws RadiologyTestNameConflictException / RadiologyTestCodeConflictException
   */
  async create(
    masterDataId: string,
    tenantId: string,
    actorId: string | null,
    dto: CreateRadiologyTestDto,
  ): Promise<RadiologyTest> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    this.assertPriceOrdering({
      priceMsrp: dto.priceMsrp ?? 0,
      priceMaximum: dto.priceMaximum ?? 0,
      priceMinimum: dto.priceMinimum ?? 0,
    });
    await this.assertCatalogueRefs(tenantId, {
      departmentId: dto.departmentId,
      categoryId: dto.categoryId,
      subCategoryId: dto.subCategoryId,
    });

    try {
      return await this.prisma.withTenant(tenantId, (tx) =>
        tx.radiologyTest.create({
          data: {
            ...dto,
            tenantId,
            branchId: masterData.branchId,
            masterDataId,
            versionHistory: [
              this.seedVersion(actorId),
            ] as unknown as Prisma.InputJsonValue,
          },
        }),
      );
    } catch (e) {
      this.rethrowConflict(e, dto.testName, dto.testCode);
      throw e;
    }
  }

  /**
   * Fetch one radiology test scoped to its tenant + master data.
   * @param masterDataId parent master data id
   * @param radiologyTestId radiology test id
   * @param tenantId tenant scope
   * @throws RadiologyTestNotFoundException if missing/soft-deleted/other master data
   */
  async findById(
    masterDataId: string,
    radiologyTestId: string,
    tenantId: string,
  ): Promise<RadiologyTest> {
    return this.findCoreById(radiologyTestId, masterDataId, tenantId);
  }

  /**
   * Lightweight `{ id, name }` options for the searchable selector
   * (`GET /radiology-tests/options`). Tenant-scoped to active, non-deleted
   * radiology tests; optionally filtered by `branchId` and a case-insensitive
   * `testName` search. Returns the full array when `page` is omitted, or a
   * paginated envelope when `page` is supplied.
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
    const where: Prisma.RadiologyTestWhereInput = {
      tenantId,
      deletedAt: null,
      isActive: true,
    };
    if (filters.branchId) {
      where.branchId = filters.branchId;
    }
    const search = filters.search?.trim();
    if (search) {
      where.testName = { contains: search, mode: 'insensitive' };
    }

    const select = { id: true, testName: true } as const;
    const orderBy = { testName: 'asc' } as const;

    if (filters.page === undefined) {
      const rows = await this.prisma.radiologyTest.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map((r) => ({ id: r.id, name: r.testName }));
    }

    const page = filters.page;
    const limit = filters.limit ?? 20;
    const [rows, total] = await Promise.all([
      this.prisma.radiologyTest.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.radiologyTest.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({ id: r.id, name: r.testName })),
      total,
      page,
      limit,
    };
  }

  /**
   * List active radiology tests in a master data (offset pagination; full rows).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param query pagination + filters
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async findAll(
    masterDataId: string,
    tenantId: string,
    query: ListRadiologyTestsDto = {},
  ): Promise<
    PaginatedResult<RadiologyTest & { departmentName: string | null }>
  > {
    await this.masterDataService.findById(masterDataId, tenantId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = this.buildListWhere(masterDataId, tenantId, query);
    const [data, total] = await Promise.all([
      this.prisma.radiologyTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.radiologyTest.count({ where }),
    ]);
    // `departmentId` is a logical reference (no relation), so resolve the display
    // name in one batched lookup — the form pre-selects the department on edit and
    // the list shows its name.
    const deptNames = await this.resolveNames(
      'department',
      tenantId,
      data.map((t) => t.departmentId),
    );
    const enriched = data.map((t) => ({
      ...t,
      departmentName: this.nameOf(deptNames, t.departmentId),
    }));
    return { data: enriched, total, page, limit };
  }

  /**
   * List radiology tests in a master data for the configurable listing screen.
   * Supports search (by `testName`/`testCode`), modality + classification +
   * status filters, and a `view` that projects a different column subset.
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param query view + filters + pagination
   * @returns a paginated list of view-specific projection rows
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async listForView(
    masterDataId: string,
    tenantId: string,
    query: ListRadiologyTestsDto,
  ): Promise<PaginatedResult<RadiologyTestListRow>> {
    await this.masterDataService.findById(masterDataId, tenantId);
    const view = query.view ?? RadiologyTestListView.DEFAULT;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where = this.buildListWhere(masterDataId, tenantId, query);
    const orderBy = this.buildListOrderBy(query.sortBy, query.sortOrder);

    const [tests, total] = await Promise.all([
      this.prisma.radiologyTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy,
      }),
      this.prisma.radiologyTest.count({ where }),
    ]);

    const data = await this.projectListRows(view, tenantId, tests);
    return { data, total, page, limit };
  }

  /**
   * Build the shared `where` clause for the list/listing endpoints: tenant +
   * master-data scope, `search` (testName/testCode), modality + classification
   * filters, and `status` → `isActive`.
   */
  private buildListWhere(
    masterDataId: string,
    tenantId: string,
    query: ListRadiologyTestsDto,
  ): Prisma.RadiologyTestWhereInput {
    const where: Prisma.RadiologyTestWhereInput = {
      masterDataId,
      tenantId,
      deletedAt: null,
    };
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { testName: { contains: search, mode: 'insensitive' } },
        { testCode: { contains: search, mode: 'insensitive' } },
      ];
    }
    if (query.modality) where.modality = query.modality;
    if (query.departmentId) where.departmentId = query.departmentId;
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.subCategoryId) where.subCategoryId = query.subCategoryId;
    if (query.status) where.isActive = query.status === 'ACTIVE';
    return where;
  }

  /**
   * Resolve a listing `sortBy`/`sortOrder` (`1` asc / `-1` desc) into a Prisma
   * `orderBy`. Falls back to `createdAt desc` when no sort is requested. All
   * sortable columns are scalar on the flat model (no relation/derived sorts).
   */
  private buildListOrderBy(
    sortBy: ListRadiologyTestsDto['sortBy'],
    sortOrder: ListRadiologyTestsDto['sortOrder'],
  ): Prisma.RadiologyTestOrderByWithRelationInput {
    const dir: 'asc' | 'desc' = sortOrder === -1 ? 'desc' : 'asc';
    if (!sortBy) {
      return { createdAt: 'desc' };
    }
    return { [sortBy]: dir };
  }

  /** Project a page of radiology tests into the requested listing-view shape. */
  private async projectListRows(
    view: RadiologyTestListView,
    tenantId: string | null,
    tests: RadiologyTest[],
  ): Promise<RadiologyTestListRow[]> {
    if (tests.length === 0) {
      return [];
    }

    switch (view) {
      case RadiologyTestListView.DEFAULT: {
        const deptNames = await this.resolveNames(
          'department',
          tenantId,
          tests.map((t) => t.departmentId),
        );
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          modality: t.modality,
          bodyPart: t.bodyPart,
          departmentName: this.nameOf(deptNames, t.departmentId),
          priceMsrp: t.priceMsrp,
          tatMaxValue: t.tatMaxValue,
          tatMaxUnit: t.tatMaxUnit,
          isActive: t.isActive,
        }));
      }

      case RadiologyTestListView.BASIC_DETAILS: {
        const [deptNames, catNames, subCatNames] = await Promise.all([
          this.resolveNames(
            'department',
            tenantId,
            tests.map((t) => t.departmentId),
          ),
          this.resolveNames(
            'category',
            tenantId,
            tests.map((t) => t.categoryId),
          ),
          this.resolveNames(
            'subCategory',
            tenantId,
            tests.map((t) => t.subCategoryId),
          ),
        ]);
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          aka: t.aka,
          modality: t.modality,
          bodyPart: t.bodyPart,
          view: t.view,
          isContrast: t.isContrast,
          departmentName: this.nameOf(deptNames, t.departmentId),
          categoryName: this.nameOf(catNames, t.categoryId),
          subCategoryName: this.nameOf(subCatNames, t.subCategoryId),
          icdCode: t.icdCode,
          loincCode: t.loincCode,
        }));
      }

      case RadiologyTestListView.PRICING:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          priceMsrp: t.priceMsrp,
          priceMinimum: t.priceMinimum,
          priceMaximum: t.priceMaximum,
          priceOriginal: t.priceOriginal,
          franchisePrice: t.franchisePrice,
          emergencyPrice: t.emergencyPrice,
          discountCapPct: t.discountCapPct,
          isAllowPriceOverride: t.isAllowPriceOverride,
          isAllowDiscounts: t.isAllowDiscounts,
        }));

      case RadiologyTestListView.TAT:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          tatMinValue: t.tatMinValue,
          tatMinUnit: t.tatMinUnit,
          tatMaxValue: t.tatMaxValue,
          tatMaxUnit: t.tatMaxUnit,
          scheduleFrom: t.scheduleFrom,
          scheduleTo: t.scheduleTo,
        }));

      case RadiologyTestListView.FLAGS:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          isHideInOrderScreen: t.isHideInOrderScreen,
          isEnableCms: t.isEnableCms,
          isPreferenceTest: t.isPreferenceTest,
          isOutsource: t.isOutsource,
          isBillOnlyTest: t.isBillOnlyTest,
          isActive: t.isActive,
        }));

      case RadiologyTestListView.NOTES:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          usefulFor: t.usefulFor,
          interpretationOfResults: t.interpretationOfResults,
          limitations: t.limitations,
          remarks: t.remarks,
          references: t.references,
          preparationInstructions: t.preparationInstructions,
        }));

      case RadiologyTestListView.OVERVIEW: {
        const deptNames = await this.resolveNames(
          'department',
          tenantId,
          tests.map((t) => t.departmentId),
        );
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          modality: t.modality,
          departmentName: this.nameOf(deptNames, t.departmentId),
          maxValue: t.priceMaximum,
          tatMaxValue: t.tatMaxValue,
          tatMaxUnit: t.tatMaxUnit,
          isActive: t.isActive,
        }));
      }
    }
  }

  /**
   * Resolve a set of classification ids to a `id → name` map. Classification
   * tables are tenant-scoped; templates pass `tenantId = null` and carry no
   * classification (empty ids → early return).
   */
  private async resolveNames(
    model: 'department' | 'category' | 'subCategory',
    tenantId: string | null,
    idsRaw: (string | null)[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(idsRaw.filter((x): x is string => Boolean(x)))];
    const map = new Map<string, string>();
    if (ids.length === 0) {
      return map;
    }
    const where = { id: { in: ids }, tenantId: tenantId ?? undefined };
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

  /** Look up a resolved name by (possibly null) id. */
  private nameOf(map: Map<string, string>, id: string | null): string | null {
    return id ? (map.get(id) ?? null) : null;
  }

  /**
   * Update a radiology test's scalar fields. Validates price ordering against the
   * merged values before writing.
   * @param masterDataId parent master data id
   * @param radiologyTestId radiology test id
   * @param tenantId tenant scope
   * @param dto partial update
   * @throws RadiologyTestNotFoundException if missing
   * @throws ValidationException on a price-ordering violation
   * @throws RadiologyTestNameConflictException / RadiologyTestCodeConflictException
   */
  async update(
    masterDataId: string,
    radiologyTestId: string,
    tenantId: string,
    dto: UpdateRadiologyTestDto,
  ): Promise<RadiologyTest> {
    const existing = await this.findCoreById(
      radiologyTestId,
      masterDataId,
      tenantId,
    );
    this.assertPriceOrdering({
      priceMsrp: dto.priceMsrp ?? existing.priceMsrp,
      priceMaximum: dto.priceMaximum ?? existing.priceMaximum,
      priceMinimum: dto.priceMinimum ?? existing.priceMinimum,
    });
    await this.assertCatalogueRefs(tenantId, {
      departmentId: dto.departmentId,
      categoryId: dto.categoryId,
      subCategoryId: dto.subCategoryId,
    });

    try {
      return await this.prisma.withTenant(tenantId, (tx) =>
        tx.radiologyTest.update({
          where: { id: radiologyTestId },
          data: dto,
        }),
      );
    } catch (e) {
      this.rethrowConflict(e, dto.testName ?? '', dto.testCode ?? '');
      throw e;
    }
  }

  /**
   * Soft-delete a radiology test.
   * @param masterDataId parent master data id
   * @param radiologyTestId radiology test id
   * @param tenantId tenant scope
   * @throws RadiologyTestNotFoundException if missing/soft-deleted/other master data
   */
  async remove(
    masterDataId: string,
    radiologyTestId: string,
    tenantId: string,
  ): Promise<RadiologyTest> {
    await this.findCoreById(radiologyTestId, masterDataId, tenantId);
    return this.prisma.withTenant(tenantId, (tx) =>
      tx.radiologyTest.update({
        where: { id: radiologyTestId },
        data: { deletedAt: new Date() },
      }),
    );
  }

  /**
   * Clone all active radiology tests from a source master data into a target
   * master data (duplicate name/code skipped). Both are validated to belong to
   * the caller's tenant.
   * @param sourceMasterDataId source master data (the `:masterDataId` path param)
   * @param targetMasterDataId target master data
   * @param tenantId tenant scope
   * @returns `{ copied, skipped }`
   */
  async cloneAll(
    sourceMasterDataId: string,
    targetMasterDataId: string,
    tenantId: string,
  ): Promise<RadiologyTestCloneResult> {
    await this.masterDataService.findById(sourceMasterDataId, tenantId);
    const target = await this.masterDataService.findById(
      targetMasterDataId,
      tenantId,
    );
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sourceTests = await tx.radiologyTest.findMany({
        where: { masterDataId: sourceMasterDataId, tenantId, deletedAt: null },
      });
      const existing = await tx.radiologyTest.findMany({
        where: { masterDataId: targetMasterDataId, tenantId, deletedAt: null },
        select: { testName: true, testCode: true },
      });
      const names = new Set(existing.map((t) => t.testName));
      const codes = new Set(existing.map((t) => t.testCode));

      let copied = 0;
      let skipped = 0;
      for (const src of sourceTests) {
        if (names.has(src.testName) || codes.has(src.testCode)) {
          skipped += 1;
          continue;
        }
        await this.clonePersistTest(tx, src, {
          tenantId,
          branchId: target.branchId,
          masterDataId: targetMasterDataId,
          source: DataSource.TENANT,
          actorId: null,
        });
        copied += 1;
      }
      return { copied, skipped };
    });
  }

  /**
   * Sync (update-or-create-or-delete) all active radiology tests from a Tenant
   * Master Data into a Branch Master Data, keyed on `sourceMasterRadiologyTestId`
   * (falling back to `testCode` to adopt a legacy branch row and avoid a unique
   * collision). A matched branch test has its scalars fully overwritten from the
   * tenant test (version bumped); an unmatched tenant test is cloned. A branch
   * test whose tenant source has been soft-deleted (no longer among the active
   * `sourceTests`) is itself soft-deleted — UNLESS its
   * `sourceMasterRadiologyTestId` is NULL (hand-created/never synced), which is
   * always left untouched. The radiology model is FLAT (no samples/params), so —
   * unlike `LabTestService.syncTestsIntoBranch` — there are no child tables to
   * rebuild; the branch radiology test LISTS (`BranchRadiologyTest`) keep their
   * own Master-Data re-sync, so this method only touches Branch Master Data rows.
   * Returns a `tenantTestId → branchTestId` map (so panels can remap membership)
   * plus counts. Runs inside the caller's transaction.
   * @param tx caller's transaction client (already in `withTenant`)
   * @param params tenant + branch scope and both master-data ids
   */
  async syncTestsIntoBranch(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      branchId: string;
      tenantMasterDataId: string;
      branchMasterDataId: string;
      actorId: string | null;
    },
  ): Promise<{
    testIdMap: Map<string, string>;
    created: number;
    updated: number;
    deleted: number;
  }> {
    const {
      tenantId,
      branchId,
      tenantMasterDataId,
      branchMasterDataId,
      actorId,
    } = params;
    const sourceTests = await tx.radiologyTest.findMany({
      where: { masterDataId: tenantMasterDataId, tenantId, deletedAt: null },
    });
    const branchTests = await tx.radiologyTest.findMany({
      where: { masterDataId: branchMasterDataId, tenantId, deletedAt: null },
    });
    const bySource = new Map<string, RadiologyTest>();
    const byCode = new Map<string, RadiologyTest>();
    for (const t of branchTests) {
      if (t.sourceMasterRadiologyTestId)
        bySource.set(t.sourceMasterRadiologyTestId, t);
      byCode.set(t.testCode, t);
    }
    const sourceIds = new Set(sourceTests.map((t) => t.id));

    const testIdMap = new Map<string, string>();
    let created = 0;
    let updated = 0;
    for (const src of sourceTests) {
      const target = bySource.get(src.id) ?? byCode.get(src.testCode);
      if (target) {
        const history = this.readVersionHistory(target.versionHistory);
        const today = new Date().toISOString().slice(0, 10);
        const open = history.find((e) => e.effectiveTo === null);
        if (open) open.effectiveTo = this.previousDay(today);
        const nextVersion =
          history.reduce((max, e) => Math.max(max, e.version), 0) + 1;
        history.push({
          version: nextVersion,
          effectiveFrom: today,
          effectiveTo: null,
          modifiedBy: actorId,
          approvedBy: null,
        });
        // Full overwrite: tenant test scalars win; identity/scope preserved.
        await tx.radiologyTest.update({
          where: { id: target.id },
          data: {
            ...this.stripMeta(src),
            sourceMasterRadiologyTestId: src.id,
            versionHistory: history as unknown as Prisma.InputJsonValue,
          },
        });
        testIdMap.set(src.id, target.id);
        updated += 1;
      } else {
        const cloned = await this.clonePersistTest(tx, src, {
          tenantId,
          branchId,
          masterDataId: branchMasterDataId,
          source: DataSource.TENANT,
          actorId,
          sourceMasterRadiologyTestId: src.id,
        });
        testIdMap.set(src.id, cloned.id);
        created += 1;
      }
    }

    const orphans = branchTests.filter(
      (t) =>
        t.sourceMasterRadiologyTestId !== null &&
        !sourceIds.has(t.sourceMasterRadiologyTestId),
    );
    const now = new Date();
    let deleted = 0;
    for (const orphan of orphans) {
      await tx.radiologyTest.update({
        where: { id: orphan.id },
        data: { deletedAt: now },
      });
      deleted += 1;
    }

    return { testIdMap, created, updated, deleted };
  }

  /**
   * Sync one Tenant Master Data radiology test to every branch that already holds
   * a copy of it — the server side of the Business Admin "edit → auto-sync" flow
   * (mirrors `LabTestService.propagateTestToAllBranches`). For each branch that
   * has imported (holds a Branch Master Data):
   * - an updated source overwrites the branch copy's business-owned fields while
   *   its branch-editable fields ({@link BRANCH_EDITABLE_RADIOLOGY_TEST_KEYS}) are
   *   preserved (prices clamped), bumping its version history; then the branch's
   *   operational Radiology Test List copies are refreshed via the registered
   *   refresher;
   * - a soft-deleted source (a Business Admin delete) soft-deletes the branch copy
   *   and its list copies.
   * Brand-new tests are NOT pushed — a branch pulls those in via "Import Master
   * Data". Each branch runs in its OWN `withTenant` transaction, so one branch's
   * failure doesn't roll back the others. Call this right AFTER the Tenant Master
   * Data edit/delete has been saved.
   * @param tenantId tenant scope
   * @param masterDataId the Tenant Master Data the edited test belongs to
   * @param tenantRadiologyTestId the edited/removed Tenant Master Data test id
   * @param actorId person recorded on the branch copy's version bump (or null)
   * @returns branch + list copy counts
   * @throws RadiologyTestNotFoundException if the test isn't in that master data/tenant
   */
  async propagateTestToAllBranches(
    tenantId: string,
    masterDataId: string,
    tenantRadiologyTestId: string,
    actorId: string | null,
  ): Promise<{
    branchesUpdated: number;
    branchesDeleted: number;
    listCopiesUpdated: number;
    listRefreshFailures: number;
  }> {
    // Look the source up INCLUDING soft-deleted so a Business Admin delete can
    // cascade; scoped to the given (tenant-level) master data.
    const source = await this.prisma.radiologyTest.findFirst({
      where: { id: tenantRadiologyTestId, masterDataId, tenantId },
    });
    if (!source) {
      throw new RadiologyTestNotFoundException(tenantRadiologyTestId);
    }
    const isDeleted = source.deletedAt !== null;
    const branches = await this.prisma.branch.findMany({
      where: { tenantId, deletedAt: null },
      select: { id: true },
    });
    let branchesUpdated = 0;
    let branchesDeleted = 0;
    let listCopiesUpdated = 0;
    let listRefreshFailures = 0;
    for (const { id: branchId } of branches) {
      const branchMd = await this.masterDataService.findBranchMasterData(
        tenantId,
        branchId,
      );
      if (!branchMd) continue; // branch never imported — nothing to sync
      const outcome = await this.prisma.withTenant(tenantId, (tx) =>
        this.propagateTestIntoBranch(tx, {
          tenantId,
          branchId,
          branchMasterDataId: branchMd.id,
          source,
          isDeleted,
          actorId,
        }),
      );
      if (outcome.result === 'updated') {
        branchesUpdated += 1;
        // Carry the edit on into the branch's Radiology Test List rows (every
        // list, user duplicates excluded). Runs after the branch's Master Data tx
        // commits and is isolated per branch.
        if (this.branchRadiologyListRefresher) {
          try {
            listCopiesUpdated += await this.branchRadiologyListRefresher({
              tenantId,
              branchId,
              branchTestId: outcome.copyId,
              prevCopy: outcome.prevCopy,
              actorId,
            });
          } catch (e) {
            listRefreshFailures += 1;
            this.logger.error(
              `Radiology Test List refresh failed for branch ${branchId}, test ${outcome.copyId}: ${(e as Error).message}`,
            );
          }
        }
      } else if (outcome.result === 'deleted') branchesDeleted += 1;
    }
    return {
      branchesUpdated,
      branchesDeleted,
      listCopiesUpdated,
      listRefreshFailures,
    };
  }

  /**
   * Apply one Tenant→Branch radiology-test propagation inside the caller's
   * transaction: find the branch copy (source link, then test code), then either
   * overwrite its business-owned fields (branch-editable preserved; prices
   * clamped) — bumping its version history — or soft-delete it (and its
   * operational list copies) when the source is gone. Returns which happened
   * (`'skipped'` when the branch holds no copy). The radiology model is FLAT, so
   * there are no child rows to rebuild.
   */
  private async propagateTestIntoBranch(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      branchId: string;
      branchMasterDataId: string;
      source: RadiologyTest;
      isDeleted: boolean;
      actorId: string | null;
    },
  ): Promise<
    | { result: 'skipped' }
    | { result: 'deleted' }
    | { result: 'updated'; copyId: string; prevCopy: RadiologyTest }
  > {
    const {
      tenantId,
      branchId,
      branchMasterDataId,
      source,
      isDeleted,
      actorId,
    } = params;
    const copy =
      (await tx.radiologyTest.findFirst({
        where: {
          masterDataId: branchMasterDataId,
          tenantId,
          sourceMasterRadiologyTestId: source.id,
          deletedAt: null,
        },
      })) ??
      (await tx.radiologyTest.findFirst({
        where: {
          masterDataId: branchMasterDataId,
          tenantId,
          testCode: source.testCode,
          deletedAt: null,
        },
      }));
    if (!copy) {
      return { result: 'skipped' };
    }

    if (isDeleted) {
      const now = new Date();
      await tx.radiologyTest.update({
        where: { id: copy.id },
        data: { deletedAt: now },
      });
      await this.cascadeDeleteBranchRadiologyTestCopies(
        tx,
        tenantId,
        branchId,
        copy.id,
        now,
      );
      return { result: 'deleted' };
    }

    // Business-owned fields win; branch-editable preserved. Close the open
    // version entry and open a new one, mirroring the Import path.
    const history = this.readVersionHistory(copy.versionHistory);
    const today = new Date().toISOString().slice(0, 10);
    const open = history.find((e) => e.effectiveTo === null);
    if (open) open.effectiveTo = this.previousDay(today);
    const nextVersion =
      history.reduce((max, e) => Math.max(max, e.version), 0) + 1;
    history.push({
      version: nextVersion,
      effectiveFrom: today,
      effectiveTo: null,
      modifiedBy: actorId,
      approvedBy: null,
    });
    const syncData = this.buildBranchSyncData(source, false);
    this.clampBranchPrices(syncData, copy, false);
    await tx.radiologyTest.update({
      where: { id: copy.id },
      data: {
        ...syncData,
        sourceMasterRadiologyTestId: source.id,
        versionHistory: history as unknown as Prisma.InputJsonValue,
      },
    });
    return { result: 'updated', copyId: copy.id, prevCopy: copy };
  }

  /**
   * Soft-delete the branch's operational `BranchRadiologyTest` copies (Radiology
   * Test List) whose `sourceRadiologyTestId` points at a Branch Master Data test
   * that was just soft-deleted (its tenant source is gone). Removes the whole
   * variant group from every list (user duplicates included) — the group's source
   * is gone. Runs inside the caller's tx.
   */
  private async cascadeDeleteBranchRadiologyTestCopies(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    branchTestId: string,
    now: Date,
  ): Promise<void> {
    await tx.branchRadiologyTest.updateMany({
      where: {
        tenantId,
        branchId,
        deletedAt: null,
        sourceRadiologyTestId: branchTestId,
      },
      data: { deletedAt: now },
    });
  }

  // ── SITE_ADMIN templates ──────────────────────────────────────────────────

  /**
   * Create a global template radiology test (`source = SITE_ADMIN`, no
   * tenant/branch/master data; classification refs forced NULL).
   * @param actorId SiteAdmin actor recorded on the seed version (or null)
   * @param dto validated payload
   */
  async createTemplate(
    actorId: string | null,
    dto: CreateRadiologyTestDto,
  ): Promise<RadiologyTest> {
    this.assertPriceOrdering({
      priceMsrp: dto.priceMsrp ?? 0,
      priceMaximum: dto.priceMaximum ?? 0,
      priceMinimum: dto.priceMinimum ?? 0,
    });
    try {
      return await this.prisma.$transaction((tx) =>
        tx.radiologyTest.create({
          data: {
            ...dto,
            ...TEMPLATE_NULLED_REFS,
            tenantId: null,
            branchId: null,
            masterDataId: null,
            source: DataSource.SITE_ADMIN,
            versionHistory: [
              this.seedVersion(actorId),
            ] as unknown as Prisma.InputJsonValue,
          },
        }),
      );
    } catch (e) {
      this.rethrowConflict(e, dto.testName, dto.testCode);
      throw e;
    }
  }

  /**
   * List SITE_ADMIN template radiology tests for the listing screen. Supports
   * `search` (testName/testCode), `status` → `isActive`, and the same `view`
   * projection as the tenant `listForView` (defaults to DEFAULT). Classification/
   * modality filters don't apply to templates in the same way, but `modality` is
   * still honoured (it is an intrinsic column). When a business caller supplies a
   * `tenantId` + `masterDataId`, each row is annotated with `isImported`.
   * @param query view + search + status + pagination
   * @param tenantId optional business tenant (enables `isImported`)
   */
  async findAllTemplates(
    query: BrowseRadiologyTestTemplatesDto = {},
    tenantId?: string,
  ): Promise<PaginatedResult<ImportableRadiologyTemplateRow>> {
    const view = query.view ?? RadiologyTestListView.DEFAULT;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.RadiologyTestWhereInput = {
      source: DataSource.SITE_ADMIN,
      deletedAt: null,
    };
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { testName: { contains: search, mode: 'insensitive' } },
        { testCode: { contains: search, mode: 'insensitive' } },
      ];
    }
    if (query.modality) {
      where.modality = query.modality;
    }
    if (query.status) {
      where.isActive = query.status === 'ACTIVE';
    }

    let importedTemplateIds = new Set<string>();
    if (tenantId && query.masterDataId) {
      await this.masterDataService.findById(query.masterDataId, tenantId);
      const imported = await this.prisma.radiologyTest.findMany({
        where: {
          tenantId,
          masterDataId: query.masterDataId,
          clonedFromId: { not: null },
          deletedAt: null,
        },
        select: { clonedFromId: true },
      });
      importedTemplateIds = new Set(
        imported
          .map((r) => r.clonedFromId)
          .filter((id): id is string => id !== null),
      );
      if (query.notImportedOnly && importedTemplateIds.size) {
        where.id = { notIn: [...importedTemplateIds] };
      }
    }

    const sortBy = query.sortBy ?? 'createdAt';
    const sortOrder = query.sortOrder ?? 'desc';
    const [tests, total] = await Promise.all([
      this.prisma.radiologyTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
      }),
      this.prisma.radiologyTest.count({ where }),
    ]);
    const rows = await this.projectListRows(view, null, tests);
    const data: ImportableRadiologyTemplateRow[] = rows.map((row) => ({
      ...row,
      isImported: importedTemplateIds.has(row.id),
    }));
    return { data, total, page, limit };
  }

  /**
   * Lightweight `{ id, name }` options for SITE_ADMIN template radiology tests
   * (`GET /siteadmin/radiology-tests/options`). Returns the full array when
   * `page` is omitted, or a paginated envelope when `page` is supplied.
   * @param filters optional `search` and opt-in `page`/`limit`
   */
  async findTemplateOptions(
    filters: {
      search?: string;
      page?: number;
      limit?: number;
    } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    const where: Prisma.RadiologyTestWhereInput = {
      source: DataSource.SITE_ADMIN,
      tenantId: null,
      deletedAt: null,
      isActive: true,
    };
    const search = filters.search?.trim();
    if (search) {
      where.testName = { contains: search, mode: 'insensitive' };
    }

    const select = { id: true, testName: true } as const;
    const orderBy = { testName: 'asc' } as const;

    if (filters.page === undefined) {
      const rows = await this.prisma.radiologyTest.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map((r) => ({ id: r.id, name: r.testName }));
    }

    const page = filters.page;
    const limit = filters.limit ?? 20;
    const [rows, total] = await Promise.all([
      this.prisma.radiologyTest.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.radiologyTest.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({ id: r.id, name: r.testName })),
      total,
      page,
      limit,
    };
  }

  /**
   * Fetch one SITE_ADMIN template radiology test (core row).
   * @param radiologyTestId template id
   * @throws RadiologyTestNotFoundException if missing/soft-deleted/not a template
   */
  async findTemplateById(radiologyTestId: string): Promise<RadiologyTest> {
    return this.findCoreTemplateById(radiologyTestId);
  }

  /**
   * Update a SITE_ADMIN template radiology test. Classification refs stay NULL.
   * @param radiologyTestId template id
   * @param dto partial update (classification refs ignored)
   * @throws RadiologyTestNotFoundException / ValidationException / conflict exceptions
   */
  async updateTemplate(
    radiologyTestId: string,
    dto: UpdateRadiologyTestDto,
  ): Promise<RadiologyTest> {
    const existing = await this.findCoreTemplateById(radiologyTestId);
    this.assertPriceOrdering({
      priceMsrp: dto.priceMsrp ?? existing.priceMsrp,
      priceMaximum: dto.priceMaximum ?? existing.priceMaximum,
      priceMinimum: dto.priceMinimum ?? existing.priceMinimum,
    });
    try {
      return await this.prisma.$transaction((tx) =>
        tx.radiologyTest.update({
          where: { id: radiologyTestId },
          data: { ...dto, ...TEMPLATE_NULLED_REFS },
        }),
      );
    } catch (e) {
      this.rethrowConflict(e, dto.testName ?? '', dto.testCode ?? '');
      throw e;
    }
  }

  /**
   * Soft-delete a SITE_ADMIN template radiology test.
   * @param radiologyTestId template id
   * @throws RadiologyTestNotFoundException if missing/soft-deleted/not a template
   */
  async removeTemplate(radiologyTestId: string): Promise<RadiologyTest> {
    await this.findCoreTemplateById(radiologyTestId);
    return this.prisma.radiologyTest.update({
      where: { id: radiologyTestId },
      data: { deletedAt: new Date() },
    });
  }

  /**
   * Clone a SITE_ADMIN template radiology test into a tenant's catalogue.
   * `tenantId` comes from the caller's JWT; `branchId` from the target master
   * data; only `masterDataId` is client-supplied (validated to belong to the
   * tenant). The new test is `source = TENANT` with a fresh id and a fresh
   * `versionHistory` v1.
   * @param templateId the SITE_ADMIN template to clone
   * @param tenantId caller's tenant
   * @param masterDataId target master data (validated against the tenant)
   * @throws RadiologyTestNotFoundException if `templateId` is not a live template
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws RadiologyTestNameConflictException / RadiologyTestCodeConflictException
   */
  async cloneToTenant(
    templateId: string,
    tenantId: string,
    masterDataId: string,
  ): Promise<RadiologyTest> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    const template = await this.findCoreTemplateById(templateId);
    try {
      return await this.prisma.withTenant(tenantId, (tx) =>
        this.clonePersistTest(tx, template, {
          tenantId,
          branchId: masterData.branchId,
          masterDataId,
          source: DataSource.TENANT,
          actorId: null,
        }),
      );
    } catch (e) {
      this.rethrowConflict(e, template.testName, template.testCode);
      throw e;
    }
  }

  /**
   * Bulk-import SITE_ADMIN template radiology tests into a tenant's master data.
   * Each template is imported in its own transaction so one failure never aborts
   * the batch: already-imported templates (tracked by `clonedFromId`) are
   * skipped, missing/deleted templates and name/code conflicts are reported.
   * @param tenantId tenant scope (from the JWT)
   * @param actorId person recorded on the seed version (or null)
   * @param dto target master data + SITE_ADMIN template ids
   * @returns an `{ imported, skipped, failed }` summary
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async importTemplates(
    tenantId: string,
    actorId: string | null,
    dto: ImportRadiologyTestTemplatesDto,
  ): Promise<RadiologyTestImportResult> {
    const masterData = await this.masterDataService.findById(
      dto.masterDataId,
      tenantId,
    );
    const templates = await this.prisma.radiologyTest.findMany({
      where: {
        id: { in: dto.templateIds },
        source: DataSource.SITE_ADMIN,
        deletedAt: null,
      },
    });
    const templateById = new Map(templates.map((t) => [t.id, t]));
    const already = await this.prisma.radiologyTest.findMany({
      where: {
        tenantId,
        masterDataId: dto.masterDataId,
        clonedFromId: { in: dto.templateIds },
        deletedAt: null,
      },
      select: { clonedFromId: true },
    });
    const alreadyImported = new Set(
      already
        .map((r) => r.clonedFromId)
        .filter((id): id is string => id !== null),
    );

    const result: RadiologyTestImportResult = {
      imported: [],
      skipped: [],
      failed: [],
    };
    for (const templateId of dto.templateIds) {
      const template = templateById.get(templateId);
      if (!template) {
        result.failed.push({
          templateId,
          reason: 'Template not found or no longer available',
        });
        continue;
      }
      if (alreadyImported.has(templateId)) {
        result.skipped.push({
          templateId,
          testName: template.testName,
          reason: 'Already imported into this master data',
        });
        continue;
      }
      try {
        const created = await this.prisma.withTenant(tenantId, (tx) =>
          this.clonePersistTest(tx, template, {
            tenantId,
            branchId: masterData.branchId,
            masterDataId: dto.masterDataId,
            source: DataSource.TENANT,
            actorId,
          }),
        );
        result.imported.push({
          templateId,
          radiologyTestId: created.id,
          testName: template.testName,
        });
      } catch (e) {
        result.failed.push({
          templateId,
          testName: template.testName,
          reason: this.conflictReason(e, template.testName, template.testCode),
        });
      }
    }
    return result;
  }

  /**
   * Re-pull previously-imported radiology tests from their SITE_ADMIN templates.
   * The tenant copy's scalars are replaced from the template (version bumped) and
   * `templateSyncedAt` is stamped; identity/scope/provenance are preserved.
   * Hand-created tests (`clonedFromId = null`) are never touched. Each test is
   * synced in its own transaction so one failure never aborts the batch.
   * @param tenantId tenant scope (from the JWT)
   * @param actorId person recorded on the bumped version (or null)
   * @param dto master data + optional subset of tenant radiology-test ids
   * @returns a `{ synced, skipped, failed }` summary
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async syncTemplates(
    tenantId: string,
    actorId: string | null,
    dto: SyncRadiologyTestTemplatesDto,
  ): Promise<RadiologyTestSyncResult> {
    await this.masterDataService.findById(dto.masterDataId, tenantId);
    const where: Prisma.RadiologyTestWhereInput = {
      tenantId,
      masterDataId: dto.masterDataId,
      clonedFromId: { not: null },
      deletedAt: null,
    };
    if (dto.radiologyTestIds?.length) {
      where.id = { in: dto.radiologyTestIds };
    }
    const tests = await this.prisma.radiologyTest.findMany({ where });

    const result: RadiologyTestSyncResult = {
      synced: [],
      skipped: [],
      failed: [],
    };
    for (const test of tests) {
      const templateId = test.clonedFromId;
      if (!templateId) {
        continue;
      }
      const template = await this.prisma.radiologyTest.findFirst({
        where: {
          id: templateId,
          source: DataSource.SITE_ADMIN,
          deletedAt: null,
        },
      });
      if (!template) {
        result.skipped.push({
          radiologyTestId: test.id,
          testName: test.testName,
          templateId,
          reason: 'Source template removed',
        });
        continue;
      }
      try {
        await this.prisma.withTenant(tenantId, async (tx) => {
          const history = this.readVersionHistory(test.versionHistory);
          const today = new Date().toISOString().slice(0, 10);
          const open = history.find((e) => e.effectiveTo === null);
          if (open) {
            open.effectiveTo = this.previousDay(today);
          }
          const nextVersion =
            history.reduce((max, e) => Math.max(max, e.version), 0) + 1;
          history.push({
            version: nextVersion,
            effectiveFrom: today,
            effectiveTo: null,
            modifiedBy: actorId,
            approvedBy: null,
          });
          await tx.radiologyTest.update({
            where: { id: test.id },
            data: {
              ...this.stripMeta(template),
              templateSyncedAt: new Date(),
              versionHistory: history as unknown as Prisma.InputJsonValue,
            },
          });
        });
        result.synced.push({
          radiologyTestId: test.id,
          testName: template.testName,
          templateId,
        });
      } catch (e) {
        result.failed.push({
          radiologyTestId: test.id,
          testName: test.testName,
          templateId,
          reason: this.conflictReason(e, template.testName, template.testCode),
        });
      }
    }
    return result;
  }

  /**
   * Clone a SITE_ADMIN template radiology test into a tenant within an EXISTING
   * transaction — used by `RadiologyPanelService` when adopting a template panel,
   * so the panel and its cloned member tests share one all-or-nothing
   * transaction. Returns the new TENANT test row.
   * @param tx the caller's transaction client (already in `withTenant`)
   * @param templateId the SITE_ADMIN template test to clone
   * @param target tenant/branch/master data for the new test
   * @throws RadiologyTestNotFoundException if `templateId` is not a live template
   */
  async cloneTemplateTestWithinTx(
    tx: Prisma.TransactionClient,
    templateId: string,
    target: { tenantId: string; branchId: string | null; masterDataId: string },
  ): Promise<RadiologyTest> {
    const template = await tx.radiologyTest.findFirst({
      where: { id: templateId, source: DataSource.SITE_ADMIN, deletedAt: null },
    });
    if (!template) {
      throw new RadiologyTestNotFoundException(templateId);
    }
    return this.clonePersistTest(tx, template, {
      tenantId: target.tenantId,
      branchId: target.branchId,
      masterDataId: target.masterDataId,
      source: DataSource.TENANT,
      actorId: null,
    });
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /**
   * Persist a clone of a radiology test onto the target scope with fresh
   * identity/provenance and a seed version. `clonedFromId` is tracked only when
   * adopting a SITE_ADMIN template into a tenant (a tenant→tenant clone keeps it
   * NULL). Runs inside the caller's transaction.
   */
  private async clonePersistTest(
    tx: Prisma.TransactionClient,
    src: RadiologyTest,
    target: {
      tenantId: string | null;
      branchId: string | null;
      masterDataId: string | null;
      source: DataSource;
      actorId: string | null;
      /** Set on a Tenant→Branch MD sync to link the branch copy to its source. */
      sourceMasterRadiologyTestId?: string | null;
    },
  ): Promise<RadiologyTest> {
    const { tenantId, branchId, masterDataId, source, actorId } = target;
    const clonedFromId = src.source === DataSource.SITE_ADMIN ? src.id : null;
    return tx.radiologyTest.create({
      data: {
        ...this.stripMeta(src),
        tenantId,
        branchId,
        masterDataId,
        source,
        clonedFromId,
        sourceMasterRadiologyTestId: target.sourceMasterRadiologyTestId ?? null,
        versionHistory: [
          this.seedVersion(actorId),
        ] as unknown as Prisma.InputJsonValue,
      } as Prisma.RadiologyTestUncheckedCreateInput,
    });
  }

  /**
   * Fetch one active radiology test scoped to its tenant + master data.
   * @throws RadiologyTestNotFoundException if missing/soft-deleted/other master data
   */
  private async findCoreById(
    radiologyTestId: string,
    masterDataId: string,
    tenantId: string,
  ): Promise<RadiologyTest> {
    const row = await this.prisma.radiologyTest.findFirst({
      where: { id: radiologyTestId, masterDataId, tenantId, deletedAt: null },
    });
    if (!row) {
      throw new RadiologyTestNotFoundException(radiologyTestId);
    }
    return row;
  }

  /**
   * Fetch one active SITE_ADMIN template radiology test (core row only).
   * @throws RadiologyTestNotFoundException if missing/soft-deleted/not a template
   */
  private async findCoreTemplateById(
    radiologyTestId: string,
  ): Promise<RadiologyTest> {
    const row = await this.prisma.radiologyTest.findFirst({
      where: {
        id: radiologyTestId,
        source: DataSource.SITE_ADMIN,
        deletedAt: null,
      },
    });
    if (!row) {
      throw new RadiologyTestNotFoundException(radiologyTestId);
    }
    return row;
  }

  /** Strip re-derived meta keys from a row before copying it. */
  private stripMeta(row: Record<string, unknown>): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...row };
    for (const key of META_KEYS) {
      delete copy[key];
    }
    return copy;
  }

  /**
   * Build the scalar UPDATE payload for syncing a Tenant Master Data radiology
   * test onto an existing Branch Master Data copy. Starts from `stripMeta` (all
   * scalars, identity/scope dropped) and — unless `overrideBranchEditable` — also
   * drops the {@link BRANCH_EDITABLE_RADIOLOGY_TEST_KEYS} so the branch's own
   * pricing/TAT/schedule/template/flag customisations survive the sync.
   * Business-owned fields always win. The caller still sets
   * `sourceMasterRadiologyTestId` / `versionHistory`.
   * @param src the tenant (source) radiology test row
   * @param overrideBranchEditable when true, branch-editable columns are also overwritten
   */
  private buildBranchSyncData(
    src: RadiologyTest,
    overrideBranchEditable: boolean,
  ): Record<string, unknown> {
    const data = this.stripMeta(src);
    if (!overrideBranchEditable) {
      for (const key of BRANCH_EDITABLE_RADIOLOGY_TEST_KEYS) {
        delete data[key];
      }
    }
    return data;
  }

  /**
   * Reconcile prices on a branch-editable-preserving sync. `priceMsrp` is
   * business-owned (synced) but `priceMaximum`/`priceMinimum` are branch-editable
   * (preserved), so a Business Admin lowering the MSRP below a branch's kept
   * maximum would break the DB CHECKs (`price_minimum <= price_maximum <=
   * price_msrp`). Clamp the kept max/min down onto the new MSRP so the sync never
   * fails on a lowered ceiling. No-op when the branch prices are overwritten
   * anyway. Mutates `data` in place.
   */
  private clampBranchPrices(
    data: Record<string, unknown>,
    copy: RadiologyTest,
    overrideBranchEditable: boolean,
  ): void {
    if (overrideBranchEditable) return;
    const msrp = (data.priceMsrp as number | undefined) ?? copy.priceMsrp;
    if (copy.priceMaximum > msrp) {
      data.priceMaximum = msrp;
      if (copy.priceMinimum > msrp) {
        data.priceMinimum = msrp;
      }
    }
  }

  /** Build the seed v1 version entry for a freshly-created test. */
  private seedVersion(actorId: string | null): RadiologyTestVersionEntry {
    return {
      version: 1,
      effectiveFrom: new Date().toISOString().slice(0, 10),
      effectiveTo: null,
      modifiedBy: actorId,
      approvedBy: null,
    };
  }

  /** Read a radiology test's `versionHistory` Json into a typed, mutable array. */
  private readVersionHistory(
    value: Prisma.JsonValue,
  ): RadiologyTestVersionEntry[] {
    return Array.isArray(value)
      ? (value as unknown as RadiologyTestVersionEntry[])
      : [];
  }

  /** The day before a `YYYY-MM-DD` date, as `YYYY-MM-DD` (UTC). */
  private previousDay(dateStr: string): string {
    const d = new Date(`${dateStr}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }

  /** Enforce price ordering (min ≤ max ≤ msrp) ahead of the DB CHECK constraints. */
  private assertPriceOrdering(prices: {
    priceMsrp: number;
    priceMaximum: number;
    priceMinimum: number;
  }): void {
    if (prices.priceMaximum > prices.priceMsrp) {
      throw new ValidationException('Price Maximum must be ≤ Price MSRP', {
        priceMaximum: String(prices.priceMaximum),
        priceMsrp: String(prices.priceMsrp),
      });
    }
    if (prices.priceMinimum > prices.priceMaximum) {
      throw new ValidationException('Price Minimum must be ≤ Price Maximum', {
        priceMinimum: String(prices.priceMinimum),
        priceMaximum: String(prices.priceMaximum),
      });
    }
  }

  /**
   * Check whether a catalogue row (department / category / sub-category) exists
   * as an active row of the given tenant.
   */
  private async catalogueRowExists(
    tenantId: string,
    model: 'department' | 'category' | 'subCategory',
    id: string,
  ): Promise<boolean> {
    const where = { id, tenantId, deletedAt: null };
    const select = { id: true };
    switch (model) {
      case 'department':
        return (
          (await this.prisma.department.findFirst({ where, select })) !== null
        );
      case 'category':
        return (
          (await this.prisma.category.findFirst({ where, select })) !== null
        );
      case 'subCategory':
        return (
          (await this.prisma.subCategory.findFirst({ where, select })) !== null
        );
    }
  }

  /**
   * Validate that any provided classification catalogue refs point at an active
   * row of the caller's tenant.
   * @throws ValidationException if a provided id is not a live row of this tenant
   */
  private async assertCatalogueRefs(
    tenantId: string,
    refs: {
      departmentId?: string | null;
      categoryId?: string | null;
      subCategoryId?: string | null;
    },
  ): Promise<void> {
    const checks: ReadonlyArray<
      [
        string | null | undefined,
        'department' | 'category' | 'subCategory',
        string,
        string,
      ]
    > = [
      [refs.departmentId, 'department', 'departmentId', 'department'],
      [refs.categoryId, 'category', 'categoryId', 'category'],
      [refs.subCategoryId, 'subCategory', 'subCategoryId', 'sub-category'],
    ];
    for (const [id, model, field, label] of checks) {
      if (id && !(await this.catalogueRowExists(tenantId, model, id))) {
        throw new ValidationException(
          `${field} does not reference an existing ${label}`,
          { [field]: id },
        );
      }
    }
  }

  /**
   * Translate a Prisma unique-constraint (P2002) into a typed name/code conflict.
   */
  private rethrowConflict(
    e: unknown,
    testName: string,
    testCode: string,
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
    if (target.includes('test_code')) {
      throw new RadiologyTestCodeConflictException(testCode);
    }
    throw new RadiologyTestNameConflictException(testName);
  }

  /**
   * Human-readable reason for a per-row import/sync failure. Maps a P2002 to a
   * friendly message; falls back to a generic message for anything else.
   */
  private conflictReason(
    e: unknown,
    testName: string,
    testCode: string,
  ): string {
    if (e instanceof KaltrosException) {
      return e.message;
    }
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      const rawTarget = (e.meta as { target?: unknown } | undefined)?.target;
      const target = Array.isArray(rawTarget)
        ? rawTarget.join(',')
        : typeof rawTarget === 'string'
          ? rawTarget
          : '';
      if (target.includes('test_code')) {
        return `Test code "${testCode}" already exists in this master data`;
      }
      return `Test name "${testName}" already exists in this master data`;
    }
    return 'Unexpected error while importing this test';
  }
}
