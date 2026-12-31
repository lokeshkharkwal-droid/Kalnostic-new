import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  BranchLabTest,
  DayOfWeek,
  LabTest,
  Prisma,
  TatUnit,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ListPricingConfig,
  SourcePriceColumns,
  resolveImportListPrice,
  resolveSyncListPrice,
} from '../../common/utils/list-price.util';
import { PaginatedResult } from '../../common/dto/response.dto';
import {
  BulkDeleteBlockedItem,
  BulkDeleteCheckResult,
  BulkDeleteItem,
  BulkDeleteResult,
} from '../../common/dto/bulk-delete.dto';
import { findLabTestLinks } from '../../common/utils/branch-catalogue-links.util';
import {
  VariantRow,
  pickNewDefaults,
} from '../../common/utils/default-variant.util';
import { ValidationException } from '../../common/exceptions/kaltros.exception';
import { MasterDataService } from '../master-data/master-data.service';
import {
  BRANCH_EDITABLE_TEST_KEYS,
  LabTestService,
} from '../lab-test/lab-test.service';
import {
  pickTat,
  shouldInheritTat,
} from '../../common/utils/tat-inheritance.util';
import { BranchLabTestListService } from '../branch-lab-test-list/branch-lab-test-list.service';
import { LabTestWithChildren } from '../lab-test/entities/lab-test.entity';
import { MasterDataSyncProgressListener } from '../lab-test/master-data-sync-progress';
import { ImportBranchLabTestsDto } from './dto/import-branch-lab-tests.dto';
import { BulkImportBranchLabTestsDto } from './dto/bulk-import-branch-lab-tests.dto';
import { SyncBranchLabTestsDto } from './dto/sync-branch-lab-tests.dto';
import { ListBranchLabTestsQueryDto } from './dto/list-branch-lab-tests-query.dto';
import { UpdateBranchLabTestDto } from './dto/update-branch-lab-test.dto';
import { BulkEditBranchLabTestsDto } from './dto/bulk-edit-branch-lab-tests.dto';
import {
  BranchLabTestDefaultConflictException,
  BranchLabTestNotFoundException,
  BranchLabTestsNotDeletableException,
} from './exceptions/branch-lab-test.exceptions';
import {
  AGE_RESTRICTION_SELECT,
  BranchLabTestAgeRestriction,
  BranchLabTestConfigSnapshot,
  BranchLabTestImportResult,
  BranchLabTestListRow,
  BranchLabTestSyncResult,
} from './entities/branch-lab-test.entity';
import {
  MasterSampleRow,
  pickSampleHandlingInstructions,
} from './utils/sample-handling.util';

/** Room for 500 rows whose orders have to be counted (the default is 5 s). */
const BULK_DELETE_TX = { timeout: 20_000 };

/** Result of a bulk-edit: the number of branch lab tests updated. */
export interface BranchLabTestBulkEditResult {
  updated: number;
}

/** Per-list outcome of an "Import / Sync All List" → Import into one list. */
export interface BulkImportListResult {
  listId: string;
  /** Rows newly created in this list. */
  copied: number;
  /** Sources NOT newly added here (already present, or not a real Master Data test). */
  skipped: number;
}

/** Aggregate outcome of importing into several lists of one branch. */
export interface BulkImportIntoListsResult {
  results: BulkImportListResult[];
  totals: { copied: number; skipped: number };
}

/**
 * A Create-Order lab-test option row (Diagnostic Items table). Carries the
 * test's Age Restriction so Create Order can block it before it is added.
 */
export interface BranchLabTestOption extends BranchLabTestAgeRestriction {
  id: string;
  name: string;
  price: number;
  /**
   * The list row's Emergency Price (minor units; 0 = not set). Create Order bills
   * it instead of `price` when emergency pricing applies (Registration Settings
   * → Emergency Pricing), falling back to `price` when it is 0.
   */
  emergencyPrice: number;
  sampleName: string | null;
  sampleType: string | null;
  isFasting: boolean;
  /** Whether discounts may be applied to this test (drives the FE discount input). */
  isAllowDiscounts: boolean;
  /** Billed-only test: excluded from the lab workflow (no sample/report). */
  isBillOnlyTest: boolean;
  scheduleDays: DayOfWeek[];
  scheduleFrom: string | null;
  scheduleTo: string | null;
  tatMinValue: number | null;
  tatMinUnit: TatUnit | null;
  tatMaxValue: number | null;
  tatMaxUnit: TatUnit | null;
  /**
   * Notes → "Useful For" (rich-text HTML). Present only when the caller asks
   * for `includeSampleInfo` (the Create-Order Diagnostic Items sample popup).
   */
  usefulFor?: string | null;
  /**
   * "Sample Handling Instructions" of the sample named by `sampleName`, read
   * live from Master Data (see `resolveSampleHandlingInstructions`);
   * `includeSampleInfo` only.
   */
  sampleHandlingInstructions?: string | null;
}

/** The scope/actor a source Master Data test is materialized into. */
interface ImportTarget {
  tenantId: string;
  branchId: string;
  sourceMasterDataId: string;
  /** The pricing list the copy belongs to (each list owns its rows). */
  listId: string;
  /**
   * The target list's pricing config — drives the copied row's `listPrice`
   * (default→MSRP, PERCENTAGE→formula, CUSTOMIZED→source column copied as-is).
   */
  list: ListPricingConfig;
  actorId: string | null;
}

/**
 * Source keys that are re-derived (never copied) or folded into `configSnapshot`
 * when materializing a branch lab test from a composed Master Data test.
 */
const BRANCH_TEST_DROP_KEYS = [
  'id',
  'tenantId',
  'branchId',
  'masterDataId',
  'source',
  // Master Data provenance columns that don't exist on BranchLabTest — must be
  // dropped or Prisma rejects them as unknown args on create/update. (Most
  // master-only columns are now also filtered by the BranchLabTest scalar-field
  // whitelist in extractScalars; these stay listed as documentation.)
  'clonedFromId',
  'templateSyncedAt',
  'sourceMasterLabTestId',
  'versionHistory',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'samples',
  'resultParams',
  // `LabTest.approvalWorkflow` (added 2026-09-06) has no counterpart on
  // BranchLabTest — the existing `approvalWorkflowId` field is a different,
  // older concept (a nullable logical ref, matching pdfSettingsId/
  // imageSettingsId), not this new enum. Without this drop, Prisma rejected
  // every import/sync as an "Unknown argument `approvalWorkflow`" — every
  // test in every tenant was blocked from being imported into a branch's Lab
  // Test List. Bug fixed 2026-09-07; revisit if/when a real branch-level
  // approval-workflow field is added.
  'approvalWorkflow',
  // LabTest-only columns with no BranchLabTest counterpart — dropped so Prisma
  // doesn't reject import/sync with "Unknown argument …".
  // NOTE: `isBillOnlyTest` and `isSampleFlow` were removed from this list
  // (2026-10-14) — BranchLabTest now has its own copies, so they propagate from
  // the source test on import/sync (the order/accession workflow reads them at
  // the branch level). `isOutsource`/`isOverrideAllowed` still have no branch
  // counterpart and stay dropped.
  'isOutsource',
  'isOverrideAllowed',
];

/**
 * A branch's operational **Lab Test List** — materialized, independent snapshots
 * copied from the branch's Master Data lab tests. Tenant-scoped + branch-level;
 * tenant/branch come from the JWT (never the body). Import copies selected Master
 * Data tests (deep clinical config folded into `configSnapshot`); sync overwrites
 * copies from their source; edits here never propagate back to Master Data.
 * Prisma-direct; multi-row writes run in `withTenant` transactions. Source rows
 * are always composed BEFORE opening a `withTenant` tx (nested service reads need
 * the per-op RLS GUC, which a `withTenant` connection does not expose to them).
 */
@Injectable()
export class BranchLabTestService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly masterDataService: MasterDataService,
    private readonly labTestService: LabTestService,
    private readonly listService: BranchLabTestListService,
  ) {}

  /**
   * Hook this service into the Business Admin → Branch Master Data propagation
   * (`LabTestService.propagateTestToAllBranches`) so an edit also reaches the
   * Lab Test List. Registered here (not injected the other way) because this
   * service already depends on `LabTestService`.
   */
  onModuleInit(): void {
    this.labTestService.registerBranchListRefresher((p) =>
      this.refreshListCopiesFromBranchTest(p),
    );
  }

  /**
   * Refresh EVERY Lab Test List row of a branch (all lists, user duplicates
   * included) that was copied from a Branch Master Data test just updated by a
   * Business Admin edit. Same snapshot rules as {@link syncFromMasterData}
   * (`buildSyncData`: business-owned scalars + `configSnapshot` re-snapshotted),
   * except branch customisations survive, mirroring the Master Data propagation:
   * - the branch-editable fields ({@link BRANCH_EDITABLE_TEST_KEYS}) are kept;
   *   TAT follows the existing inherit rule (taken only when not customised);
   * - `listPrice` is recomputed per the list's pricing type (Walk-in → MSRP,
   *   PERCENTAGE → formula; CUSTOMIZED lists never touched) but only if the row
   *   still holds the price the previous Master Data produced (not customised);
   * - `isActive` follows Business Admin only when it actually changed there, so a
   *   branch that disabled a row isn't silently re-enabled by an unrelated edit.
   * @returns how many list rows were updated
   */
  async refreshListCopiesFromBranchTest(params: {
    tenantId: string;
    branchId: string;
    branchMasterDataId: string;
    branchTestId: string;
    prevCopy: LabTest;
    actorId: string | null;
  }): Promise<number> {
    const { tenantId, branchId, branchMasterDataId, branchTestId, prevCopy } =
      params;
    // Composed BEFORE opening the tx (nested reads need the per-op RLS GUC).
    const source = await this.labTestService.findById(
      branchMasterDataId,
      branchTestId,
      tenantId,
    );
    const rows = await this.prisma.branchLabTest.findMany({
      where: {
        tenantId,
        branchId,
        sourceLabTestId: branchTestId,
        deletedAt: null,
      },
      include: { list: true },
    });
    if (rows.length === 0) return 0;

    const prevScalars = this.extractScalars(
      prevCopy as unknown as LabTestWithChildren,
    ).scalars as unknown as SourcePriceColumns;
    const prevTat = pickTat(prevCopy);
    const nextTat = pickTat(source);
    const editable = new Set<string>(BRANCH_EDITABLE_TEST_KEYS);

    const updates = rows.flatMap((row) => {
      const { list } = row;
      if (!list) return [];
      const data = this.buildSyncData(source, params.actorId, list);
      for (const key of Object.keys(data)) {
        if (editable.has(key)) delete (data as Record<string, unknown>)[key];
      }
      if (shouldInheritTat(pickTat(row), prevTat, nextTat)) {
        Object.assign(data, nextTat);
      }
      const prevListPrice = resolveSyncListPrice(prevScalars, list);
      if (prevListPrice !== null && row.listPrice !== prevListPrice) {
        delete data.listPrice; // branch customised this list price — keep it
      }
      if (source.isActive === prevCopy.isActive) delete data.isActive;
      return [{ id: row.id, data }];
    });
    if (updates.length === 0) return 0;

    await this.prisma.withTenant(tenantId, async (tx) => {
      for (const { id, data } of updates) {
        await tx.branchLabTest.update({ where: { id }, data });
      }
    });
    return updates.length;
  }

  /**
   * Persist-import the selected Master Data lab tests into the active branch's
   * Lab Test List. Each source (of the branch's 1:1 master data) is deep-copied
   * as the group's imported original (`isDefault=true`, `isDuplicate=false`) with
   * a fresh id and its clinical children snapshotted into `configSnapshot`.
   * Idempotent: a source whose variant group already has an active row (matched
   * by `sourceLabTestId`) is skipped, as is any id not found in the branch's
   * master data. Copies run in one transaction.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param actorId person id recorded as created/updated-by (or null)
   * @param dto the source lab-test ids to import, plus an optional target `listId`
   * @returns counts of copied vs skipped tests
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   * @throws BranchLabTestListNotFoundException if `dto.listId` doesn't belong to this branch
   */
  async importFromMasterData(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    dto: ImportBranchLabTestsDto,
  ): Promise<BranchLabTestImportResult> {
    const masterData = await this.masterDataService.findByBranch(
      branchId,
      tenantId,
    );
    const targetList = await this.resolveTargetList(
      tenantId,
      branchId,
      actorId,
      dto.listId,
    );
    const plan = await this.buildImportPlan(
      masterData.id,
      tenantId,
      branchId,
      targetList,
      actorId,
      dto.labTestIds,
    );
    await this.writeImportPlan(tenantId, plan.toCreate, plan.toUpdate);
    return {
      copied: plan.toCreate.length,
      updated: plan.toUpdate.length,
      skipped: plan.skipped,
    };
  }

  /**
   * Import every Master Data lab test matching the given search/classification
   * filters (server-resolved — no client-supplied id list) into the active
   * branch's Lab Test List. Mirrors {@link importFromMasterData}'s create/update
   * semantics exactly; the only difference is *which* ids are targeted and that
   * writes commit in fixed-size batches (not one transaction) so a "select all"
   * spanning thousands of rows can't become a single all-or-nothing write —
   * failures are isolated to their own batch (same pattern as `LabTestService.
   * importXlsx`'s `WRITE_BATCH_SIZE`).
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param actorId person id recorded as created/updated-by (or null)
   * @param dto the search/classification filters (mirrors the import-picker's
   *   "Available to Add" query) plus an optional target `listId`
   * @returns counts of copied vs updated tests (no "skipped" — every matched id
   *   is by definition a real Master Data test)
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   * @throws BranchLabTestListNotFoundException if `dto.listId` doesn't belong to this branch
   */
  async importFromMasterDataByFilter(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    dto: {
      search?: string;
      department?: string;
      category?: string;
      subCategory?: string;
      listId?: string;
    },
  ): Promise<BranchLabTestImportResult> {
    const masterData = await this.masterDataService.findByBranch(
      branchId,
      tenantId,
    );
    const targetList = await this.resolveTargetList(
      tenantId,
      branchId,
      actorId,
      dto.listId,
    );
    // Same matching logic as the "Available to Add" listing endpoint — exclude
    // sources already copied into this exact target list.
    const where = await this.masterDataService.buildImportableLabTestWhere(
      masterData.id,
      tenantId,
      dto.search,
      {
        department: dto.department,
        category: dto.category,
        subCategory: dto.subCategory,
      },
      [targetList.id],
    );
    const matches = await this.prisma.labTest.findMany({
      where,
      select: { id: true },
    });
    const ids = matches.map((m) => m.id);

    let copied = 0;
    let updated = 0;
    const WRITE_BATCH_SIZE = 25;
    for (let i = 0; i < ids.length; i += WRITE_BATCH_SIZE) {
      const batchIds = ids.slice(i, i + WRITE_BATCH_SIZE);
      const plan = await this.buildImportPlan(
        masterData.id,
        tenantId,
        branchId,
        targetList,
        actorId,
        batchIds,
      );
      await this.writeImportPlan(tenantId, plan.toCreate, plan.toUpdate);
      copied += plan.toCreate.length;
      updated += plan.toUpdate.length;
    }
    return { copied, updated, skipped: 0 };
  }

  /**
   * "Import / Sync All List" → Import: copy the chosen Master Data lab tests into
   * several of this branch's pricing lists in one call. Each list is topped up
   * only with the sources it is **missing** — existing rows are never touched
   * (that is Sync's job), so importing into {A, B} when a test already lives in B
   * creates it in A and leaves B unchanged. The per-list copies are independent
   * `BranchLabTest` rows, so there is no cross-list duplication.
   * @param tenantId tenant scope
   * @param branchId resolved target branch (validated by the controller)
   * @param actorId person id recorded as created-by (or null)
   * @param dto the target `listIds` plus either explicit `labTestIds` or a `filter`
   * @returns per-list and total `{ copied, skipped }`
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   * @throws BranchLabTestListNotFoundException if any `listId` isn't this branch's
   */
  async bulkImportIntoLists(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    dto: BulkImportBranchLabTestsDto,
  ): Promise<BulkImportIntoListsResult> {
    const masterData = await this.masterDataService.findByBranch(
      branchId,
      tenantId,
    );
    const lists = [...new Set(dto.listIds)];
    // Validate every target list belongs to this branch up front, so a bad id
    // fails before any list is written (no partial import).
    for (const listId of lists) {
      await this.listService.findById(listId, tenantId, branchId);
    }

    // Resolve the source Master Data lab-test ids: explicit grid picks, or every
    // row the union-availability grid would show for these lists.
    let sourceIds: string[];
    if (dto.labTestIds?.length) {
      sourceIds = [...new Set(dto.labTestIds)];
    } else {
      const where = await this.masterDataService.buildImportableLabTestWhere(
        masterData.id,
        tenantId,
        dto.filter?.search,
        {
          department: dto.filter?.department,
          category: dto.filter?.category,
          subCategory: dto.filter?.subCategory,
        },
        lists,
      );
      const matches = await this.prisma.labTest.findMany({
        where,
        select: { id: true },
      });
      sourceIds = matches.map((m) => m.id);
    }

    if (sourceIds.length === 0) {
      return {
        results: lists.map((listId) => ({ listId, copied: 0, skipped: 0 })),
        totals: { copied: 0, skipped: 0 },
      };
    }

    // One membership query across all target lists → which sources each already
    // holds, so we only create the missing ones (create-only, existing untouched).
    const existing = await this.prisma.branchLabTest.findMany({
      where: {
        tenantId,
        branchId,
        listId: { in: lists },
        deletedAt: null,
        sourceLabTestId: { in: sourceIds },
      },
      select: { listId: true, sourceLabTestId: true },
    });
    const membership = new Map<string, Set<string>>();
    for (const r of existing) {
      if (!r.listId || !r.sourceLabTestId) continue;
      const set = membership.get(r.listId) ?? new Set<string>();
      set.add(r.sourceLabTestId);
      membership.set(r.listId, set);
    }

    const results: BulkImportListResult[] = [];
    let totalCopied = 0;
    let totalSkipped = 0;
    for (const listId of lists) {
      const present = membership.get(listId) ?? new Set<string>();
      const missing = sourceIds.filter((id) => !present.has(id));
      let copied = 0;
      if (missing.length > 0) {
        // Only missing ids are passed, so the import plan is all-create (no
        // re-snapshot of existing rows).
        const r = await this.importFromMasterData(tenantId, branchId, actorId, {
          labTestIds: missing,
          listId,
        });
        copied = r.copied;
      }
      const skipped = sourceIds.length - copied;
      results.push({ listId, copied, skipped });
      totalCopied += copied;
      totalSkipped += skipped;
    }
    return { results, totals: { copied: totalCopied, skipped: totalSkipped } };
  }

  /**
   * Resolve the list an import/sync should target: the default (Walk-in) list
   * is always ensured to exist first (every master-data-driven flow bootstraps
   * it as a side effect), then the given `listId` is used if present —
   * `findById` validates it belongs to this branch (throws otherwise) — or the
   * just-ensured default list otherwise.
   */
  private async resolveTargetList(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    listId?: string,
  ) {
    const defaultList = await this.listService.getOrCreateDefaultList(
      tenantId,
      branchId,
      actorId,
    );
    return listId
      ? await this.listService.findById(listId, tenantId, branchId)
      : defaultList;
  }

  /**
   * Resolve a set of Master Data lab-test ids into create/update payloads for
   * the target list: a source already copied into it (matched by
   * `sourceLabTestId`) is re-snapshotted (UPDATE); a new one is materialized
   * (CREATE). Shared by {@link importFromMasterData} (client-picked ids) and
   * {@link importFromMasterDataByFilter} (server-resolved ids, processed batch
   * by batch) so both stay byte-for-byte identical in their copy semantics.
   */
  private async buildImportPlan(
    masterDataId: string,
    tenantId: string,
    branchId: string,
    targetList: ListPricingConfig & { id: string },
    actorId: string | null,
    candidateIds: string[],
  ): Promise<{
    toCreate: Prisma.BranchLabTestUncheckedCreateInput[];
    toUpdate: { id: string; data: Prisma.BranchLabTestUncheckedUpdateInput }[];
    skipped: number;
  }> {
    const validSources = await this.prisma.labTest.findMany({
      where: {
        id: { in: candidateIds },
        masterDataId,
        tenantId,
        deletedAt: null,
      },
      select: { id: true },
    });
    const validIds = validSources.map((s) => s.id);
    // Existing rows in the target list for these sources are UPDATED
    // (re-snapshot); new ones are ADDED — never duplicated (Phase 1: update
    // existing / add new / no dup).
    const existing = await this.prisma.branchLabTest.findMany({
      where: {
        tenantId,
        branchId,
        listId: targetList.id,
        deletedAt: null,
        sourceLabTestId: { in: validIds },
      },
      select: { id: true, sourceLabTestId: true },
    });
    const existingBySource = new Map(
      existing.map((t) => [t.sourceLabTestId, t.id] as const),
    );

    const toCreate: Prisma.BranchLabTestUncheckedCreateInput[] = [];
    const toUpdate: {
      id: string;
      data: Prisma.BranchLabTestUncheckedUpdateInput;
    }[] = [];
    const skipped = candidateIds.length - validIds.length;
    for (const id of validIds) {
      const source = await this.labTestService.findById(
        masterDataId,
        id,
        tenantId,
      );
      const existingId = existingBySource.get(id);
      if (existingId) {
        toUpdate.push({
          id: existingId,
          data: this.buildSyncData(source, actorId, targetList),
        });
      } else {
        toCreate.push(
          this.buildImportData(source, {
            tenantId,
            branchId,
            sourceMasterDataId: masterDataId,
            listId: targetList.id,
            list: targetList,
            actorId,
          }),
        );
      }
    }
    return { toCreate, toUpdate, skipped };
  }

  /** Apply a resolved create/update plan in one transaction. */
  private async writeImportPlan(
    tenantId: string,
    toCreate: Prisma.BranchLabTestUncheckedCreateInput[],
    toUpdate: { id: string; data: Prisma.BranchLabTestUncheckedUpdateInput }[],
  ): Promise<void> {
    if (!toCreate.length && !toUpdate.length) return;
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        for (const data of toCreate) {
          await tx.branchLabTest.create({ data });
        }
        for (const u of toUpdate) {
          await tx.branchLabTest.update({
            where: { id: u.id },
            data: u.data,
          });
        }
      });
    } catch (e) {
      this.rethrowConflict(e);
      throw e;
    }
  }

  /**
   * Reconcile a branch's **Lab Test List** against its Master Data. Master Data
   * (the branch's 1:1 master data) is the source of truth, and two operations are
   * applied against the target list:
   * - **UPDATE** — an existing imported original whose source still exists is
   *   re-snapshotted (parent fields + clinical snapshot overwritten; branch-level
   *   edits discarded — agreed overwrite contract).
   * - **DELETE** — an imported original whose source no longer exists in Master
   *   Data (removed/soft-deleted, or a dangling `sourceLabTestId`) is soft-deleted,
   *   promoting a sibling to default if needed.
   *
   * Sync deliberately does **not** ADD tests — adding a Master Data test to a list
   * is "Import from Master Data" ({@link importFromMasterData}). So `created` is
   * always 0 (the field is kept for a result shape shared with import).
   *
   * User duplicates (`isDuplicate=true`) are never touched. Writes commit in
   * fixed-size batches and a batch that fails is counted (`failed`) and skipped so
   * the rest of the sync still runs (partial-failure tolerant). `onProgress`, when
   * given, is fed PREPARING/REMOVING/TESTS events for the background sync-job dialog.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param actorId person id recorded as created/updated-by (or null)
   * @param dto optional subset of existing copy ids to reconcile (omit = all
   *   copies in the list) and an optional target `listId` (omit = Walk-in)
   * @param onProgress optional progress listener (background sync job)
   * @returns counts of created (always 0) / updated / deleted copies and failed-batch items
   * @throws MasterDataNotMappedToBranchException if the branch has no master data
   * @throws BranchLabTestListNotFoundException if `dto.listId` doesn't belong to this branch
   */
  async syncFromMasterData(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    dto: SyncBranchLabTestsDto,
    onProgress?: MasterDataSyncProgressListener,
  ): Promise<BranchLabTestSyncResult> {
    const masterData = await this.masterDataService.findByBranch(
      branchId,
      tenantId,
    );
    // The default (Walk-in) list is always ensured first, same as import.
    const targetList = await this.resolveTargetList(
      tenantId,
      branchId,
      actorId,
      dto.listId,
    );

    // Source of truth: the branch Master Data's currently-active lab tests.
    const sources = await this.prisma.labTest.findMany({
      where: { masterDataId: masterData.id, tenantId, deletedAt: null },
      select: { id: true },
    });
    const sourceIds = new Set(sources.map((s) => s.id));

    // Existing imported originals in the target list (duplicates are left alone).
    const copyWhere: Prisma.BranchLabTestWhereInput = {
      tenantId,
      branchId,
      listId: targetList.id,
      deletedAt: null,
      isDuplicate: false,
    };
    if (dto.branchLabTestIds?.length) {
      copyWhere.id = { in: dto.branchLabTestIds };
    }
    const copies = await this.prisma.branchLabTest.findMany({
      where: copyWhere,
      select: { id: true, sourceLabTestId: true, isDefault: true },
    });
    const toUpdate = copies.filter(
      (c) => c.sourceLabTestId && sourceIds.has(c.sourceLabTestId),
    );
    const toDelete = copies.filter(
      (c) => !c.sourceLabTestId || !sourceIds.has(c.sourceLabTestId),
    );

    const total = toUpdate.length;
    await onProgress?.({
      type: 'tests-planned',
      total,
      toUpdate: toUpdate.length,
      toCreate: 0,
    });

    // Sync never ADDS a new test — that is "Import from Master Data". It only
    // re-snapshots existing copies (UPDATE) and removes copies whose source is
    // gone from Master Data (DELETE). `created` stays 0 (kept for a stable result
    // shape shared with the import flow).
    const created = 0;
    let updated = 0;
    let deleted = 0;
    let failed = 0;
    // Batched (not one transaction): bounds each tx so a large reconcile can't
    // exceed Prisma's timeout, and a failing batch is isolated (its items are
    // counted and skipped) instead of discarding the whole sync.
    const BATCH = 25;

    // ── DELETE ───────────────────────────────────────────────────────────────
    await onProgress?.({
      type: 'phase',
      phase: 'REMOVING',
      count: toDelete.length,
    });
    for (let i = 0; i < toDelete.length; i += BATCH) {
      const batch = toDelete.slice(i, i + BATCH);
      try {
        await this.prisma.withTenant(tenantId, async (tx) => {
          for (const d of batch) {
            await tx.branchLabTest.update({
              where: { id: d.id },
              data: { deletedAt: new Date(), updatedBy: actorId },
            });
            if (d.isDefault && d.sourceLabTestId) {
              const sibling = await tx.branchLabTest.findFirst({
                where: {
                  tenantId,
                  branchId,
                  sourceLabTestId: d.sourceLabTestId,
                  deletedAt: null,
                },
                orderBy: { createdAt: 'asc' },
              });
              if (sibling) {
                await tx.branchLabTest.update({
                  where: { id: sibling.id },
                  data: { isDefault: true },
                });
              }
            }
          }
        });
        deleted += batch.length;
      } catch {
        failed += batch.length;
      }
    }

    // ── UPDATE ─────────────────────────────────────────────────────────────────
    await onProgress?.({ type: 'phase', phase: 'TESTS' });
    let processed = 0;
    for (let i = 0; i < toUpdate.length; i += BATCH) {
      const batch = toUpdate.slice(i, i + BATCH);
      try {
        // Sources are composed BEFORE opening the tx: the nested service reads
        // need the per-op RLS GUC, which a `withTenant` connection does not expose.
        const composed = await Promise.all(
          batch.map(async (c) => ({
            id: c.id,
            source: await this.labTestService.findById(
              masterData.id,
              c.sourceLabTestId!,
              tenantId,
            ),
          })),
        );
        await this.prisma.withTenant(tenantId, async (tx) => {
          for (const { id, source } of composed) {
            await tx.branchLabTest.update({
              where: { id },
              data: this.buildSyncData(source, actorId, targetList),
            });
          }
        });
        updated += batch.length;
      } catch {
        // A source vanished mid-sync or the batch write failed — count and continue.
        failed += batch.length;
      }
      processed += batch.length;
      await onProgress?.({ type: 'tests-processed', processed });
    }
    // Final tick so the progress bar/batch table reach 100% even when total is 0.
    await onProgress?.({ type: 'tests-processed', processed: total });

    return { created, updated, deleted, failed };
  }

  /**
   * List the branch's Lab Test List (paginated). Supports a case-insensitive
   * `search` on testName/testCode and an active `status` filter.
   * @param tenantId tenant scope
   * @param branchId active branch
   * @param query pagination + filters
   * @param options `isDefaultOnly` keeps only each group's default row — the one
   *   order creation uses (B2B Lab List view); omitted = every row (branch admin)
   */
  async findAll(
    tenantId: string,
    branchId: string,
    query: ListBranchLabTestsQueryDto,
    options: { isDefaultOnly?: boolean } = {},
  ): Promise<PaginatedResult<BranchLabTestListRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.BranchLabTestWhereInput = {
      tenantId,
      branchId,
      deletedAt: null,
    };
    if (options.isDefaultOnly) {
      where.isDefault = true;
    }
    // Scope to a specific pricing list (a tab). Omitted = the branch's Walk-in list.
    where.listId =
      query.listId ?? (await this.resolveListId(tenantId, branchId));
    const term = query.search?.trim();
    if (term) {
      where.OR = [
        { testName: { contains: term, mode: 'insensitive' } },
        { testCode: { contains: term, mode: 'insensitive' } },
      ];
    }
    if (query.status) {
      where.isActive = query.status === 'ACTIVE';
    }
    const [data, total] = await Promise.all([
      this.prisma.branchLabTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        // `id` breaks name ties, so paging never repeats or skips a row.
        orderBy: [{ testName: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.branchLabTest.count({ where }),
    ]);
    const [deptNames, catNames, subCatNames] = await Promise.all([
      this.resolveNames(
        'department',
        tenantId,
        data.map((t) => t.departmentId),
      ),
      this.resolveNames(
        'category',
        tenantId,
        data.map((t) => t.categoryId),
      ),
      this.resolveNames(
        'subCategory',
        tenantId,
        data.map((t) => t.subCategoryId),
      ),
    ]);
    const enriched: BranchLabTestListRow[] = data.map((t) => ({
      ...t,
      departmentName: this.nameOf(deptNames, t.departmentId),
      categoryName: this.nameOf(catNames, t.categoryId),
      subCategoryName: this.nameOf(subCatNames, t.subCategoryId),
      sampleSummary:
        (t.configSnapshot as unknown as BranchLabTestConfigSnapshot)?.samples
          ?.map((s) => s.sampleType)
          .filter(Boolean)
          .join(', ') || null,
    }));
    return { data: enriched, total, page, limit };
  }

  /**
   * Resolve a set of classification ids to a `id → name` map (tenant-scoped).
   * Used to denormalise department/category/sub-category names into list rows.
   */
  private async resolveNames(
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

  /** Look up a resolved name by (possibly null) id. */
  private nameOf(map: Map<string, string>, id: string | null): string | null {
    return id ? (map.get(id) ?? null) : null;
  }

  /**
   * Lightweight `{ id, name, price, sampleType, isFasting }` options for the
   * Create-Order lab-test selector. Returns the branch's **active default-variant**
   * rows only (one orderable row per variant group), so a selected id is directly
   * usable as an order item's `branchLabTestId`. `price` is the list price
   * (`priceMsrp`, minor units); `sampleName`/`sampleType`/`isFasting` come from the
   * first sample in `configSnapshot` — all feed the form's Diagnostic Items table
   * (`sampleName` e.g. "Blood (EDTA)", `sampleType` e.g. "Blood"). Supports a
   * case-insensitive `search` on testName.
   *
   * `preferredOnly` narrows to `isPreferenceTest: true` when set AND no
   * `search` term is given — used by the Create-Order picker, whose unsearched
   * view should default to the branch's curated "preferred" tests rather than
   * the full catalogue; typing a search term lifts the narrowing so any test
   * can still be found by name. This endpoint is shared by several other
   * pickers (finance report filters, accession, lab adapters, order console)
   * that must keep seeing the full catalogue, so the narrowing is opt-in, not
   * a change in the default — omitting `preferredOnly` reproduces the prior
   * unfiltered behaviour exactly.
   *
   * `includeAka` widens `search` to also match the test's AKA ("also known as")
   * name, so the Create-Order picker finds a test by either name. Opt-in like
   * `preferredOnly`, so the other pickers keep their name-only search.
   *
   * `includeSampleInfo` adds `usefulFor` and the shown sample's
   * `sampleHandlingInstructions` (read live from Master Data — see
   * `resolveSampleHandlingInstructions`) to every option, for the Create-Order
   * sample popup. Opt-in so the other pickers keep their lean payload (and skip
   * the extra lookup).
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param filters optional search + offset pagination
   * @returns full option array when `page` is omitted, else a paginated envelope
   */
  async findOptions(
    tenantId: string,
    branchId: string,
    filters: {
      search?: string;
      page?: number;
      limit?: number;
      listId?: string;
      preferredOnly?: boolean;
      includeAka?: boolean;
      includeSampleInfo?: boolean;
      includeInactive?: boolean;
    } = {},
  ): Promise<
    Array<BranchLabTestOption> | PaginatedResult<BranchLabTestOption>
  > {
    const where: Prisma.BranchLabTestWhereInput = {
      tenantId,
      branchId,
      deletedAt: null,
      isDefault: true,
      // Scope to the resolved pricing list (Create-Order) — omitted = Walk-in.
      listId: filters.listId ?? (await this.resolveListId(tenantId, branchId)),
    };
    // Active-only by default; `includeInactive` (Order Console) keeps non-deleted inactive rows.
    if (!filters.includeInactive) {
      where.isActive = true;
    }
    const term = filters.search?.trim();
    if (term) {
      // Match `testName`, and the `aka` name too when `includeAka` is set.
      where.OR = filters.includeAka
        ? [
            { testName: { contains: term, mode: 'insensitive' } },
            { aka: { contains: term, mode: 'insensitive' } },
          ]
        : [{ testName: { contains: term, mode: 'insensitive' } }];
    } else if (filters.preferredOnly) {
      where.isPreferenceTest = true;
    }

    const select = {
      id: true,
      testName: true,
      listPrice: true,
      emergencyPrice: true,
      isAllowDiscounts: true,
      isBillOnlyTest: true,
      configSnapshot: true,
      scheduleDays: true,
      scheduleFrom: true,
      scheduleTo: true,
      tatMinValue: true,
      tatMinUnit: true,
      tatMaxValue: true,
      tatMaxUnit: true,
      usefulFor: true,
      sourceLabTestId: true,
      ...AGE_RESTRICTION_SELECT,
    } as const;
    const orderBy = { testName: 'asc' } as const;
    const toOption = (
      r: BranchLabTestAgeRestriction & {
        id: string;
        testName: string;
        listPrice: number;
        emergencyPrice: number;
        isAllowDiscounts: boolean;
        isBillOnlyTest: boolean;
        configSnapshot: Prisma.JsonValue;
        scheduleDays: DayOfWeek[];
        scheduleFrom: string | null;
        scheduleTo: string | null;
        tatMinValue: number | null;
        tatMinUnit: TatUnit | null;
        tatMaxValue: number | null;
        tatMaxUnit: TatUnit | null;
        usefulFor: string | null;
        sourceLabTestId: string | null;
      },
      handling?: Map<string, string | null>,
    ): BranchLabTestOption => {
      const sample = (
        r.configSnapshot as unknown as BranchLabTestConfigSnapshot
      )?.samples?.[0];
      return {
        id: r.id,
        name: r.testName,
        price: r.listPrice,
        emergencyPrice: r.emergencyPrice,
        sampleName: sample?.sampleName ?? null,
        sampleType: sample?.sampleType ?? null,
        isFasting: sample?.isFastingRequired ?? false,
        isAllowDiscounts: r.isAllowDiscounts,
        isBillOnlyTest: r.isBillOnlyTest,
        scheduleDays: r.scheduleDays,
        scheduleFrom: r.scheduleFrom,
        scheduleTo: r.scheduleTo,
        tatMinValue: r.tatMinValue,
        tatMinUnit: r.tatMinUnit,
        tatMaxValue: r.tatMaxValue,
        tatMaxUnit: r.tatMaxUnit,
        isAgeRestricted: r.isAgeRestricted,
        minAgeValue: r.minAgeValue,
        minAgeUnit: r.minAgeUnit,
        maxAgeValue: r.maxAgeValue,
        maxAgeUnit: r.maxAgeUnit,
        ...(filters.includeSampleInfo && {
          usefulFor: r.usefulFor,
          sampleHandlingInstructions: handling?.get(r.id) ?? null,
        }),
      };
    };

    if (filters.page === undefined) {
      const rows = await this.prisma.branchLabTest.findMany({
        where,
        select,
        orderBy,
      });
      const handling = filters.includeSampleInfo
        ? await this.resolveSampleHandlingInstructions(tenantId, rows)
        : undefined;
      return rows.map((r) => toOption(r, handling));
    }

    const page = filters.page;
    const limit = filters.limit ?? 20;
    const [rows, total] = await Promise.all([
      this.prisma.branchLabTest.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.branchLabTest.count({ where }),
    ]);
    const handling = filters.includeSampleInfo
      ? await this.resolveSampleHandlingInstructions(tenantId, rows)
      : undefined;
    return {
      data: rows.map((r) => toOption(r, handling)),
      total,
      page,
      limit,
    };
  }

  /**
   * Live "Sample Handling Instructions" for branch Lab Test List copies — the
   * Create-Order Diagnostic Items sample popup.
   *
   * A copy's `configSnapshot` is frozen at its last Sync, so the value is read
   * live from Master Data instead: the copy's Tenant Master Data test first
   * (`sourceLabTestId` → Branch Master Data test → `sourceMasterLabTestId`),
   * then its Branch Master Data test, taking the active sample whose name
   * matches the row's shown sample (`configSnapshot.samples[0]`). With no
   * matching live sample the snapshot value is kept. Batched: three queries in
   * two round trips for the whole page, whatever its size.
   * @param tenantId tenant scope (from JWT)
   * @param rows list copies (`id`, `sourceLabTestId`, `configSnapshot`)
   * @returns copy id → instructions (`null` when none) — an entry for every row
   */
  async resolveSampleHandlingInstructions(
    tenantId: string,
    rows: Array<{
      id: string;
      sourceLabTestId: string | null;
      configSnapshot: Prisma.JsonValue;
    }>,
  ): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>();
    if (rows.length === 0) return result;

    const sourceIds = [
      ...new Set(
        rows
          .map((r) => r.sourceLabTestId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    // Branch Master Data tests the copies were snapshotted from (incl. a
    // soft-deleted one, so its tenant link is still followed).
    const branchTests = sourceIds.length
      ? await this.prisma.labTest.findMany({
          where: { tenantId, id: { in: sourceIds } },
          select: { id: true, sourceMasterLabTestId: true, deletedAt: true },
        })
      : [];
    const branchTestById = new Map(branchTests.map((t) => [t.id, t]));
    const tenantIds = [
      ...new Set(
        branchTests
          .map((t) => t.sourceMasterLabTestId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const candidateIds = [
      ...new Set([...branchTests.map((t) => t.id), ...tenantIds]),
    ];

    // `LabTestSample` has no Prisma relation to `LabTest`, so the tenant tests'
    // liveness is a separate (parallel) query.
    const [activeTenantTests, samples] = candidateIds.length
      ? await Promise.all([
          tenantIds.length
            ? this.prisma.labTest.findMany({
                where: { tenantId, id: { in: tenantIds }, deletedAt: null },
                select: { id: true },
              })
            : Promise.resolve([] as Array<{ id: string }>),
          this.prisma.labTestSample.findMany({
            where: {
              tenantId,
              labTestId: { in: candidateIds },
              deletedAt: null,
            },
            select: {
              labTestId: true,
              sampleName: true,
              sampleHandlingInstructions: true,
            },
            // Deterministic pick when a test has two same-named samples.
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
          }),
        ])
      : [[] as Array<{ id: string }>, [] as MasterSampleRow[]];
    const activeTenantIds = new Set(activeTenantTests.map((t) => t.id));
    const samplesByTestId = new Map<string, MasterSampleRow[]>();
    for (const sample of samples) {
      const list = samplesByTestId.get(sample.labTestId) ?? [];
      list.push(sample);
      samplesByTestId.set(sample.labTestId, list);
    }

    for (const r of rows) {
      const snapshotSample = (
        r.configSnapshot as unknown as BranchLabTestConfigSnapshot
      )?.samples?.[0];
      const branchTest = r.sourceLabTestId
        ? branchTestById.get(r.sourceLabTestId)
        : undefined;
      const candidateTestIds: string[] = [];
      if (
        branchTest?.sourceMasterLabTestId &&
        activeTenantIds.has(branchTest.sourceMasterLabTestId)
      ) {
        candidateTestIds.push(branchTest.sourceMasterLabTestId);
      }
      if (branchTest && !branchTest.deletedAt) {
        candidateTestIds.push(branchTest.id);
      }
      result.set(
        r.id,
        pickSampleHandlingInstructions({
          sampleName: snapshotSample?.sampleName,
          snapshotValue: snapshotSample?.sampleHandlingInstructions,
          candidateTestIds,
          samplesByTestId,
        }),
      );
    }
    return result;
  }

  /**
   * Fetch one branch lab test (with its `configSnapshot`) scoped to tenant+branch.
   * @throws BranchLabTestNotFoundException if missing/soft-deleted/other branch
   */
  async findById(
    id: string,
    tenantId: string,
    branchId: string,
  ): Promise<BranchLabTest> {
    const row = await this.prisma.branchLabTest.findFirst({
      where: { id, tenantId, branchId, deletedAt: null },
    });
    if (!row) {
      throw new BranchLabTestNotFoundException(id);
    }
    return row;
  }

  /**
   * Edit a branch lab test's branch-tunable fields (pricing, flags, TAT, notes,
   * display, active). Identity/classification/clinical snapshot are not editable
   * here (managed via re-import/sync). Validates price ordering before writing.
   * @throws BranchLabTestNotFoundException if missing
   * @throws ValidationException if the merged prices violate min ≤ max ≤ msrp
   */
  async update(
    id: string,
    tenantId: string,
    branchId: string,
    actorId: string | null,
    dto: UpdateBranchLabTestDto,
  ): Promise<BranchLabTest> {
    const current = await this.findById(id, tenantId, branchId);
    this.assertPriceOrdering({
      priceMsrp: dto.priceMsrp ?? current.priceMsrp,
      priceMaximum: dto.priceMaximum ?? current.priceMaximum,
      priceMinimum: dto.priceMinimum ?? current.priceMinimum,
    });
    return this.prisma.branchLabTest.update({
      where: { id },
      data: { ...dto, updatedBy: actorId },
    });
  }

  /**
   * Bulk-edit branch lab tests: apply per-row branch-tunable changes to the
   * selected ids (all scoped to the caller's tenant + active branch). All
   * existence/invariant checks run before the transaction opens, so if any item
   * is invalid or its `id` can't be resolved, nothing changes.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param actorId person id recorded as updated-by (or null)
   * @param dto the array of per-row edits
   * @returns the number of branch lab tests updated
   * @throws ValidationException on duplicate ids, an empty item, or a broken price ordering
   * @throws BranchLabTestNotFoundException if an `id` doesn't resolve to an active row
   */
  async bulkUpdate(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    dto: BulkEditBranchLabTestsDto,
  ): Promise<BranchLabTestBulkEditResult> {
    const items = dto.data;
    const ids = items.map((i) => i.id);
    if (new Set(ids).size !== ids.length) {
      throw new ValidationException('Duplicate id in payload');
    }

    const edits = items.map((item) => {
      const { id, ...changes } = item;
      const data = this.pickDefined(changes);
      if (Object.keys(data).length === 0) {
        throw new ValidationException(`No changes provided for row ${id}`);
      }
      return { id, changes, data };
    });

    const rows = await this.prisma.branchLabTest.findMany({
      where: { id: { in: ids }, tenantId, branchId, deletedAt: null },
    });
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const missing = ids.find((id) => !rowById.has(id));
    if (missing) {
      throw new BranchLabTestNotFoundException(missing);
    }

    for (const { id, changes } of edits) {
      const row = rowById.get(id)!;
      this.assertPriceOrdering({
        priceMsrp: changes.priceMsrp ?? row.priceMsrp,
        priceMaximum: changes.priceMaximum ?? row.priceMaximum,
        priceMinimum: changes.priceMinimum ?? row.priceMinimum,
      });
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      for (const { id, data } of edits) {
        await tx.branchLabTest.update({
          where: { id },
          data: { ...data, updatedBy: actorId },
        });
      }
    });
    return { updated: edits.length };
  }

  /**
   * Enable/disable a branch lab test in the branch's Lab Test List.
   * @throws BranchLabTestNotFoundException if missing
   */
  async setActive(
    id: string,
    tenantId: string,
    branchId: string,
    actorId: string | null,
    isActive: boolean,
  ): Promise<BranchLabTest> {
    await this.findById(id, tenantId, branchId);
    return this.prisma.branchLabTest.update({
      where: { id },
      data: { isActive, updatedBy: actorId },
    });
  }

  /**
   * Duplicate a branch lab test into an independent, editable variant in the same
   * group (same `sourceLabTestId`). The copy starts as a non-default duplicate
   * (`isDuplicate=true`, `isDefault=false`) so it is untouched by sync; its
   * display name is suffixed " (Copy)". All scalar fields + `configSnapshot` are
   * copied. Single write → per-op RLS.
   * @throws BranchLabTestNotFoundException if the source row is missing
   */
  async duplicate(
    id: string,
    tenantId: string,
    branchId: string,
    actorId: string | null,
  ): Promise<BranchLabTest> {
    const row = await this.findById(id, tenantId, branchId);
    return this.prisma.branchLabTest.create({
      data: this.buildDuplicateData(row, actorId),
    });
  }

  /**
   * Mark a branch lab test as the default of its variant group (used for order
   * creation). Clears `isDefault` on the group's other active rows first, then
   * sets this one — one transaction so the one-default-per-group index holds.
   * @throws BranchLabTestNotFoundException if missing
   */
  async setDefault(
    id: string,
    tenantId: string,
    branchId: string,
    actorId: string | null,
  ): Promise<BranchLabTest> {
    const row = await this.findById(id, tenantId, branchId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      if (row.sourceLabTestId) {
        await tx.branchLabTest.updateMany({
          where: {
            tenantId,
            branchId,
            sourceLabTestId: row.sourceLabTestId,
            deletedAt: null,
            isDefault: true,
            id: { not: id },
          },
          data: { isDefault: false },
        });
      }
      return tx.branchLabTest.update({
        where: { id },
        data: { isDefault: true, updatedBy: actorId },
      });
    });
  }

  /**
   * Soft-delete a branch lab test (removes it from the branch's Lab Test List). If
   * it was the group's default and active siblings remain, one is promoted to
   * default so the group keeps an orderable row.
   * @throws BranchLabTestNotFoundException if missing
   */
  async remove(
    id: string,
    tenantId: string,
    branchId: string,
  ): Promise<BranchLabTest> {
    const row = await this.findById(id, tenantId, branchId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const deleted = await tx.branchLabTest.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      if (row.isDefault && row.sourceLabTestId) {
        const sibling = await tx.branchLabTest.findFirst({
          where: {
            tenantId,
            branchId,
            sourceLabTestId: row.sourceLabTestId,
            deletedAt: null,
          },
          orderBy: { createdAt: 'asc' },
        });
        if (sibling) {
          await tx.branchLabTest.update({
            where: { id: sibling.id },
            data: { isDefault: true },
          });
        }
      }
      return deleted;
    });
  }

  /**
   * What {@link bulkRemove} would do with these rows: which can be deleted, and why
   * the others can't. Changes nothing; feeds the confirmation popup.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param ids the selected rows
   */
  async checkBulkRemove(
    tenantId: string,
    branchId: string,
    ids: string[],
  ): Promise<BulkDeleteCheckResult> {
    return this.prisma.withTenant(
      tenantId,
      async (tx) => {
        const { removable, blocked, missing } = await this.splitByLinks(
          tx,
          tenantId,
          branchId,
          ids,
        );
        return {
          deletable: removable.map(({ id, name, code }) => ({
            id,
            name,
            code,
          })),
          blocked,
          missing,
        };
      },
      BULK_DELETE_TX,
    );
  }

  /**
   * Soft-delete the selected rows that nothing else depends on (see
   * `findLabTestLinks`), and report the ones left in place with the reasons. One
   * transaction: the rows are locked and their links read again first, because an
   * order may have been created since the popup was opened. A group that loses its
   * default gets another variant of the SAME list promoted.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param actorId person id recorded as updated-by (or null)
   * @param ids the selected rows
   * @throws BranchLabTestsNotDeletableException if none of them can be deleted
   */
  async bulkRemove(
    tenantId: string,
    branchId: string,
    actorId: string | null,
    ids: string[],
  ): Promise<BulkDeleteResult> {
    return this.prisma.withTenant(
      tenantId,
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM branch_lab_tests WHERE tenant_id = ${tenantId} AND branch_id = ${branchId} AND id IN (${Prisma.join(ids)}) AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
        const { removable, blocked, missing } = await this.splitByLinks(
          tx,
          tenantId,
          branchId,
          ids,
        );
        if (removable.length === 0) {
          throw new BranchLabTestsNotDeletableException(
            blocked.map((b) => b.id),
            missing,
          );
        }
        const deleted = removable.map((r) => r.id);
        const now = new Date();
        await tx.branchLabTest.updateMany({
          where: { id: { in: deleted }, tenantId, branchId, deletedAt: null },
          data: { deletedAt: now, updatedBy: actorId },
        });
        await this.promoteNewDefaults(tx, tenantId, branchId, removable);
        return { deleted, blocked, missing };
      },
      BULK_DELETE_TX,
    );
  }

  /**
   * Sort the selected ids into rows that are free to delete, rows something still
   * links to, and ids that aren't a live row of this branch.
   */
  private async splitByLinks(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    ids: string[],
  ): Promise<{
    removable: Array<BulkDeleteItem & VariantRow>;
    blocked: BulkDeleteBlockedItem[];
    missing: string[];
  }> {
    const rows = await tx.branchLabTest.findMany({
      where: { id: { in: ids }, tenantId, branchId, deletedAt: null },
      select: {
        id: true,
        testName: true,
        testDisplayName: true,
        testCode: true,
        listId: true,
        sourceLabTestId: true,
        isDefault: true,
      },
      orderBy: [{ testName: 'asc' }, { id: 'asc' }],
    });
    const links = await findLabTestLinks(
      tx,
      tenantId,
      rows.map((r) => r.id),
    );
    const removable: Array<BulkDeleteItem & VariantRow> = [];
    const blocked: BulkDeleteBlockedItem[] = [];
    for (const r of rows) {
      const item = {
        id: r.id,
        name: r.testDisplayName || r.testName,
        code: r.testCode,
      };
      const reasons = links.get(r.id);
      if (reasons) {
        blocked.push({ ...item, reasons });
      } else {
        removable.push({
          ...item,
          listId: r.listId,
          sourceId: r.sourceLabTestId,
          isDefault: r.isDefault,
        });
      }
    }
    const found = new Set(rows.map((r) => r.id));
    return { removable, blocked, missing: ids.filter((id) => !found.has(id)) };
  }

  /** Give each variant group that lost its default a new one from the same list. */
  private async promoteNewDefaults(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    deleted: VariantRow[],
  ): Promise<void> {
    const defaults = deleted.filter((r) => r.isDefault && r.sourceId);
    if (defaults.length === 0) return;
    const remaining = await tx.branchLabTest.findMany({
      where: {
        tenantId,
        branchId,
        deletedAt: null,
        listId: { in: defaults.flatMap((r) => r.listId ?? []) },
        sourceLabTestId: { in: defaults.flatMap((r) => r.sourceId ?? []) },
      },
      select: {
        id: true,
        listId: true,
        sourceLabTestId: true,
        isDefault: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const newDefaults = pickNewDefaults(
      defaults,
      remaining.map((r) => ({ ...r, sourceId: r.sourceLabTestId })),
    );
    if (newDefaults.length > 0) {
      await tx.branchLabTest.updateMany({
        where: { id: { in: newDefaults }, tenantId },
        data: { isDefault: true },
      });
    }
  }

  /**
   * Build the create payload for a branch lab test from a composed Master Data
   * test. Copies all parent scalars, folds the children into `configSnapshot`,
   * and stamps the branch scope + provenance. Public so the branch-lab-panel
   * import can materialize member-test copies with identical semantics.
   * @param source the composed source lab test (with children)
   * @param target branch scope + source master data + actor
   */
  buildImportData(
    source: LabTestWithChildren,
    target: ImportTarget,
  ): Prisma.BranchLabTestUncheckedCreateInput {
    const { scalars, configSnapshot } = this.extractScalars(source);
    return {
      ...scalars,
      tenantId: target.tenantId,
      branchId: target.branchId,
      sourceLabTestId: source.id,
      sourceMasterDataId: target.sourceMasterDataId,
      listId: target.listId,
      // List price honours the target list's pricing config: MSRP for the
      // default Walk-in list, the source column × % for a PERCENTAGE list, or
      // the source column copied as-is for a CUSTOMIZED list.
      listPrice: resolveImportListPrice(
        scalars as unknown as SourcePriceColumns,
        target.list,
      ),
      configSnapshot,
      createdBy: target.actorId,
      updatedBy: target.actorId,
    } as Prisma.BranchLabTestUncheckedCreateInput;
  }

  /**
   * Build the create payload for a duplicate from an existing branch row: copy
   * all fields except the re-derived ones, keep the same variant group
   * (`sourceLabTestId`), and mark it a non-default duplicate with a " (Copy)"
   * display name.
   */
  private buildDuplicateData(
    row: BranchLabTest,
    actorId: string | null,
  ): Prisma.BranchLabTestUncheckedCreateInput {
    const copy: Record<string, unknown> = { ...row };
    for (const key of ['id', 'createdAt', 'updatedAt', 'deletedAt']) {
      delete copy[key];
    }
    return {
      ...copy,
      isDefault: false,
      isDuplicate: true,
      testDisplayName: `${row.testDisplayName ?? row.testName} (Copy)`,
      createdBy: actorId,
      updatedBy: actorId,
    } as Prisma.BranchLabTestUncheckedCreateInput;
  }

  /**
   * Build the overwrite (re-snapshot) update payload from a composed source test.
   * All reference scalars + the clinical snapshot are always refreshed from Master
   * Data; `listPrice` is handled per the target list's pricing config:
   * - default (Walk-in) list → recomputed to MSRP (overwrite contract);
   * - PERCENTAGE list → recomputed from the fresh source column × stored percentage;
   * - CUSTOMIZED (non-default) list → **omitted entirely** so the manually-set price
   *   survives untouched (a CUSTOMIZED list owns its prices independently of Master
   *   Data — sync must never reset them).
   */
  private buildSyncData(
    source: LabTestWithChildren,
    actorId: string | null,
    list: ListPricingConfig,
  ): Prisma.BranchLabTestUncheckedUpdateInput {
    const { scalars, configSnapshot } = this.extractScalars(source);
    const listPrice = resolveSyncListPrice(
      scalars as unknown as SourcePriceColumns,
      list,
    );
    return {
      ...scalars,
      configSnapshot,
      updatedBy: actorId,
      // null = CUSTOMIZED list: leave `listPrice` out of the update to preserve it.
      ...(listPrice !== null ? { listPrice } : {}),
    };
  }

  /**
   * Resolve the branch's default (Walk-in) list id for an unscoped read. Returns a
   * non-matching sentinel when the branch has never imported (so reads are empty
   * rather than mixing lists). Does not create the list (reads must not write).
   */
  private async resolveListId(
    tenantId: string,
    branchId: string,
  ): Promise<string> {
    const list = await this.prisma.branchLabTestList.findFirst({
      where: { tenantId, branchId, isDefault: true, deletedAt: null },
      select: { id: true },
    });
    return list?.id ?? '__no_list__';
  }

  /**
   * Split a composed source test into its copyable parent scalars and a JSON
   * clinical snapshot. Drops re-derived/scope keys (id, scope, source, versioning,
   * timestamps) and the child arrays (folded into the snapshot instead).
   */
  private extractScalars(source: LabTestWithChildren): {
    scalars: Record<string, unknown>;
    configSnapshot: Prisma.InputJsonValue;
  } {
    const configSnapshot = {
      samples: (source as Record<string, unknown>).samples,
      resultParams: (source as Record<string, unknown>).resultParams,
    } as unknown as Prisma.InputJsonValue;
    // Whitelist to columns that actually exist on BranchLabTest. LabTest has
    // gained fields BranchLabTest does not mirror (e.g. `approvalWorkflow`,
    // `isOutsource`, `isBillOnlyTest`) — copying those verbatim makes Prisma
    // reject the create/update with "Unknown argument …". Filtering against the
    // BranchLabTest scalar-field set drops any such master-only column
    // automatically, so future LabTest additions can't break import/sync. The
    // identity/scope/timestamp columns are set fresh by the caller and are
    // excluded via BRANCH_TEST_DROP_KEYS.
    const validFields = new Set<string>(
      Object.keys(Prisma.BranchLabTestScalarFieldEnum),
    );
    const dropKeys = new Set<string>(BRANCH_TEST_DROP_KEYS);
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (validFields.has(key) && !dropKeys.has(key)) copy[key] = value;
    }
    return { scalars: copy, configSnapshot };
  }

  /** Enforce price ordering (min ≤ max ≤ msrp) ahead of the DB CHECK constraints. */
  private assertPriceOrdering(prices: {
    priceMsrp: number;
    priceMaximum: number;
    priceMinimum: number;
  }): void {
    if (prices.priceMaximum > prices.priceMsrp) {
      throw new ValidationException(
        'priceMaximum must be less than or equal to priceMsrp',
      );
    }
    if (prices.priceMinimum > prices.priceMaximum) {
      throw new ValidationException(
        'priceMinimum must be less than or equal to priceMaximum',
      );
    }
  }

  /** Strip undefined keys from one bulk-edit item's changes, yielding a Prisma update. */
  private pickDefined(
    changes: Omit<BulkEditBranchLabTestsDto['data'][number], 'id'>,
  ): Prisma.BranchLabTestUncheckedUpdateInput {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changes)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  }

  /** Translate the one-default-per-group unique violation into a typed 409. */
  private rethrowConflict(e: unknown): void {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      throw new BranchLabTestDefaultConflictException();
    }
  }
}
