import { Injectable, Logger } from '@nestjs/common';
import {
  AbnormalFlag,
  AgeUnit,
  ApprovalWorkflow,
  ContainerType,
  DataSource,
  DayOfWeek,
  LabTest,
  LabTestReferenceRange,
  LabTestReferenceValue,
  LabTestResultParam,
  LabTestSample,
  ParameterType,
  Prisma,
  ProcessMethod,
  ReferenceGender,
  RepeatIntervalUnit,
  ResultRounding,
  ResultType,
  SampleMasterKind,
  SamplePriority,
  TatUnit,
} from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import {
  KaltrosException,
  ValidationException,
} from '../../common/exceptions/kaltros.exception';
import { MasterDataService } from '../master-data/master-data.service';
import { DepartmentService } from '../department/department.service';
import { CategoryService } from '../category/category.service';
import { SubCategoryService } from '../sub-category/sub-category.service';
import { CreateLabTestDto } from './dto/create-lab-test.dto';
import { UpdateLabTestDto } from './dto/update-lab-test.dto';
import {
  BrowseLabTestTemplatesDto,
  ListLabTestsDto,
} from './dto/list-lab-tests.dto';
import { LabTestResultParamDto } from './dto/lab-test-result-param.dto';
import { LabTestReferenceRangeDto } from './dto/lab-test-reference-range.dto';
import {
  ageRangeKey,
  classifyAgeOverlap,
  formatAgeBound,
  isAgeRangeValid,
  type AgeBound,
} from '../../common/utils/age-bounds.util';
import { normalizeUnit } from '../../common/utils/unit-normalize.util';
import {
  ABNORMAL_FLAG_LABELS,
  isStyleAllowedForResultType,
  styleForResultType,
} from '../../common/utils/abnormal-flag.util';
import { AddLabTestVersionDto } from './dto/add-lab-test-version.dto';
import {
  BulkEditLabTestItemDto,
  BulkEditLabTestsDto,
} from './dto/bulk-edit-lab-tests.dto';
import {
  ImportLabTestRowDto,
  ImportLabTestsDto,
} from './dto/import-lab-tests.dto';
import {
  ImportXlsxReferenceRangeRowDto,
  ImportXlsxReferenceValueRowDto,
  ImportXlsxResultParamRowDto,
  ImportXlsxSampleRowDto,
  ImportXlsxTestRowDto,
  BOOLEAN_FIELDS,
  DAY_LABEL_TO_ENUM,
  ENUM_LABEL_FIELDS,
  ENUM_VALUE_TO_LABEL,
  FIELD_TO_COLUMN_LABEL,
  INTEGER_FIELDS,
  NUMERIC_FIELDS,
  OPTIONAL_XLSX_COLUMNS,
  SEMICOLON_LIST_FIELDS,
  STATUS_LABEL_TO_ACTIVE,
  XLSX_COLUMNS,
  XLSX_SHEET_NAME,
} from './dto/import-lab-tests-xlsx.dto';
import {
  ImportableTemplateRow,
  ImportXlsxResult,
  ImportXlsxSampleNameNotice,
  ImportXlsxSkippedTest,
  ImportXlsxUnresolvedClassification,
  LabTestExportPayload,
  LabTestExportTest,
  LabTestImportResult,
  LabTestListRow,
  LabTestListView,
  LabTestRefRangeRow,
  LabTestRefValueRow,
  LabTestResultsParamRow,
  LabTestSampleRow,
  LabTestSyncResult,
  LabTestVersionEntry,
  LabTestWithChildren,
  ReflexTestRef,
} from './entities/lab-test.entity';
import {
  summariseSampleNameNotes,
  type SampleNameNote,
} from './utils/sample-name.util';
import {
  SampleMasterService,
  type SampleMasterIndex,
  type SampleValuePolicy,
  type SampleValues,
} from '../sample-master/sample-master.service';
import { sampleValueProblem } from '../sample-master/exceptions/sample-master.exceptions';
import { blankNotesToNull } from './utils/param-notes.util';
import { resolveAgeRestriction } from './utils/age-restriction.util';
import { ImportLabTestTemplatesDto } from './dto/import-lab-test-templates.dto';
import { SyncLabTestTemplatesDto } from './dto/sync-lab-test-templates.dto';
import {
  CircularFormulaDependencyException,
  InvalidFormulaException,
  LabTestClassificationConflictException,
  LabTestCodeConflictException,
  BranchTestReactivationForbiddenException,
  LabTestImportValidationException,
  LabTestNameConflictException,
  LabTestNotFoundException,
  LabTestParamCodeConflictException,
  LabTestSampleRequiredException,
  MasterDataImportConflictException,
  UnknownFormulaReferenceException,
} from './exceptions/lab-test.exceptions';
import { FormulaParam, validateFormulaSet } from '../../common/utils/formula';
import {
  MASTER_DATA_SYNC_BATCH_SIZE,
  MasterDataSyncOptions,
  MasterDataSyncProgressListener,
} from './master-data-sync-progress';
import {
  TAT_SELECT,
  TatConfig,
  applyTatChanges,
  pickTat,
  shouldInheritTat,
} from '../../common/utils/tat-inheritance.util';

/** Result of a bulk edit: how many lab tests were updated. */
export interface BulkEditResult {
  updated: number;
}

/** Result of a bulk import: how many lab tests were created. */
export interface ImportResult {
  created: number;
}

/** Result of a clone operation: how many tests were copied vs skipped. */
export interface CloneResult {
  copied: number;
  skipped: number;
}

/**
 * Canonical `XLSX_COLUMNS` position (0-based) for every field the flat
 * single-sheet import parser reads, resolved once per import by
 * `LabTestService.buildColumnIndex()`. A concrete field list (not
 * `Record<string, number>`) so indexed access stays a plain, always-defined
 * `number` under `noUncheckedIndexedAccess` — see the doc comment on
 * `buildColumnIndex` for why several of these disambiguate a repeated
 * header label via block position (Result Parameter / Reference Range /
 * Reference Value).
 */
interface ColumnIndex {
  testName: number;
  testCode: number;
  sampleName: number;
  sampleType: number;
  containerType: number;
  sampleSize: number;
  collectionMethod: number;
  numberOfSamples: number;
  stability: number;
  transportTemperature: number;
  preservative: number;
  sampleHandlingInstructions: number;
  fastingRequired: number;
  lightProtection: number;
  setAsDefault: number;
  groupName: number;
  groupLayout: number;
  groupSettings: number;
  paramName: number;
  parameterCode: number;
  paramMethod: number;
  reportingUnit: number;
  resultType: number;
  parameterType: number;
  nabl: number;
  cap: number;
  resultRoundingType: number;
  paramFlag: number;
  iconSettings: number;
  reflexTest: number;
  calculationFormula: number;
  allowableUnits: number;
  paramNotes: number;
  rangeMethod: number;
  rangeGender: number;
  rangeAgeFrom: number;
  rangeAgeFromUnit: number;
  rangeAgeTo: number;
  rangeAgeToUnit: number;
  lowerLimit: number;
  upperLimit: number;
  criticalMin: number;
  criticalMax: number;
  displayOfRange: number;
  valueMethod: number;
  valueGender: number;
  valueAgeFrom: number;
  valueAgeFromUnit: number;
  valueAgeTo: number;
  valueAgeToUnit: number;
  rangeParamName: number;
  valueParamName: number;
  displayOfValue: number;
}

/** Row keys that are re-derived (never copied) when cloning. */
const META_KEYS = [
  'id',
  'tenantId',
  'branchId',
  'masterDataId',
  'labTestId',
  'paramId',
  'source',
  'clonedFromId',
  'templateSyncedAt',
  'sourceMasterLabTestId',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'versionHistory',
];

/**
 * The `LabTest` scalar columns a BRANCH may customise on its own Branch Master
 * Data copy — pricing overrides, TAT/schedule/processing/approval/reporting
 * windows, templates, and workflow flags. The master-data **sync engine**
 * PRESERVES these (does not overwrite the branch's value) when a Business Admin
 * edit auto-propagates (`propagateTestToAllBranches`) or when a branch imports
 * with "override branch-editable fields?" = **No**. They are overwritten with the
 * tenant value only on Import = **Yes** (`overrideBranchEditable`). Everything
 * NOT listed here is business-owned and always wins. `isActive` is intentionally
 * business-owned (not listed) — Business Admin controls activation (spec §3).
 * The franchisee prices (`franchisePrice` = Walk-in, `franchisePriceB2b`) are
 * business-owned too: a Branch Admin only views them.
 * Fields named in the spec with no column today (CPT, outsource price,
 * pregnancy/gender/high-risk restriction) are simply absent.
 */
export const BRANCH_EDITABLE_TEST_KEYS = [
  // (a) Branch Details
  'reportTemplateId',
  'pdfSettingsId',
  'imageSettingsId',
  'approvalWorkflow',
  // (b) Pricing
  'priceMaximum',
  'priceMinimum',
  'priceOriginal',
  'emergencyPrice',
  'emergencyPriceB2b',
  'discountCapPct',
  'isAllowPriceOverride',
  // (c) TAT
  'tatMinValue',
  'tatMinUnit',
  'tatMaxValue',
  'tatMaxUnit',
  // (d) Branch Schedule
  'scheduleDays',
  'scheduleFrom',
  'scheduleTo',
  // (e) Timings — processing / approval / reporting windows + durations
  'processingTimeFrom',
  'processingTimeTo',
  'procTimeMinValue',
  'procTimeMinUnit',
  'procTimeMaxValue',
  'procTimeMaxUnit',
  'approvalTimeFrom',
  'approvalTimeTo',
  'approvalDurationMinValue',
  'approvalDurationMinUnit',
  'approvalDurationMaxValue',
  'approvalDurationMaxUnit',
  'reportingTimeFrom',
  'reportingTimeTo',
  // (f) Flags and Restrictions
  'isEnableCms',
  'isMandatoryTest',
  'mandatoryDeptId',
  'mandatoryCatId',
  'mandatorySubcatId',
  'isAllowDiscounts',
  'isAllowPartialBilling',
  'isBillOnlyTest',
  'isOutsource',
] as const;

/**
 * Columns a re-sync from the Site Admin template never overwrites: the tenant's
 * own values win. A first import still copies them from the template. Templates
 * that predate these columns hold their default (0 / false), so overwriting would
 * wipe what the tenant has entered.
 */
const TEMPLATE_SYNC_PRESERVED_KEYS = [
  'franchisePriceB2b',
  'emergencyPriceB2b',
  'isAllowPartialBilling',
] as const;

/**
 * Mandatory-test refs (FKs to departments / categories / sub_categories) are a
 * per-tenant ordering rule, so a SITE_ADMIN global template never carries them:
 * they are forced NULL (and `isMandatoryTest` forced false) when creating /
 * updating a template. The test's own classification (`departmentId` /
 * `categoryId` / `subCategoryId`) is NOT nulled — a template may reference the
 * SITE_ADMIN department / category / sub-category templates (validated by
 * `assertCatalogueRefs(null, …)`), and those refs are re-pointed at the tenant's
 * own rows when the template is adopted (`adoptTemplateClassification`).
 */
const TEMPLATE_NULLED_MANDATORY_REFS = {
  mandatoryDeptId: null,
  mandatoryCatId: null,
  mandatorySubcatId: null,
  isMandatoryTest: false,
} as const;

/** The classification catalogue tables a lab test references. */
type CatalogueModel = 'department' | 'category' | 'subCategory';

/**
 * The subset of a catalogue table's Prisma delegate used when adopting a
 * SITE_ADMIN template into a tenant (see `adoptCatalogueTemplate`). The three
 * tables share these columns, so one structural type serves them all.
 */
interface CatalogueTemplateDelegate {
  findFirst(args: {
    where: Record<string, unknown>;
    select: Record<string, true>;
  }): Promise<{
    id?: string;
    name?: string;
    clonedFromId?: string | null;
    departmentId?: string | null;
    categoryId?: string | null;
  } | null>;
  update(args: {
    where: { id: string };
    data: { clonedFromId: string };
  }): Promise<unknown>;
}

/** Which parent columns each catalogue table has (category → department; sub-category → department or category). */
const CATALOGUE_PARENT_SELECT: Record<CatalogueModel, Record<string, true>> = {
  department: {},
  category: { departmentId: true },
  subCategory: { departmentId: true, categoryId: true },
};

/**
 * Lab-test configuration management. Tenant-scoped + branch-level; every test
 * lives inside a master data (`masterDataId`) whose tenant/branch it inherits.
 * Child rows (samples, result params, reference ranges/values) are managed
 * nested in the test payload. Prisma-direct; multi-step writes run in
 * `withTenant` transactions. Cross-field invariants are validated here (defence
 * in front of the CHECK constraints in prisma/rls.sql).
 */
/** The settings of a previous range that a re-import keeps for the range that replaces it. */
interface PreviousRangeSettings {
  method: string | null;
  gender: ReferenceGender;
  // Nullable since reference-range age bounds became nullable ("all ages" = NULL).
  ageFrom: number | null;
  ageFromUnit: AgeUnit | null;
  ageTo: number | null;
  ageToUnit: AgeUnit | null;
  unit: string | null;
  isDefault: boolean;
}

/**
 * Refreshes a branch's Lab Test List rows (`BranchLabTest`) from a Branch Master
 * Data test that a Business Admin edit just propagated into. Registered by
 * `BranchLabTestService` (which owns the list snapshot logic and already depends
 * on this service — a direct injection here would be circular).
 */
export type BranchListRefresher = (params: {
  tenantId: string;
  branchId: string;
  branchMasterDataId: string;
  /** The Branch Master Data test (already updated) whose list copies to refresh. */
  branchTestId: string;
  /** The Branch Master Data test as it was BEFORE this propagation. */
  prevCopy: LabTest;
  actorId: string | null;
}) => Promise<number>;

/**
 * The new `testDisplayName` for an update that renames a test whose display name
 * was only a mirror of its name; `undefined` = leave the display name as sent.
 */
export function mirroredDisplayName(
  existing: { testName: string; testDisplayName: string | null },
  dto: { testName?: string; testDisplayName?: string },
): string | undefined {
  const norm = (v: string | null | undefined) => (v ?? '').trim().toLowerCase();
  if (
    dto.testName === undefined ||
    norm(dto.testName) === norm(existing.testName)
  ) {
    return undefined; // not a rename
  }
  if (norm(existing.testDisplayName) !== norm(existing.testName)) {
    return undefined; // customised (or empty → falls back to the name anyway)
  }
  if (
    dto.testDisplayName !== undefined &&
    norm(dto.testDisplayName) !== norm(existing.testDisplayName)
  ) {
    return undefined; // the editor explicitly changed it
  }
  return dto.testName.trim();
}

@Injectable()
export class LabTestService {
  private readonly logger = new Logger(LabTestService.name);
  private branchListRefresher: BranchListRefresher | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly masterDataService: MasterDataService,
    // Used only to adopt a template's SITE_ADMIN classification into a tenant
    // (`adoptCatalogueTemplate`), reusing each module's clone + code minting.
    private readonly departmentService: DepartmentService,
    private readonly categoryService: CategoryService,
    private readonly subCategoryService: SubCategoryService,
    // The tenant's Sample Names / Types: every sample a tenant's test is saved with is checked against them.
    private readonly sampleMaster: SampleMasterService,
  ) {}

  /** Wire the Lab Test List refresh step into the Tenant→Branch propagation. */
  registerBranchListRefresher(refresher: BranchListRefresher): void {
    this.branchListRefresher = refresher;
  }

  /**
   * Create a lab test inside a master data, with its samples and result
   * parameters (each carrying its reference ranges/values). The master data is
   * validated to belong to the caller's tenant (and supplies `branchId`).
   * Seeds `versionHistory` with v1. All inserts run in one transaction.
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param actorId person id recorded as `modifiedBy` on the seeded v1
   * @param dto validated payload
   * @param samplePolicy `ADD_MISSING` for a system copy (legacy import): a Sample Name / Type that is not on the tenant's list is
   *   added to it instead of refusing the test
   * @returns the created lab test with all children
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws ValidationException on a cross-field invariant violation
   * @throws LabTestNameConflictException / LabTestCodeConflictException / LabTestParamCodeConflictException
   */
  async create(
    masterDataId: string,
    tenantId: string,
    actorId: string,
    dto: CreateLabTestDto,
    samplePolicy: SampleValuePolicy = 'STRICT',
  ): Promise<LabTestWithChildren> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    // A lab test must carry at least one sample (drives OrderSample generation).
    if (!dto.samples?.length) throw new LabTestSampleRequiredException();
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? 0,
      priceMaximum: dto.priceMaximum ?? 0,
      priceMinimum: dto.priceMinimum ?? 0,
      isMandatoryTest: dto.isMandatoryTest ?? false,
      mandatoryDeptId: dto.mandatoryDeptId ?? null,
      isRepeatIntervalRestriction: dto.isRepeatIntervalRestriction ?? false,
      repeatIntervalValue: dto.repeatIntervalValue ?? null,
      repeatIntervalUnit: dto.repeatIntervalUnit ?? null,
    });
    await this.assertCatalogueRefs(tenantId, {
      departmentId: dto.departmentId,
      categoryId: dto.categoryId,
      subCategoryId: dto.subCategoryId,
      mandatoryDeptId: dto.mandatoryDeptId,
      mandatoryCatId: dto.mandatoryCatId,
      mandatorySubcatId: dto.mandatorySubcatId,
    });
    await this.assertReportTemplate(tenantId, dto.reportTemplateId);
    (dto.resultParams ?? []).forEach((p) => this.assertParam(p));
    this.assertFormulaSet(dto.resultParams ?? []);
    await this.assertLabAdapterRefs(tenantId, dto.resultParams ?? []);
    // Disabled → bounds cleared; enabled → all bounds required, min ≤ max.
    const ageRestriction = resolveAgeRestriction(dto);

    const { samples, resultParams, ...scalars } = dto;
    let createdId: string;
    try {
      createdId = await this.prisma.withTenant(tenantId, async (tx) => {
        const labTest = await tx.labTest.create({
          data: {
            ...scalars,
            ...ageRestriction,
            tenantId,
            branchId: masterData.branchId,
            masterDataId,
            versionHistory: [
              this.seedVersion(actorId),
            ] as unknown as Prisma.InputJsonValue,
          },
        });
        await this.createSamples(
          tx,
          tenantId,
          masterData.branchId,
          labTest.id,
          samples,
          { policy: samplePolicy },
        );
        await this.createParams(
          tx,
          tenantId,
          masterData.branchId,
          labTest.id,
          resultParams,
        );
        return labTest.id;
      });
    } catch (e) {
      this.rethrowConflict(e, dto.testName, dto.testCode);
      throw e;
    }
    return this.findById(masterDataId, createdId, tenantId);
  }

  /**
   * Fetch one lab test composed with its samples and result parameters (each
   * with its reference ranges/values).
   * @param masterDataId parent master data id
   * @param labTestId lab test id
   * @param tenantId tenant scope
   * @throws LabTestNotFoundException if missing/soft-deleted/other master data
   */
  async findById(
    masterDataId: string,
    labTestId: string,
    tenantId: string,
  ): Promise<LabTestWithChildren> {
    const labTest = await this.findCoreById(labTestId, masterDataId, tenantId);
    return this.composeWithChildren(labTest);
  }

  /**
   * Compose a (already-fetched) lab test with its samples and result parameters
   * (each with its reference ranges/values). Children are scoped to the test's
   * own `tenantId` — which is the caller's tenant for TENANT tests and NULL for
   * SITE_ADMIN templates — so this serves both the tenant and template read paths.
   * @param labTest the core lab-test row
   */
  private async composeWithChildren(
    labTest: LabTest,
  ): Promise<LabTestWithChildren> {
    const { id: labTestId, tenantId } = labTest;
    const [samples, params] = await Promise.all([
      this.prisma.labTestSample.findMany({
        where: { labTestId, tenantId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.labTestResultParam.findMany({
        where: { labTestId, tenantId, deletedAt: null },
        // `createdAt` tie-breaks grandfathered rows that still share the
        // default `sortOrder` 0 — so this (the Master Data editor's source)
        // stays deterministic and identical to Test Entry's own ordering.
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);
    // Ranges/values come back in the Master Data editor's drag-to-reorder
    // order (`sortOrder`); `createdAt` tie-breaks rows never reordered (0).
    const [ranges, values] = await Promise.all([
      this.prisma.labTestReferenceRange.findMany({
        where: { labTestId, tenantId, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.labTestReferenceValue.findMany({
        where: { labTestId, tenantId, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);
    return {
      ...labTest,
      samples,
      resultParams: params.map((p) => ({
        ...p,
        referenceRanges: ranges.filter((r) => r.paramId === p.id),
        referenceValues: values.filter((v) => v.paramId === p.id),
        // `reflexTests` is stored as a JSON snapshot of { id, name } — returned
        // verbatim (Prisma types JSON columns as `JsonValue`).
        reflexTests: (p.reflexTests ?? []) as unknown as ReflexTestRef[],
      })),
    };
  }

  /**
   * Lightweight `{ id, name }` options for the searchable selector
   * (`GET /lab-tests/options`). Tenant-scoped to active, non-deleted lab tests;
   * optionally filtered by `branchId` and a case-insensitive `testName` search.
   * Returns the full array when `page` is omitted, or a paginated envelope when
   * `page` is supplied (mirrors `BranchService.findOptionsForTenant`).
   *
   * **Canonical de-duplication.** The `LabTest` table holds *several* rows for the
   * same logical test — the Tenant Master Data original plus one per-branch copy
   * materialized by the Tenant→Branch Master Data sync (each sharing `testName`).
   * When **no `branchId`** is given (the proforma "Lab Test" mapping picker), we
   * return only the **originals** — `sourceMasterLabTestId IS NULL`, i.e. Tenant
   * Master Data tests and branch-only tests that have no tenant parent — so a
   * logical test appears exactly once instead of once per branch. This mirrors the
   * consumption-time canonicalization in
   * `InventoryConsumptionService.resolveSourceLabTestIds`, so the id stored by a
   * mapping made here matches an ordered test's resolved source id. A `branchId`
   * filter (branch-scoped callers) keeps the full per-branch snapshot.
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
    const where: Prisma.LabTestWhereInput = {
      tenantId,
      deletedAt: null,
      isActive: true,
    };
    if (filters.branchId) {
      where.branchId = filters.branchId;
    } else {
      // No branch scope → collapse per-branch synced copies to their single
      // canonical original (see method doc).
      where.sourceMasterLabTestId = null;
    }
    const search = filters.search?.trim();
    if (search) {
      where.testName = { contains: search, mode: 'insensitive' };
    }

    const select = { id: true, testName: true } as const;
    const orderBy = { testName: 'asc' } as const;

    if (filters.page === undefined) {
      const rows = await this.prisma.labTest.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map((r) => ({ id: r.id, name: r.testName }));
    }

    const page = filters.page;
    const limit = filters.limit ?? 20;
    const [rows, total] = await Promise.all([
      this.prisma.labTest.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.labTest.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({ id: r.id, name: r.testName })),
      total,
      page,
      limit,
    };
  }

  /**
   * Lightweight `{ id, name }` options for **SITE_ADMIN template** lab tests
   * (`GET /siteadmin/lab-tests/options`) — the template equivalent of
   * `findOptions`, used by the SiteAdmin Test Groups multi-select. Filters active,
   * non-deleted templates (`source = SITE_ADMIN`, `tenantId = null`) by a
   * case-insensitive `testName` search. Returns the full array when `page` is
   * omitted, or a paginated envelope when `page` is supplied.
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
    const where: Prisma.LabTestWhereInput = {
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
      const rows = await this.prisma.labTest.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map((r) => ({ id: r.id, name: r.testName }));
    }

    const page = filters.page;
    const limit = filters.limit ?? 20;
    const [rows, total] = await Promise.all([
      this.prisma.labTest.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.labTest.count({ where }),
    ]);
    return {
      data: rows.map((r) => ({ id: r.id, name: r.testName })),
      total,
      page,
      limit,
    };
  }

  /**
   * List active lab tests in a master data (offset pagination; core rows only).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async findAll(
    masterDataId: string,
    tenantId: string,
    query: ListLabTestsDto = {},
  ): Promise<PaginatedResult<LabTest>> {
    await this.masterDataService.findById(masterDataId, tenantId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = await this.buildListWhere(masterDataId, tenantId, query);
    const [data, total] = await Promise.all([
      this.prisma.labTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.labTest.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  /**
   * Build the shared `where` clause for the lab-test list/listing endpoints:
   * tenant + master-data scope, `search` (testName/testCode), classification
   * filters, `sampleType` (via a child-sample subquery, since `LabTestSample`
   * has no Prisma relation back to the test), and `status` → `isActive`.
   */
  private async buildListWhere(
    masterDataId: string,
    tenantId: string,
    query: ListLabTestsDto,
  ): Promise<Prisma.LabTestWhereInput> {
    const where: Prisma.LabTestWhereInput = {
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
    if (query.departmentId) where.departmentId = query.departmentId;
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.subCategoryId) where.subCategoryId = query.subCategoryId;
    const sampleType = query.sampleType?.trim();
    if (sampleType) {
      const sampleRows = await this.prisma.labTestSample.findMany({
        where: { tenantId, sampleType, deletedAt: null },
        select: { labTestId: true },
      });
      where.id = { in: sampleRows.map((s) => s.labTestId) };
    }
    if (query.status) where.isActive = query.status === 'ACTIVE';
    return where;
  }

  /**
   * List lab tests in a master data for the configurable listing screen.
   * Supports search (by `testName`/`testCode`), classification + status filters,
   * and a `view` that projects a different column subset (and, for the
   * child-centric views, nested arrays). Pagination always counts lab tests.
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param query view + filters + pagination
   * @returns a paginated list of view-specific projection rows
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async listForView(
    masterDataId: string,
    tenantId: string,
    query: ListLabTestsDto,
  ): Promise<PaginatedResult<LabTestListRow>> {
    await this.masterDataService.findById(masterDataId, tenantId);
    const view = query.view ?? LabTestListView.DEFAULT;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where = await this.buildListWhere(masterDataId, tenantId, query);
    const sort = this.buildListOrderBy(query.sortBy, query.sortOrder);

    // Derived sorts (child-row counts) can't be expressed as a Prisma `orderBy`,
    // so sort the whole filtered set by the computed value first, then paginate.
    if (sort.kind === 'derived') {
      const tests = await this.sortByChildCount(
        where,
        tenantId,
        sort.field,
        sort.dir,
        page,
        limit,
      );
      const total = await this.prisma.labTest.count({ where });
      const data = await this.projectListRows(view, tenantId, tests);
      return { data, total, page, limit };
    }

    const [tests, total] = await Promise.all([
      this.prisma.labTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: sort.orderBy,
      }),
      this.prisma.labTest.count({ where }),
    ]);

    const data = await this.projectListRows(view, tenantId, tests);
    return { data, total, page, limit };
  }

  /**
   * Resolve a listing `sortBy`/`sortOrder` (`1` asc / `-1` desc) into either a
   * Prisma `orderBy` (scalar column or the `department` relation name) or a
   * `derived` marker for child-count sorts handled in-memory. Falls back to
   * `createdAt desc` when no sort is requested.
   */
  private buildListOrderBy(
    sortBy: ListLabTestsDto['sortBy'],
    sortOrder: ListLabTestsDto['sortOrder'],
  ):
    | { kind: 'prisma'; orderBy: Prisma.LabTestOrderByWithRelationInput }
    | {
        kind: 'derived';
        field: 'parametersCount' | 'samplesCount';
        dir: 'asc' | 'desc';
      } {
    const dir: 'asc' | 'desc' = sortOrder === -1 ? 'desc' : 'asc';
    if (!sortBy) {
      return { kind: 'prisma', orderBy: { createdAt: 'desc' } };
    }
    if (sortBy === 'departmentName') {
      return { kind: 'prisma', orderBy: { department: { name: dir } } };
    }
    if (sortBy === 'parametersCount' || sortBy === 'samplesCount') {
      return { kind: 'derived', field: sortBy, dir };
    }
    return { kind: 'prisma', orderBy: { [sortBy]: dir } };
  }

  /**
   * Sort the whole filtered set of lab tests by an active child-row count
   * (`parametersCount` → result params, `samplesCount` → samples), then return
   * the requested page's rows in sorted order. Ties break by newest-first so
   * paging is stable. Runs before pagination so the count order is global.
   */
  private async sortByChildCount(
    where: Prisma.LabTestWhereInput,
    tenantId: string | null,
    field: 'parametersCount' | 'samplesCount',
    dir: 'asc' | 'desc',
    page: number,
    limit: number,
  ): Promise<LabTest[]> {
    const all = await this.prisma.labTest.findMany({
      where,
      select: { id: true, createdAt: true },
    });
    if (all.length === 0) {
      return [];
    }
    const counts = await this.countByTest(
      field === 'samplesCount' ? 'labTestSample' : 'labTestResultParam',
      tenantId,
      all.map((t) => t.id),
    );
    const factor = dir === 'asc' ? 1 : -1;
    const pageIds = all
      .map((t) => ({
        id: t.id,
        createdAt: t.createdAt,
        value: counts.get(t.id) ?? 0,
      }))
      .sort((a, b) =>
        a.value !== b.value
          ? (a.value - b.value) * factor
          : b.createdAt.getTime() - a.createdAt.getTime(),
      )
      .slice((page - 1) * limit, page * limit)
      .map((x) => x.id);

    const rows = await this.prisma.labTest.findMany({
      where: { id: { in: pageIds } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return pageIds
      .map((id) => byId.get(id))
      .filter((r): r is LabTest => r !== undefined);
  }

  // ── Listing projection ────────────────────────────────────────────────────────

  /**
   * Project a page of lab tests into the requested view's row shape. Fetches only
   * the children/counts/names the view needs, batched over the page's ids (no
   * N+1), then maps each test.
   */
  private async projectListRows(
    view: LabTestListView,
    tenantId: string | null,
    tests: LabTest[],
  ): Promise<LabTestListRow[]> {
    if (tests.length === 0) {
      return [];
    }
    const ids = tests.map((t) => t.id);

    switch (view) {
      case LabTestListView.DEFAULT: {
        const [deptNames, defaultSamples, paramCounts] = await Promise.all([
          this.resolveNames(
            'department',
            tenantId,
            tests.map((t) => t.departmentId),
          ),
          this.fetchDefaultSamples(tenantId, ids),
          this.countByTest('labTestResultParam', tenantId, ids),
        ]);
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          // The Default tab can show any Basic Details column the user stars
          // (incl. AKA), so it needs the stored AKA as-is — null when unset.
          aka: t.aka,
          departmentName: this.nameOf(deptNames, t.departmentId),
          priceMsrp: t.priceMsrp,
          tatMaxValue: t.tatMaxValue,
          tatMaxUnit: t.tatMaxUnit,
          defaultSample: defaultSamples.get(t.id) ?? null,
          parametersCount: paramCounts.get(t.id) ?? 0,
          isActive: t.isActive,
        }));
      }

      case LabTestListView.BASIC_DETAILS: {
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
          departmentName: this.nameOf(deptNames, t.departmentId),
          categoryName: this.nameOf(catNames, t.categoryId),
          subCategoryName: this.nameOf(subCatNames, t.subCategoryId),
          processMethod: t.processMethod,
          approvalWorkflow: t.approvalWorkflow,
          isMandatoryTest: t.isMandatoryTest,
          samplePriorityType: t.samplePriorityType,
          icdCode: t.icdCode,
          loincCode: t.loincCode,
        }));
      }

      case LabTestListView.PRICING:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          priceMsrp: t.priceMsrp,
          priceMinimum: t.priceMinimum,
          priceMaximum: t.priceMaximum,
          priceOriginal: t.priceOriginal,
          franchisePrice: t.franchisePrice,
          franchisePriceB2b: t.franchisePriceB2b,
          emergencyPrice: t.emergencyPrice,
          emergencyPriceB2b: t.emergencyPriceB2b,
          discountCapPct: t.discountCapPct,
          isAllowPriceOverride: t.isAllowPriceOverride,
          isAllowDiscounts: t.isAllowDiscounts,
          isAllowPartialBilling: t.isAllowPartialBilling,
        }));

      case LabTestListView.TAT:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          tatMinValue: t.tatMinValue,
          tatMinUnit: t.tatMinUnit,
          tatMaxValue: t.tatMaxValue,
          tatMaxUnit: t.tatMaxUnit,
          scheduleFrom: t.scheduleFrom,
          scheduleTo: t.scheduleTo,
          processingTimeFrom: t.processingTimeFrom,
          processingTimeTo: t.processingTimeTo,
          procTimeMinValue: t.procTimeMinValue,
          procTimeMinUnit: t.procTimeMinUnit,
          procTimeMaxValue: t.procTimeMaxValue,
          procTimeMaxUnit: t.procTimeMaxUnit,
          approvalTimeFrom: t.approvalTimeFrom,
          approvalTimeTo: t.approvalTimeTo,
          reportingTimeFrom: t.reportingTimeFrom,
          reportingTimeTo: t.reportingTimeTo,
          approvalDurationMinValue: t.approvalDurationMinValue,
          approvalDurationMinUnit: t.approvalDurationMinUnit,
          approvalDurationMaxValue: t.approvalDurationMaxValue,
          approvalDurationMaxUnit: t.approvalDurationMaxUnit,
        }));

      case LabTestListView.FLAGS:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          isHideInOrderScreen: t.isHideInOrderScreen,
          isEnableCms: t.isEnableCms,
          allowProvisionalReport: t.allowProvisionalReport,
          isPreferenceTest: t.isPreferenceTest,
          isOutsource: t.isOutsource,
          isBillOnlyTest: t.isBillOnlyTest,
          isSampleFlow: t.isSampleFlow,
          isActive: t.isActive,
        }));

      case LabTestListView.SAMPLE: {
        const [deptNames, samplesByTest] = await Promise.all([
          this.resolveNames(
            'department',
            tenantId,
            tests.map((t) => t.departmentId),
          ),
          this.fetchSamples(tenantId, ids),
        ]);
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          departmentName: this.nameOf(deptNames, t.departmentId),
          isActive: t.isActive,
          samples: (samplesByTest.get(t.id) ?? []).map(
            (s): LabTestSampleRow => ({
              id: s.id,
              sampleNameId: s.sampleNameId,
              sampleType: s.sampleType,
              containerType: s.containerType,
              sampleSize: s.sampleSize,
              isFastingRequired: s.isFastingRequired,
              transportTemperature: s.transportTemperature,
            }),
          ),
        }));
      }

      case LabTestListView.RESULTS: {
        const [deptNames, paramsByTest] = await Promise.all([
          this.resolveNames(
            'department',
            tenantId,
            tests.map((t) => t.departmentId),
          ),
          this.fetchParams(tenantId, ids),
        ]);
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          departmentName: this.nameOf(deptNames, t.departmentId),
          isActive: t.isActive,
          resultParams: (paramsByTest.get(t.id) ?? []).map(
            (p): LabTestResultsParamRow => ({
              id: p.id,
              parameterName: p.parameterName,
              method: p.method,
              resultType: p.resultType,
              units: p.reportingUnit,
              isNabl: p.isNabl,
              isCap: p.isCap,
              abnormalFlagLogic: p.abnormalFlagLogic,
            }),
          ),
        }));
      }

      case LabTestListView.REFERENCE_RANGE: {
        const [paramsByTest, rangesByTest] = await Promise.all([
          this.fetchParams(tenantId, ids),
          this.fetchRanges(tenantId, ids),
        ]);
        return tests.map((t) => {
          const paramMap = this.indexById(paramsByTest.get(t.id) ?? []);
          return {
            id: t.id,
            testName: t.testName,
            testCode: t.testCode,
            referenceRanges: (rangesByTest.get(t.id) ?? []).map(
              (r): LabTestRefRangeRow => {
                const param = paramMap.get(r.paramId);
                return {
                  id: r.id,
                  paramId: r.paramId,
                  parameterName: param?.parameterName ?? '',
                  method: r.method ?? param?.method ?? null,
                  gender: r.gender,
                  ageFrom: r.ageFrom,
                  ageFromUnit: r.ageFromUnit,
                  ageTo: r.ageTo,
                  ageToUnit: r.ageToUnit,
                  lowerLimit: r.lowerLimit,
                  upperLimit: r.upperLimit,
                  displayOfReferenceRange: r.displayOfReferenceRange,
                };
              },
            ),
          };
        });
      }

      case LabTestListView.REFERENCE_VALUE: {
        const [paramsByTest, valuesByTest] = await Promise.all([
          this.fetchParams(tenantId, ids),
          this.fetchValues(tenantId, ids),
        ]);
        return tests.map((t) => {
          const paramMap = this.indexById(paramsByTest.get(t.id) ?? []);
          return {
            id: t.id,
            testName: t.testName,
            testCode: t.testCode,
            referenceValues: (valuesByTest.get(t.id) ?? []).map(
              (v): LabTestRefValueRow => {
                const param = paramMap.get(v.paramId);
                return {
                  id: v.id,
                  paramId: v.paramId,
                  parameterName: param?.parameterName ?? '',
                  method: v.method ?? param?.method ?? null,
                  gender: v.gender,
                  ageFrom: v.ageFrom,
                  ageFromUnit: v.ageFromUnit,
                  ageTo: v.ageTo,
                  ageToUnit: v.ageToUnit,
                  displayValue: v.normalValueText,
                };
              },
            ),
          };
        });
      }

      case LabTestListView.NOTES:
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          usefulFor: t.usefulFor,
          interpretationOfResults: t.interpretationOfResults,
          limitations: t.limitations,
          remarks: t.remarks,
          references: t.references,
        }));

      case LabTestListView.VERSION_CONTROL: {
        // `modifiedBy`/`approvedBy` are stored as `Person.id`s; the listing shows
        // names. One batched lookup for the whole page. An id with no person (or
        // a blank name) becomes null, which the grid shows as "—".
        const stored = tests.map((t) => ({
          t,
          history: this.readVersionHistory(t.versionHistory),
        }));
        const personIds = new Set<string>();
        for (const v of stored.flatMap((s) => s.history)) {
          if (v.modifiedBy) personIds.add(v.modifiedBy);
          if (v.approvedBy) personIds.add(v.approvedBy);
        }
        const personNames = await this.personNamesById([...personIds]);
        return stored.map(({ t, history: raw }) => {
          const history = raw.map((v) => ({
            ...v,
            modifiedBy: this.nameOf(personNames, v.modifiedBy),
            approvedBy: this.nameOf(personNames, v.approvedBy),
          }));
          const current = this.currentVersion(history);
          return {
            id: t.id,
            testName: t.testName,
            currentVersion: current?.version ?? null,
            effectiveFrom: current?.effectiveFrom ?? null,
            modifiedBy: current?.modifiedBy ?? null,
            versionHistory: history,
          };
        });
      }

      case LabTestListView.OVERVIEW: {
        const [deptNames, sampleCounts, paramCounts] = await Promise.all([
          this.resolveNames(
            'department',
            tenantId,
            tests.map((t) => t.departmentId),
          ),
          this.countByTest('labTestSample', tenantId, ids),
          this.countByTest('labTestResultParam', tenantId, ids),
        ]);
        return tests.map((t) => ({
          id: t.id,
          testName: t.testName,
          testCode: t.testCode,
          departmentName: this.nameOf(deptNames, t.departmentId),
          maxValue: t.priceMaximum,
          tatMaxValue: t.tatMaxValue,
          tatMaxUnit: t.tatMaxUnit,
          samplesCount: sampleCounts.get(t.id) ?? 0,
          parametersCount: paramCounts.get(t.id) ?? 0,
          isActive: t.isActive,
        }));
      }
    }
  }

  /**
   * Resolve a set of classification ids to a `id → name` map, scoped to the
   * tests' own tenant — a TENANT test's tenant, or `null` for SITE_ADMIN
   * templates (whose classification references the NULL-tenant catalogue
   * templates). Used to denormalise department/category/sub-category names into
   * list rows.
   */
  private async resolveNames(
    model: CatalogueModel,
    tenantId: string | null,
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
   * Batch-resolve `Person.id` → display name (`firstName [middleName] lastName`),
   * for showing a human name instead of a raw id — e.g. a lab test's
   * `versionHistory.modifiedBy`/`approvedBy` on export. `Person` is a
   * platform-level model (no tenant scoping).
   */
  private async personNamesById(ids: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (!ids.length) {
      return map;
    }
    const people = await this.prisma.person.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, middleName: true, lastName: true },
    });
    for (const p of people) {
      const name = [p.firstName, p.middleName, p.lastName]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(' ');
      if (name) map.set(p.id, name);
    }
    return map;
  }

  /** The default sample per test (`isDefault`), keyed by `labTestId`. */
  private async fetchDefaultSamples(
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, LabTestSample>> {
    const rows = await this.prisma.labTestSample.findMany({
      where: {
        labTestId: { in: ids },
        tenantId,
        deletedAt: null,
        isDefault: true,
      },
    });
    const map = new Map<string, LabTestSample>();
    for (const r of rows) {
      if (!map.has(r.labTestId)) {
        map.set(r.labTestId, r);
      }
    }
    return map;
  }

  /** All active samples grouped by `labTestId`. */
  private async fetchSamples(
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, LabTestSample[]>> {
    const rows = await this.prisma.labTestSample.findMany({
      where: { labTestId: { in: ids }, tenantId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    return this.groupByKey(rows, (r) => r.labTestId);
  }

  /** All active result parameters grouped by `labTestId`. */
  private async fetchParams(
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, LabTestResultParam[]>> {
    const rows = await this.prisma.labTestResultParam.findMany({
      where: { labTestId: { in: ids }, tenantId, deletedAt: null },
      // `createdAt` tie-breaks grandfathered rows sharing the default
      // `sortOrder` 0, keeping the list view deterministic and consistent
      // with the Master Data editor and Test Entry.
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return this.groupByKey(rows, (r) => r.labTestId);
  }

  /** All active reference ranges grouped by `labTestId`. */
  private async fetchRanges(
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, LabTestReferenceRange[]>> {
    const rows = await this.prisma.labTestReferenceRange.findMany({
      where: { labTestId: { in: ids }, tenantId, deletedAt: null },
      // Same order as the Master Data editor (see `composeWithChildren`).
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return this.groupByKey(rows, (r) => r.labTestId);
  }

  /** All active reference values grouped by `labTestId`. */
  private async fetchValues(
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, LabTestReferenceValue[]>> {
    const rows = await this.prisma.labTestReferenceValue.findMany({
      where: { labTestId: { in: ids }, tenantId, deletedAt: null },
      // Same order as the Master Data editor (see `composeWithChildren`).
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return this.groupByKey(rows, (r) => r.labTestId);
  }

  /** Count active child rows of one model per test, keyed by `labTestId`. */
  private async countByTest(
    model: 'labTestSample' | 'labTestResultParam',
    tenantId: string | null,
    ids: string[],
  ): Promise<Map<string, number>> {
    const where = { labTestId: { in: ids }, tenantId, deletedAt: null };
    const grouped =
      model === 'labTestSample'
        ? await this.prisma.labTestSample.groupBy({
            by: ['labTestId'],
            where,
            _count: { _all: true },
          })
        : await this.prisma.labTestResultParam.groupBy({
            by: ['labTestId'],
            where,
            _count: { _all: true },
          });
    const map = new Map<string, number>();
    for (const g of grouped) {
      map.set(g.labTestId, g._count._all);
    }
    return map;
  }

  /** Group an array of rows into a `key → rows[]` map (insertion order preserved). */
  private groupByKey<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
    const map = new Map<string, T[]>();
    for (const r of rows) {
      const k = key(r);
      const arr = map.get(k);
      if (arr) {
        arr.push(r);
      } else {
        map.set(k, [r]);
      }
    }
    return map;
  }

  /** Index a list of result parameters by their id (for range/value denormalisation). */
  private indexById(
    params: LabTestResultParam[],
  ): Map<string, LabTestResultParam> {
    const map = new Map<string, LabTestResultParam>();
    for (const p of params) {
      map.set(p.id, p);
    }
    return map;
  }

  /** The "current" version entry: the open one (`effectiveTo === null`) else the highest. */
  private currentVersion(
    history: LabTestVersionEntry[],
  ): LabTestVersionEntry | null {
    const open = history.find((e) => e.effectiveTo === null);
    if (open) {
      return open;
    }
    return history.reduce<LabTestVersionEntry | null>(
      (acc, e) => (!acc || e.version > acc.version ? e : acc),
      null,
    );
  }

  /**
   * Update a lab test. Core fields are patched; when `samples` or `resultParams`
   * is provided, that whole child set is replaced (old active rows soft-deleted,
   * the new set created) in one transaction. For a Branch Master Data test, the
   * resulting TAT is propagated to its Lab Test List copies in every list (see
   * `propagateTatToBranchLabTestCopies`; branch-customised TAT is kept).
   * @param masterDataId parent master data id
   * @param labTestId lab test id
   * @param tenantId tenant scope
   * @param dto partial update
   * @throws LabTestNotFoundException / ValidationException / conflict exceptions
   */
  async update(
    masterDataId: string,
    labTestId: string,
    tenantId: string,
    dto: UpdateLabTestDto,
  ): Promise<LabTestWithChildren> {
    const existing = await this.findCoreById(labTestId, masterDataId, tenantId);
    // Branch Admin may deactivate a test but never reactivate it — only Business
    // Admin controls activation (spec §3). A branch Master Data row carries a
    // non-null `branchId`; the tenant catalogue (branchId null) and the
    // server-side sync propagation are unaffected.
    if (
      existing.branchId !== null &&
      dto.isActive === true &&
      existing.isActive === false
    ) {
      throw new BranchTestReactivationForbiddenException(labTestId);
    }
    // Samples may be omitted (left unchanged), but never cleared to empty — a
    // lab test must always keep at least one sample.
    if (dto.samples !== undefined && dto.samples.length < 1) {
      throw new LabTestSampleRequiredException();
    }
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? existing.priceMsrp,
      priceMaximum: dto.priceMaximum ?? existing.priceMaximum,
      priceMinimum: dto.priceMinimum ?? existing.priceMinimum,
      isMandatoryTest: dto.isMandatoryTest ?? existing.isMandatoryTest,
      mandatoryDeptId: dto.mandatoryDeptId ?? existing.mandatoryDeptId ?? null,
      isRepeatIntervalRestriction:
        dto.isRepeatIntervalRestriction ?? existing.isRepeatIntervalRestriction,
      repeatIntervalValue:
        dto.repeatIntervalValue ?? existing.repeatIntervalValue ?? null,
      repeatIntervalUnit:
        dto.repeatIntervalUnit ?? existing.repeatIntervalUnit ?? null,
    });
    await this.assertCatalogueRefs(tenantId, {
      departmentId: dto.departmentId,
      categoryId: dto.categoryId,
      subCategoryId: dto.subCategoryId,
      mandatoryDeptId: dto.mandatoryDeptId,
      mandatoryCatId: dto.mandatoryCatId,
      mandatorySubcatId: dto.mandatorySubcatId,
    });
    await this.assertReportTemplate(tenantId, dto.reportTemplateId);
    (dto.resultParams ?? []).forEach((p) => this.assertParam(p));
    this.assertFormulaSet(dto.resultParams ?? []);
    await this.assertLabAdapterRefs(tenantId, dto.resultParams ?? []);
    // Merged with the stored columns; untouched → left as is.
    const ageRestriction = resolveAgeRestriction(dto, existing);

    const { samples, resultParams, ...scalars } = dto;
    // A display name that merely mirrored the test name must follow a rename —
    // otherwise every screen that prefers `testDisplayName` (Lab Test List,
    // reports) keeps showing the OLD name while Master Data shows the new one.
    // The editor re-sends the stored display name on every save, so "not
    // explicitly changed" = absent or equal to the stored value. A customised
    // display name (differs from the old test name) is never touched.
    const nextDisplay = mirroredDisplayName(existing, dto);
    if (nextDisplay !== undefined) scalars.testDisplayName = nextDisplay;
    const now = new Date();
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        await tx.labTest.update({
          where: { id: labTestId },
          data: { ...scalars, ...ageRestriction },
        });
        if (existing.branchId) {
          await this.propagateTatToBranchLabTestCopies(
            tx,
            tenantId,
            existing.branchId,
            [
              {
                branchTestId: labTestId,
                prev: pickTat(existing),
                next: applyTatChanges(pickTat(existing), scalars),
              },
            ],
          );
        }
        if (samples !== undefined) {
          const where = { labTestId, tenantId, deletedAt: null };
          // A Sample Name / Type this test already has may stay although it was disabled since.
          const current = await tx.labTestSample.findMany({
            where,
            select: { sampleName: true, sampleType: true },
          });
          await tx.labTestSample.updateMany({
            where,
            data: { deletedAt: now },
          });
          await this.createSamples(
            tx,
            tenantId,
            existing.branchId,
            labTestId,
            samples,
            { current },
          );
        }
        if (resultParams !== undefined) {
          // Match-by-`parameterCode` and patch in place (see `upsertParamsByCode`
          // doc) — a blind soft-delete-and-recreate here would regenerate every
          // parameter's id on each save and orphan any `LabReportResultValue`
          // (and `CriticalAlert`/`OutOfRangeFlag`) already pointing at it.
          await this.upsertParamsByCode(
            tx,
            tenantId,
            existing.branchId,
            labTestId,
            resultParams,
            now,
          );
        }
      });
    } catch (e) {
      this.rethrowConflict(e, dto.testName ?? '', dto.testCode ?? '');
      throw e;
    }
    return this.findById(masterDataId, labTestId, tenantId);
  }

  /**
   * Soft-delete a lab test and cascade soft-delete all of its children
   * (samples, params, reference ranges/values) in one transaction.
   * @param masterDataId parent master data id
   * @param labTestId lab test id
   * @param tenantId tenant scope
   * @throws LabTestNotFoundException if missing/soft-deleted/other master data
   */
  async remove(
    masterDataId: string,
    labTestId: string,
    tenantId: string,
  ): Promise<LabTest> {
    await this.findCoreById(labTestId, masterDataId, tenantId);
    return this.prisma.withTenant(tenantId, (tx) =>
      this.cascadeDeleteTest(tx, labTestId, tenantId, new Date()),
    );
  }

  /**
   * Soft-delete cascade body shared by `remove()` (user-initiated) and
   * `syncTestsIntoBranch` (orphan cleanup for a tenant-deleted source test).
   * Assumes the caller has already validated the test and owns the tx.
   */
  private async cascadeDeleteTest(
    tx: Prisma.TransactionClient,
    labTestId: string,
    tenantId: string,
    now: Date,
  ): Promise<LabTest> {
    const where = { labTestId, tenantId, deletedAt: null };
    await tx.labTestReferenceRange.updateMany({
      where,
      data: { deletedAt: now },
    });
    await tx.labTestReferenceValue.updateMany({
      where,
      data: { deletedAt: now },
    });
    await tx.labTestResultParam.updateMany({
      where,
      data: { deletedAt: now },
    });
    await tx.labTestSample.updateMany({ where, data: { deletedAt: now } });
    return tx.labTest.update({
      where: { id: labTestId },
      data: { deletedAt: now },
    });
  }

  /**
   * Append a version entry to a lab test's `versionHistory`. `version` auto-
   * increments; the previous open entry's `effectiveTo` is set to the new
   * `effectiveFrom − 1 day`; the new entry's `effectiveTo` is null.
   * @param masterDataId parent master data id
   * @param labTestId lab test id
   * @param tenantId tenant scope
   * @param actorId person id recorded as `modifiedBy`
   * @param dto effective-from (+ optional approver)
   * @throws LabTestNotFoundException if missing/soft-deleted/other master data
   */
  async addVersion(
    masterDataId: string,
    labTestId: string,
    tenantId: string,
    actorId: string,
    dto: AddLabTestVersionDto,
  ): Promise<LabTest> {
    const labTest = await this.findCoreById(labTestId, masterDataId, tenantId);
    const history = this.readVersionHistory(labTest.versionHistory);
    const effectiveFrom = dto.effectiveFrom.slice(0, 10);
    const open = history.find((e) => e.effectiveTo === null);
    if (open) {
      open.effectiveTo = this.previousDay(effectiveFrom);
    }
    const nextVersion =
      history.reduce((max, e) => Math.max(max, e.version), 0) + 1;
    history.push({
      version: nextVersion,
      effectiveFrom,
      effectiveTo: null,
      modifiedBy: actorId,
      approvedBy: dto.approvedBy ?? null,
    });
    return this.prisma.labTest.update({
      where: { id: labTestId },
      data: { versionHistory: history as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * Deep-clone all active lab tests from a source master data into a target
   * (both in the caller's tenant). Each test plus its samples, params, and
   * reference ranges/values is copied with fresh ids, the target's `branchId`,
   * and a fresh `versionHistory` v1. A source test is skipped if its `testName`
   * or `testCode` already exists (active) in the target.
   * @param sourceMasterDataId master data to copy from
   * @param targetMasterDataId master data to copy into
   * @param tenantId tenant scope
   * @returns counts of copied vs skipped tests
   * @throws MasterDataNotFoundException if either master data is missing/other tenant
   */
  async cloneAll(
    sourceMasterDataId: string,
    targetMasterDataId: string,
    tenantId: string,
  ): Promise<CloneResult> {
    await this.masterDataService.findById(sourceMasterDataId, tenantId);
    const target = await this.masterDataService.findById(
      targetMasterDataId,
      tenantId,
    );
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sourceTests = await tx.labTest.findMany({
        where: { masterDataId: sourceMasterDataId, tenantId, deletedAt: null },
      });
      const existing = await tx.labTest.findMany({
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
   * Sync (update-or-create-or-delete) all active lab tests from a Tenant Master
   * Data into a Branch Master Data, keyed on `sourceMasterLabTestId` (falling
   * back to `testCode`, then — only for a row whose link is stale — `testName`,
   * to adopt a legacy or stale-linked branch row: both are unique per master
   * data, so creating alongside one would collide; e.g. a tenant test deleted
   * and re-created under the same name with a new code). Matching is tiered
   * across all tenant tests and each branch row is adopted at most once. An
   * end state that would still duplicate a name/code is rejected up front
   * with `MasterDataImportConflictException` (409) before any write. Runs in
   * order: match, delete orphans/duplicates, park swapped names/codes on a
   * placeholder, update matched, clone unmatched — so no step trips the
   * name/code unique indexes on a row a later step would have removed. A
   * matched branch test has its scalars fully overwritten from the tenant
   * test (version bumped); its samples are rebuilt (full-replace)
   * but its result params are matched-and-patched by `parameterCode` via
   * `upsertTestChildren`, preserving each matched param's id (and thus any
   * `LabReportResultValue` already saved against it) — see that method's doc.
   * An unmatched tenant test is cloned. Runs inside the caller's transaction.
   * Returns a
   * `tenantTestId → branchTestId` map (so panels can remap membership) plus
   * counts. A branch test whose tenant source has been soft-deleted (i.e. no
   * longer among the active `sourceTests`) is itself soft-deleted, cascading
   * to its children — UNLESS its `sourceMasterLabTestId` is NULL, meaning it
   * was hand-created/never synced, which is always left untouched. Each matched
   * test's TAT is then carried on into its branch Lab Test List copies across
   * every list (see `propagateTatToBranchLabTestCopies`), so a TAT configured in
   * Tenant Master Data reaches Create Order without a manual per-list Sync.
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
    options: MasterDataSyncOptions,
    onProgress?: MasterDataSyncProgressListener,
  ): Promise<{
    testIdMap: Map<string, string>;
    created: number;
    updated: number;
    deleted: number;
    /**
     * Branch Master Data tests overwritten by this sync, with their pre-update
     * state. The caller MUST pass these to {@link refreshBranchListCopies} AFTER
     * its transaction commits, so the Lab Test List copies (name, code, …) follow.
     */
    listRefreshes: { branchTestId: string; prevCopy: LabTest }[];
  }> {
    const {
      tenantId,
      branchId,
      tenantMasterDataId,
      branchMasterDataId,
      actorId,
    } = params;
    const sourceTests = await tx.labTest.findMany({
      where: { masterDataId: tenantMasterDataId, tenantId, deletedAt: null },
    });
    const branchTests = await tx.labTest.findMany({
      where: { masterDataId: branchMasterDataId, tenantId, deletedAt: null },
    });
    const sourceIds = new Set(sourceTests.map((t) => t.id));

    // Match in tiers across ALL tenant tests — every source link first, then
    // every code, then every name — so a weaker key (e.g. a re-created test's
    // name) can never claim a branch row that a stronger key of another tenant
    // test points at, whatever order `sourceTests` comes back in. Each branch
    // row is adopted at most once; oldest first, so if two branch rows carry
    // the same source link the older one is kept. The name tier only adopts a
    // row whose source link is stale (its tenant test is gone) — never a
    // hand-created row (NULL link) that merely shares a name.
    const byAge = [...branchTests].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
    const matches = new Map<string, LabTest>(); // tenant test id → branch row
    const matchedIds = new Set<string>();
    const isStale = (t: LabTest) =>
      t.sourceMasterLabTestId !== null &&
      !sourceIds.has(t.sourceMasterLabTestId);
    const tiers: [(t: LabTest) => string | null, (s: LabTest) => string][] = [
      [(t) => t.sourceMasterLabTestId, (s) => s.id],
      [(t) => t.testCode, (s) => s.testCode],
      [(t) => (isStale(t) ? t.testName : null), (s) => s.testName],
    ];
    for (const [branchKey, sourceKey] of tiers) {
      const index = new Map<string, LabTest>();
      for (const t of byAge) {
        const key = branchKey(t);
        if (key && !matchedIds.has(t.id) && !index.has(key)) index.set(key, t);
      }
      for (const src of sourceTests) {
        if (matches.has(src.id)) continue;
        const target = index.get(sourceKey(src));
        if (target && !matchedIds.has(target.id)) {
          matches.set(src.id, target);
          matchedIds.add(target.id);
        }
      }
    }

    // Leftovers: unadopted branch rows that were sync-derived — either their
    // tenant source is gone (orphan) or another, older branch row already
    // carries the same source link (duplicate). Hand-created rows (NULL link)
    // are never touched.
    const orphans = branchTests.filter(
      (t) => !matchedIds.has(t.id) && t.sourceMasterLabTestId !== null,
    );
    const orphanIds = new Set(orphans.map((t) => t.id));

    // Pre-flight: the end state must not have two active tests sharing a name or
    // code (the partial unique indexes would reject it mid-way). Fail with a
    // readable 409 before any write instead of a raw P2002 → 500. The surviving
    // set depends on the mode: a FULL import renames matched rows to the tenant
    // values and deletes orphans; an ADDITIVE import (Import "No") leaves every
    // existing branch row as-is and only adds the unmatched tenant tests.
    const survivors = branchTests.filter(
      (t) =>
        !(options.updateExisting && matchedIds.has(t.id)) &&
        !(options.deleteOrphans && orphanIds.has(t.id)),
    );
    const incoming = options.updateExisting
      ? sourceTests
      : sourceTests.filter((s) => !matches.has(s.id));
    const finalRows = [...survivors, ...incoming];
    const conflicts: { field: 'name' | 'code'; value: string }[] = [];
    for (const field of ['name', 'code'] as const) {
      const seen = new Set<string>();
      for (const t of finalRows) {
        const value = field === 'name' ? t.testName : t.testCode;
        if (seen.has(value)) conflicts.push({ field, value });
        seen.add(value);
      }
    }
    if (conflicts.length) {
      throw new MasterDataImportConflictException(conflicts);
    }
    await onProgress?.({
      type: 'tests-planned',
      total: sourceTests.length,
      toUpdate: options.updateExisting ? matches.size : 0,
      toCreate: sourceTests.length - matches.size,
    });

    // Orphans are soft-deleted BEFORE any update or create, so one still
    // holding a name/code can't trip the partial unique indexes when another
    // test is renamed/re-coded onto it. Skipped entirely in additive mode
    // (Import "No" leaves existing branch data untouched).
    const orphansToDelete = options.deleteOrphans ? orphans : [];
    await onProgress?.({
      type: 'phase',
      phase: 'REMOVING',
      count: orphansToDelete.length,
    });
    const now = new Date();
    let deleted = 0;
    for (const orphan of orphansToDelete) {
      await this.cascadeDeleteTest(tx, orphan.id, tenantId, now);
      deleted += 1;
    }
    if (orphansToDelete.length) {
      await this.cascadeDeleteBranchLabTestCopies(
        tx,
        tenantId,
        branchId,
        orphansToDelete.map((o) => o.id),
        now,
      );
    }

    const testIdMap = new Map<string, string>();
    const tatChanges: {
      branchTestId: string;
      prev: TatConfig;
      next: TatConfig;
    }[] = [];
    let created = 0;
    let updated = 0;
    const listRefreshes: { branchTestId: string; prevCopy: LabTest }[] = [];
    const toCreate: LabTest[] = [];
    // Progress is reported per batch of tests processed (updated or cloned);
    // everything stays inside the caller's transaction.
    let processed = 0;
    const tick = async () => {
      processed += 1;
      if (processed % MASTER_DATA_SYNC_BATCH_SIZE === 0) {
        await onProgress?.({ type: 'tests-processed', processed });
      }
    };
    await onProgress?.({ type: 'phase', phase: 'TESTS' });

    // Matched rows that must move OFF a name/code another matched row is
    // moving ONTO (e.g. two tenant tests swapped names) first get a unique
    // placeholder, so the per-row updates below can't collide mid-way. Only
    // relevant when we actually update matched rows (skipped in additive mode).
    if (options.updateExisting) {
      const wantedNames = new Set<string>();
      const wantedCodes = new Set<string>();
      for (const src of sourceTests) {
        const target = matches.get(src.id);
        if (!target) continue;
        if (src.testName !== target.testName) wantedNames.add(src.testName);
        if (src.testCode !== target.testCode) wantedCodes.add(src.testCode);
      }
      for (const src of sourceTests) {
        const target = matches.get(src.id);
        if (!target) continue;
        const freeName =
          src.testName !== target.testName && wantedNames.has(target.testName);
        const freeCode =
          src.testCode !== target.testCode && wantedCodes.has(target.testCode);
        if (freeName || freeCode) {
          await tx.labTest.update({
            where: { id: target.id },
            data: {
              ...(freeName && { testName: `__import__${target.id}` }),
              ...(freeCode && { testCode: `__import__${target.id}` }),
            },
          });
        }
      }
    }

    for (const src of sourceTests) {
      const target = matches.get(src.id);
      if (target) {
        // Additive mode (Import "No"): leave the existing branch row and its
        // branch-specific config completely untouched — but still map it so a
        // panel's membership remaps onto the existing branch copy.
        if (!options.updateExisting) {
          testIdMap.set(src.id, target.id);
          continue;
        }
        listRefreshes.push({ branchTestId: target.id, prevCopy: target });
        tatChanges.push({
          branchTestId: target.id,
          prev: pickTat(target),
          next: pickTat(src),
        });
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
        // Tenant test scalars win; identity/scope preserved. Branch-editable
        // columns are preserved unless `overrideBranchEditable` (Import "Yes").
        const syncData = this.buildBranchSyncData(
          src,
          options.overrideBranchEditable,
        );
        this.clampBranchPrices(
          syncData,
          target,
          options.overrideBranchEditable,
        );
        await tx.labTest.update({
          where: { id: target.id },
          data: {
            ...syncData,
            sourceMasterLabTestId: src.id,
            versionHistory: history as unknown as Prisma.InputJsonValue,
          },
        });
        // Rebuild samples (no natural key, full-replace); match-and-patch
        // params by `parameterCode` instead of hard-deleting them, so an
        // existing `LabReportResultValue.resultParamId` isn't orphaned (see
        // `upsertTestChildren` doc).
        await tx.labTestSample.deleteMany({
          where: { labTestId: target.id, tenantId },
        });
        await this.upsertTestChildren(tx, src.id, src.tenantId, {
          tenantId,
          branchId,
          labTestId: target.id,
        });
        testIdMap.set(src.id, target.id);
        updated += 1;
        await tick();
      } else {
        toCreate.push(src);
      }
    }
    // Carry the (possibly new) TAT on into the branch's Lab Test List copies —
    // also fills copies that went stale before this propagation existed.
    await this.propagateTatToBranchLabTestCopies(
      tx,
      tenantId,
      branchId,
      tatChanges,
    );

    for (const src of toCreate) {
      const cloned = await this.clonePersistTest(tx, src, {
        tenantId,
        branchId,
        masterDataId: branchMasterDataId,
        source: DataSource.TENANT,
        actorId,
        sourceMasterLabTestId: src.id,
      });
      testIdMap.set(src.id, cloned.id);
      created += 1;
      await tick();
    }
    if (processed % MASTER_DATA_SYNC_BATCH_SIZE !== 0 || processed === 0) {
      await onProgress?.({ type: 'tests-processed', processed });
    }

    return { testIdMap, created, updated, deleted, listRefreshes };
  }

  /**
   * Carry Branch Master Data tests that a Tenant→Branch "Import Master Data"
   * sync just overwrote on into the branch's Lab Test List copies (every list),
   * via the registered refresher — the same step the Business Admin edit
   * propagation runs. Without it the import only moved TAT, leaving a renamed /
   * re-coded test stale in the Lab Test List. Call AFTER the sync transaction
   * commits (the refresher reads and writes in its own transactions). Failures
   * are isolated per test and logged; they never fail the import.
   * @returns how many list rows were updated
   */
  async refreshBranchListCopies(
    params: {
      tenantId: string;
      branchId: string;
      branchMasterDataId: string;
      actorId: string | null;
    },
    refreshes: { branchTestId: string; prevCopy: LabTest }[],
  ): Promise<number> {
    if (!this.branchListRefresher) return 0;
    let total = 0;
    for (const r of refreshes) {
      try {
        total += await this.branchListRefresher({ ...params, ...r });
      } catch (e) {
        this.logger.error(
          `Lab Test List refresh failed for branch ${params.branchId}, test ${r.branchTestId}: ${(e as Error).message}`,
        );
      }
    }
    return total;
  }

  /**
   * Propagate a Business Admin (Tenant Master Data) lab-test change to EVERY
   * branch that already holds a copy of it — the "sync to all branches" step
   * (spec §1). For each live branch whose Branch Master Data has a matching copy
   * (by `sourceMasterLabTestId`, then `testCode`):
   * - an edited source overwrites the copy's BUSINESS-OWNED fields while
   *   preserving the branch's branch-editable fields (see
   *   {@link BRANCH_EDITABLE_TEST_KEYS}) and rebuilds its children;
   * - a soft-deleted source (a Business Admin delete) soft-deletes the branch
   *   copy (delete propagates across all branches, per product decision).
   * Brand-new tests are NOT pushed — a branch pulls those in via "Import Master
   * Data". Each branch runs in its OWN `withTenant` transaction, so one branch's
   * failure doesn't roll back the others. Call this right AFTER the Tenant Master
   * Data edit/delete has been saved.
   * @param tenantId tenant scope
   * @param masterDataId the Tenant Master Data the edited test belongs to
   * @param tenantLabTestId the edited/removed Tenant Master Data lab-test id
   * @param actorId person recorded on the branch copy's version bump (or null)
   * @returns branch copy counts: how many were updated vs removed
   * @throws LabTestNotFoundException if the test isn't in that master data/tenant
   */
  async propagateTestToAllBranches(
    tenantId: string,
    masterDataId: string,
    tenantLabTestId: string,
    actorId: string | null,
  ): Promise<{
    branchesUpdated: number;
    branchesDeleted: number;
    listCopiesUpdated: number;
    listRefreshFailures: number;
  }> {
    // Look the source up INCLUDING soft-deleted so a Business Admin delete can
    // cascade; scoped to the given (tenant-level) master data.
    const source = await this.prisma.labTest.findFirst({
      where: { id: tenantLabTestId, masterDataId, tenantId },
    });
    if (!source) {
      throw new LabTestNotFoundException(tenantLabTestId);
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
        // Carry the edit on into the branch's Lab Test List rows (every list,
        // duplicates included). Runs after the branch's Master Data tx commits
        // (source children are read outside a tx) and is isolated per branch.
        if (this.branchListRefresher) {
          try {
            listCopiesUpdated += await this.branchListRefresher({
              tenantId,
              branchId,
              branchMasterDataId: branchMd.id,
              branchTestId: outcome.copyId,
              prevCopy: outcome.prevCopy,
              actorId,
            });
          } catch (e) {
            listRefreshFailures += 1;
            this.logger.error(
              `Lab Test List refresh failed for branch ${branchId}, test ${outcome.copyId}: ${(e as Error).message}`,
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
   * Apply one Tenant→Branch test propagation inside the caller's transaction:
   * find the branch copy (source link, then code), then either update its
   * business-owned fields (branch-editable preserved; prices clamped) and rebuild
   * its children, or soft-delete it when the source is gone. Returns which
   * happened (`'skipped'` when the branch holds no copy).
   */
  private async propagateTestIntoBranch(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      branchId: string;
      branchMasterDataId: string;
      source: LabTest;
      isDeleted: boolean;
      actorId: string | null;
    },
  ): Promise<
    | { result: 'skipped' }
    | { result: 'deleted' }
    | { result: 'updated'; copyId: string; prevCopy: LabTest }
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
      (await tx.labTest.findFirst({
        where: {
          masterDataId: branchMasterDataId,
          tenantId,
          sourceMasterLabTestId: source.id,
          deletedAt: null,
        },
      })) ??
      (await tx.labTest.findFirst({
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
      await this.cascadeDeleteTest(tx, copy.id, tenantId, now);
      await this.cascadeDeleteBranchLabTestCopies(
        tx,
        tenantId,
        branchId,
        [copy.id],
        now,
        { allLists: true },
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
    await tx.labTest.update({
      where: { id: copy.id },
      data: {
        ...syncData,
        sourceMasterLabTestId: source.id,
        versionHistory: history as unknown as Prisma.InputJsonValue,
      },
    });
    await tx.labTestSample.deleteMany({
      where: { labTestId: copy.id, tenantId },
    });
    await this.upsertTestChildren(tx, source.id, source.tenantId, {
      tenantId,
      branchId,
      labTestId: copy.id,
    });
    await this.propagateTatToBranchLabTestCopies(tx, tenantId, branchId, [
      {
        branchTestId: copy.id,
        prev: pickTat(copy),
        next: pickTat(source),
      },
    ]);
    return { result: 'updated', copyId: copy.id, prevCopy: copy };
  }

  /**
   * Soft-delete the branch's operational `BranchLabTest` copies (Lab Test List)
   * whose `sourceLabTestId` points at a Branch Master Data test that was just
   * soft-deleted as an orphan (its tenant source is gone). Scoped to the branch's
   * default (Walk-in) list only — the one connected to Master Data, matching
   * `BranchLabTestService.syncFromMasterData`'s own scope — and excludes user
   * duplicates (`isDuplicate: true`), which are already independently decoupled.
   * If the group's promoted-to-default row was among the deleted, promotes a
   * remaining active sibling (same `sourceLabTestId`) so the group stays
   * orderable, mirroring `BranchLabTestService.remove()`. Runs inside the
   * caller's tx; no-op if the branch has never imported into its Lab Test List.
   */
  private async cascadeDeleteBranchLabTestCopies(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    orphanSourceIds: string[],
    now: Date,
    opts: { allLists?: boolean } = {},
  ): Promise<void> {
    // `allLists` (Business Admin delete propagation): remove the copies from
    // EVERY list of the branch, user duplicates included — the whole variant
    // group goes, so no sibling promotion is needed. Default (orphan cleanup
    // during import) stays Walk-in-only, non-duplicates only.
    if (opts.allLists) {
      await tx.branchLabTest.updateMany({
        where: {
          tenantId,
          branchId,
          deletedAt: null,
          sourceLabTestId: { in: orphanSourceIds },
        },
        data: { deletedAt: now },
      });
      return;
    }
    const walkIn = await tx.branchLabTestList.findFirst({
      where: { tenantId, branchId, isDefault: true, deletedAt: null },
      select: { id: true },
    });
    if (!walkIn) {
      return;
    }
    const copies = await tx.branchLabTest.findMany({
      where: {
        tenantId,
        branchId,
        listId: walkIn.id,
        deletedAt: null,
        isDuplicate: false,
        sourceLabTestId: { in: orphanSourceIds },
      },
      select: { id: true, isDefault: true, sourceLabTestId: true },
    });
    for (const copy of copies) {
      await tx.branchLabTest.update({
        where: { id: copy.id },
        data: { deletedAt: now },
      });
      if (copy.isDefault && copy.sourceLabTestId) {
        const sibling = await tx.branchLabTest.findFirst({
          where: {
            tenantId,
            branchId,
            sourceLabTestId: copy.sourceLabTestId,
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
  }

  /**
   * Push Branch Master Data lab tests' TAT into their operational `BranchLabTest`
   * copies — the rows the Create-Order Diagnostic Items table (`/branch-lab-tests/
   * options`) and the TAT engine read. Without this, a TAT set/changed in Master
   * Data never reached a Lab Test List until a manual per-list "Sync".
   * Covers every list of the branch (Walk-in AND PT-category/referral lists — an
   * order may resolve to any of them) but excludes user duplicates
   * (`isDuplicate: true`), which are independently decoupled per the sync
   * contract. A copy takes the new TAT only when {@link shouldInheritTat} says it
   * wasn't customised at branch level (empty, or still equal to the previous
   * master TAT); branch overrides are kept. Runs inside the caller's tx.
   * @param changes each branch master test's TAT before/after the write
   */
  private async propagateTatToBranchLabTestCopies(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string,
    changes: { branchTestId: string; prev: TatConfig; next: TatConfig }[],
  ): Promise<void> {
    if (changes.length === 0) {
      return;
    }
    const copies = await tx.branchLabTest.findMany({
      where: {
        tenantId,
        branchId,
        deletedAt: null,
        isDuplicate: false,
        sourceLabTestId: { in: changes.map((c) => c.branchTestId) },
      },
      select: { id: true, sourceLabTestId: true, ...TAT_SELECT },
    });
    for (const { branchTestId, prev, next } of changes) {
      const ids = copies
        .filter(
          (c) =>
            c.sourceLabTestId === branchTestId &&
            shouldInheritTat(pickTat(c), prev, next),
        )
        .map((c) => c.id);
      if (ids.length) {
        await tx.branchLabTest.updateMany({
          where: { id: { in: ids } },
          data: next,
        });
      }
    }
  }

  /**
   * Deep-copy one (already-loaded) lab test plus its samples, result params and
   * each param's reference ranges/values into a NEW test with fresh ids, the
   * given scope (`tenantId`/`branchId`/`masterDataId`/`source`) and a fresh
   * `versionHistory` v1. Child rows are read from the SOURCE's own scope
   * (`src.tenantId`) — which is NULL for a SITE_ADMIN template — so this serves
   * both tenant→tenant cloning and SITE_ADMIN→tenant template adoption. On a
   * template adoption the template's classification (SITE_ADMIN department /
   * category / sub-category) is re-pointed at the tenant's own rows (see
   * `adoptTemplateClassification`). Runs inside the caller's transaction (`tx`);
   * the caller owns commit/rollback.
   * @returns the newly-created lab test core row
   */
  private async clonePersistTest(
    tx: Prisma.TransactionClient,
    src: LabTest,
    target: {
      tenantId: string | null;
      branchId: string | null;
      masterDataId: string | null;
      source: DataSource;
      actorId: string | null;
      /** Set on a Tenant→Branch MD sync to link the branch copy to its source. */
      sourceMasterLabTestId?: string | null;
    },
  ): Promise<LabTest> {
    const { tenantId, branchId, masterDataId, source, actorId } = target;
    const srcTenantId = src.tenantId;
    // Track provenance only when adopting a SITE_ADMIN template into a tenant;
    // a tenant→tenant clone (e.g. between master datas) keeps `clonedFromId` NULL.
    const clonedFromId = src.source === DataSource.SITE_ADMIN ? src.id : null;
    // A template's classification points at SITE_ADMIN catalogue rows; the
    // tenant copy must point at the tenant's own department/category/sub-category.
    const classification =
      src.source === DataSource.SITE_ADMIN && tenantId
        ? await this.adoptTemplateClassification(tx, src, tenantId)
        : {};
    const newTest = await tx.labTest.create({
      data: {
        ...this.stripMeta(src),
        ...classification,
        tenantId,
        branchId,
        masterDataId,
        source,
        clonedFromId,
        sourceMasterLabTestId: target.sourceMasterLabTestId ?? null,
        versionHistory: [
          this.seedVersion(actorId),
        ] as unknown as Prisma.InputJsonValue,
      } as Prisma.LabTestUncheckedCreateInput,
    });

    await this.copyTestChildren(tx, src.id, srcTenantId, {
      tenantId,
      branchId,
      labTestId: newTest.id,
    });
    return newTest;
  }

  /**
   * Re-point a SITE_ADMIN template's classification (department / category /
   * sub-category templates) at the tenant's own rows, for a tenant copy of the
   * template (import, clone, sync, panel adoption). Resolved in order department →
   * category → sub-category so a parent adopted for one is reused by the next.
   * Each ref resolves via `adoptCatalogueTemplate`; a ref whose template is gone
   * resolves to null (left blank) so the import itself never fails on it.
   * Runs inside the caller's tenant transaction.
   * @param tx the caller's transaction client (already in `withTenant`)
   * @param template the SITE_ADMIN template lab test being copied
   * @param tenantId the target tenant
   */
  private async adoptTemplateClassification(
    tx: Prisma.TransactionClient,
    template: Pick<LabTest, 'departmentId' | 'categoryId' | 'subCategoryId'>,
    tenantId: string,
  ): Promise<{
    departmentId: string | null;
    categoryId: string | null;
    subCategoryId: string | null;
  }> {
    const adopt = (model: CatalogueModel, id: string | null) =>
      id ? this.adoptCatalogueTemplate(tx, model, id, tenantId) : null;
    const departmentId = await adopt('department', template.departmentId);
    const categoryId = await adopt('category', template.categoryId);
    const subCategoryId = await adopt('subCategory', template.subCategoryId);
    return { departmentId, categoryId, subCategoryId };
  }

  /**
   * The tenant's row for one SITE_ADMIN catalogue template, adopting it if needed:
   *  1. the tenant's existing copy of the template (`clonedFromId`);
   *  2. else a live tenant row with the same name (case-insensitive) — linked to
   *     the template (`clonedFromId` set, if it had none) so the clone services'
   *     own parent cascade reuses it instead of inserting a duplicate name;
   *  3. else the template's parent (category → department, sub-category →
   *     category or department) is resolved the same way first, then the
   *     template is cloned by its service's `cloneTemplateWithinTx`.
   * @returns the tenant row id, or null when the template (or its parent) is no
   *   longer a live SITE_ADMIN template
   */
  private async adoptCatalogueTemplate(
    tx: Prisma.TransactionClient,
    model: CatalogueModel,
    templateId: string,
    tenantId: string,
  ): Promise<string | null> {
    const rows = tx[model] as unknown as CatalogueTemplateDelegate;
    const copy = await rows.findFirst({
      where: { tenantId, clonedFromId: templateId, deletedAt: null },
      select: { id: true },
    });
    if (copy?.id) return copy.id;

    const template = await rows.findFirst({
      where: { id: templateId, tenantId: null, deletedAt: null },
      select: { name: true, ...CATALOGUE_PARENT_SELECT[model] },
    });
    if (!template?.name) return null;

    const sameName = await rows.findFirst({
      where: {
        tenantId,
        name: { equals: template.name, mode: 'insensitive' },
        deletedAt: null,
      },
      select: { id: true, clonedFromId: true },
    });
    if (sameName?.id) {
      if (!sameName.clonedFromId) {
        await rows.update({
          where: { id: sameName.id },
          data: { clonedFromId: templateId },
        });
      }
      return sameName.id;
    }

    // Resolve the parent first (reuse / link / adopt), so the clone service's
    // own parent cascade finds it by `clonedFromId`.
    if (
      template.departmentId &&
      !(await this.adoptCatalogueTemplate(
        tx,
        'department',
        template.departmentId,
        tenantId,
      ))
    ) {
      return null;
    }
    if (
      template.categoryId &&
      !(await this.adoptCatalogueTemplate(
        tx,
        'category',
        template.categoryId,
        tenantId,
      ))
    ) {
      return null;
    }
    const cloned =
      model === 'department'
        ? await this.departmentService.cloneTemplateWithinTx(
            tx,
            templateId,
            tenantId,
          )
        : model === 'category'
          ? await this.categoryService.cloneTemplateWithinTx(
              tx,
              templateId,
              tenantId,
            )
          : await this.subCategoryService.cloneTemplateWithinTx(
              tx,
              templateId,
              tenantId,
            );
    return cloned.id;
  }

  /**
   * Copy a lab test's children (samples, result params, and each param's
   * reference ranges/values) from `srcTestId` onto `target.labTestId`, re-scoping
   * them to `target.tenantId`/`branchId` and stripping meta keys. Shared by the
   * clone engine and by `syncTemplates` (which first hard-deletes the existing
   * children). Assumes the caller runs inside the correct tenant transaction.
   */
  private async copyTestChildren(
    tx: Prisma.TransactionClient,
    srcTestId: string,
    srcTenantId: string | null,
    target: {
      tenantId: string | null;
      branchId: string | null;
      labTestId: string;
    },
  ): Promise<void> {
    const { tenantId, branchId, labTestId } = target;
    await this.copySamples(tx, srcTestId, srcTenantId, target);

    const params = await tx.labTestResultParam.findMany({
      where: { labTestId: srcTestId, tenantId: srcTenantId, deletedAt: null },
    });
    for (const param of params) {
      const newParam = await tx.labTestResultParam.create({
        data: {
          ...this.stripMeta(param),
          tenantId,
          branchId,
          labTestId,
        } as Prisma.LabTestResultParamUncheckedCreateInput,
      });
      const ranges = await tx.labTestReferenceRange.findMany({
        where: { paramId: param.id, tenantId: srcTenantId, deletedAt: null },
      });
      if (ranges.length) {
        await tx.labTestReferenceRange.createMany({
          data: ranges.map((r) => ({
            ...this.stripMeta(r),
            tenantId,
            branchId,
            labTestId,
            paramId: newParam.id,
          })),
        });
      }
      const values = await tx.labTestReferenceValue.findMany({
        where: { paramId: param.id, tenantId: srcTenantId, deletedAt: null },
      });
      if (values.length) {
        await tx.labTestReferenceValue.createMany({
          data: values.map((v) => ({
            ...this.stripMeta(v),
            tenantId,
            branchId,
            labTestId,
            paramId: newParam.id,
          })) as Prisma.LabTestReferenceValueCreateManyInput[],
        });
      }
    }
  }

  /**
   * Refresh an EXISTING test's children (samples, result params, and each
   * param's reference ranges/values) from `srcTestId`, matching params by
   * `parameterCode` then `parameterName` (both case-insensitive, tiered across
   * all params) and patching them in place instead of
   * blindly deleting and recreating — same rationale as `upsertParamsByCode`:
   * other modules hold logical (non-FK) references to `LabTestResultParam.id`
   * (`LabReportResultValue.resultParamId`, `CriticalAlert.resultParamId`,
   * `OutOfRangeFlag.resultParamId`), so regenerating every param's id on every
   * sync would silently orphan any existing lab report tied to that
   * parameter. Used by `syncTestsIntoBranch` and `syncTemplates` in place of
   * `copyTestChildren` for a MATCHED (already-existing) target test —
   * `copyTestChildren` is still correct for a brand-new target with nothing to
   * preserve. Samples and reference ranges/values keep the existing
   * full-replace contract (neither carries a natural key). Assumes the caller
   * has already deleted the target's samples (this only recreates them) and
   * has NOT deleted the target's params/ranges/values.
   */
  private async upsertTestChildren(
    tx: Prisma.TransactionClient,
    srcTestId: string,
    srcTenantId: string | null,
    target: {
      tenantId: string | null;
      branchId: string | null;
      labTestId: string;
    },
  ): Promise<void> {
    const { tenantId, branchId, labTestId } = target;
    await this.copySamples(tx, srcTestId, srcTenantId, target);

    const existingParams = await tx.labTestResultParam.findMany({
      where: { labTestId, tenantId, deletedAt: null },
      select: { id: true, parameterCode: true, parameterName: true },
    });
    const srcParams = await tx.labTestResultParam.findMany({
      where: { labTestId: srcTestId, tenantId: srcTenantId, deletedAt: null },
    });

    // Match by `parameterCode` across ALL source params first, then fall back
    // to `parameterName` (both case-insensitive) for the rest, so a param whose
    // code changed upstream keeps its id — and the results saved against it.
    // Each existing param is matched at most once.
    const matchedIds = new Set<string>();
    const matchedBySrc = new Map<string, string>(); // src param id → existing id
    const paramTiers: ((p: {
      parameterCode: string;
      parameterName: string;
    }) => string)[] = [
      (p) => p.parameterCode.toLowerCase(),
      (p) => p.parameterName.trim().toLowerCase(),
    ];
    for (const key of paramTiers) {
      const index = new Map<string, string>();
      for (const p of existingParams) {
        if (!matchedIds.has(p.id) && !index.has(key(p)))
          index.set(key(p), p.id);
      }
      for (const param of srcParams) {
        if (matchedBySrc.has(param.id)) continue;
        const existingId = index.get(key(param));
        if (existingId && !matchedIds.has(existingId)) {
          matchedBySrc.set(param.id, existingId);
          matchedIds.add(existingId);
        }
      }
    }

    for (const param of srcParams) {
      const scalars = this.stripMeta(param);
      const existingId = matchedBySrc.get(param.id);

      let paramId: string;
      if (existingId) {
        await tx.labTestResultParam.update({
          where: { id: existingId },
          data: scalars,
        });
        paramId = existingId;
        await tx.labTestReferenceRange.updateMany({
          where: { paramId, tenantId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        await tx.labTestReferenceValue.updateMany({
          where: { paramId, tenantId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
      } else {
        const created = await tx.labTestResultParam.create({
          data: {
            ...scalars,
            tenantId,
            branchId,
            labTestId,
          } as Prisma.LabTestResultParamUncheckedCreateInput,
        });
        paramId = created.id;
      }

      const ranges = await tx.labTestReferenceRange.findMany({
        where: { paramId: param.id, tenantId: srcTenantId, deletedAt: null },
      });
      if (ranges.length) {
        await tx.labTestReferenceRange.createMany({
          data: ranges.map((r) => ({
            ...this.stripMeta(r),
            tenantId,
            branchId,
            labTestId,
            paramId,
          })),
        });
      }
      const values = await tx.labTestReferenceValue.findMany({
        where: { paramId: param.id, tenantId: srcTenantId, deletedAt: null },
      });
      if (values.length) {
        await tx.labTestReferenceValue.createMany({
          data: values.map((v) => ({
            ...this.stripMeta(v),
            tenantId,
            branchId,
            labTestId,
            paramId,
          })) as Prisma.LabTestReferenceValueCreateManyInput[],
        });
      }
    }

    const droppedIds = existingParams
      .map((p) => p.id)
      .filter((id) => !matchedIds.has(id));
    if (droppedIds.length) {
      const now = new Date();
      await tx.labTestResultParam.updateMany({
        where: { id: { in: droppedIds } },
        data: { deletedAt: now },
      });
      await tx.labTestReferenceRange.updateMany({
        where: { paramId: { in: droppedIds }, deletedAt: null },
        data: { deletedAt: now },
      });
      await tx.labTestReferenceValue.updateMany({
        where: { paramId: { in: droppedIds }, deletedAt: null },
        data: { deletedAt: now },
      });
    }
  }

  /**
   * Copy a test's sample rows onto another test. Inside one tenant the Sample Name / Type ids come along. From a SITE_ADMIN
   * template (no tenant, no ids) each value is matched to the tenant's lists, and one that is missing is added: it is a system
   * copy, not something a person typed. A copy INTO a template carries no ids.
   */
  private async copySamples(
    tx: Prisma.TransactionClient,
    srcTestId: string,
    srcTenantId: string | null,
    target: {
      tenantId: string | null;
      branchId: string | null;
      labTestId: string;
    },
  ): Promise<void> {
    const rows = await tx.labTestSample.findMany({
      where: { labTestId: srcTestId, tenantId: srcTenantId, deletedAt: null },
    });
    if (!rows.length) return;
    const { tenantId, branchId, labTestId } = target;
    const samples =
      tenantId === null
        ? rows.map((s) => ({ ...s, sampleNameId: null, sampleTypeId: null }))
        : srcTenantId === tenantId
          ? rows
          : await this.sampleMaster.resolveSamplesInTx(
              tx,
              tenantId,
              rows,
              'ADD_MISSING',
            );
    await tx.labTestSample.createMany({
      data: samples.map((s) => ({
        ...this.stripMeta(s),
        tenantId,
        branchId,
        labTestId,
      })),
    });
  }

  // ── Site Admin global templates ─────────────────────────────────────────────────

  /**
   * Create a SITE_ADMIN global template lab test (no tenant/branch/master data).
   * Reuses `CreateLabTestDto`. Its classification (`departmentId` / `categoryId` /
   * `subCategoryId`) may reference SITE_ADMIN department / category /
   * sub-category templates (validated here); the mandatory-test refs are forced
   * NULL and `isMandatoryTest` false (see `TEMPLATE_NULLED_MANDATORY_REFS`).
   * Children are created with NULL tenant/branch. There is no tenant GUC, so this
   * runs in a plain transaction (RLS lets a GUC-less SiteAdmin connection write
   * NULL-tenant rows). Seeds `versionHistory` v1.
   * @param actorId site-admin id recorded as `modifiedBy` on v1 (or null)
   * @param dto validated payload (mandatory-test refs ignored)
   * @throws ValidationException on a cross-field invariant violation, or a
   *   classification id that isn't a live SITE_ADMIN template
   * @throws LabTestNameConflictException / LabTestCodeConflictException / LabTestParamCodeConflictException
   */
  async createTemplate(
    actorId: string | null,
    dto: CreateLabTestDto,
  ): Promise<LabTestWithChildren> {
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? 0,
      priceMaximum: dto.priceMaximum ?? 0,
      priceMinimum: dto.priceMinimum ?? 0,
      isMandatoryTest: false,
      mandatoryDeptId: null,
      isRepeatIntervalRestriction: dto.isRepeatIntervalRestriction ?? false,
      repeatIntervalValue: dto.repeatIntervalValue ?? null,
      repeatIntervalUnit: dto.repeatIntervalUnit ?? null,
    });
    await this.assertCatalogueRefs(null, {
      departmentId: dto.departmentId,
      categoryId: dto.categoryId,
      subCategoryId: dto.subCategoryId,
    });
    (dto.resultParams ?? []).forEach((p) => this.assertParam(p));
    this.assertFormulaSet(dto.resultParams ?? []);
    const ageRestriction = resolveAgeRestriction(dto);

    const { samples, resultParams, ...scalars } = dto;
    let createdId: string;
    try {
      createdId = await this.prisma.$transaction(async (tx) => {
        const labTest = await tx.labTest.create({
          data: {
            ...scalars,
            ...ageRestriction,
            ...TEMPLATE_NULLED_MANDATORY_REFS,
            tenantId: null,
            branchId: null,
            masterDataId: null,
            source: DataSource.SITE_ADMIN,
            versionHistory: [
              this.seedVersion(actorId),
            ] as unknown as Prisma.InputJsonValue,
          },
        });
        await this.createSamples(tx, null, null, labTest.id, samples);
        await this.createParams(tx, null, null, labTest.id, resultParams);
        return labTest.id;
      });
    } catch (e) {
      this.rethrowConflict(e, dto.testName, dto.testCode);
      throw e;
    }
    return this.findTemplateById(createdId);
  }

  /**
   * List SITE_ADMIN template lab tests for the configurable listing screen.
   * Supports `search` (testName/testCode), `status` → `isActive`, and the same
   * `view` projection as the tenant `listForView` (defaults to DEFAULT). The view
   * projection runs with a NULL tenant — the denormalised department / category /
   * sub-category names resolve from the SITE_ADMIN catalogue templates (null when
   * unset); child-centric views (SAMPLE/RESULTS/REFERENCE_*) read the template's
   * NULL-tenant children.
   * Classification/`sampleType` filters don't apply to templates and are ignored.
   * @param query view + search + status + pagination
   */
  async findAllTemplates(
    query: BrowseLabTestTemplatesDto = {},
    tenantId?: string,
  ): Promise<PaginatedResult<ImportableTemplateRow>> {
    const view = query.view ?? LabTestListView.DEFAULT;
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.LabTestWhereInput = {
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
    if (query.status) {
      where.isActive = query.status === 'ACTIVE';
    }

    // Import annotation: which templates the tenant has already imported into the
    // target master data (tracked by `clonedFromId`). Requires both a tenant and
    // a `masterDataId`; validates ownership so a foreign id can't leak scope.
    let importedTemplateIds = new Set<string>();
    if (tenantId && query.masterDataId) {
      await this.masterDataService.findById(query.masterDataId, tenantId);
      const imported = await this.prisma.labTest.findMany({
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
      this.prisma.labTest.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
      }),
      this.prisma.labTest.count({ where }),
    ]);
    const rows = await this.projectListRows(view, null, tests);
    const data: ImportableTemplateRow[] = rows.map((row) => ({
      ...row,
      isImported: importedTemplateIds.has(row.id),
    }));
    return { data, total, page, limit };
  }

  /**
   * Fetch one SITE_ADMIN template lab test composed with its children.
   * @param labTestId template id
   * @throws LabTestNotFoundException if missing/soft-deleted/not a template
   */
  async findTemplateById(labTestId: string): Promise<LabTestWithChildren> {
    const labTest = await this.findCoreTemplateById(labTestId);
    return this.composeWithChildren(labTest);
  }

  /**
   * Update a SITE_ADMIN template lab test (same child-replacement semantics as
   * `update`). Classification refs follow the partial-update contract (omitted =
   * unchanged, `null` = cleared) and must reference live SITE_ADMIN catalogue
   * templates; the mandatory-test refs stay NULL. Runs in a plain transaction.
   * @param labTestId template id
   * @param dto partial update (mandatory-test refs ignored)
   * @throws LabTestNotFoundException / ValidationException / conflict exceptions
   */
  async updateTemplate(
    labTestId: string,
    dto: UpdateLabTestDto,
  ): Promise<LabTestWithChildren> {
    const existing = await this.findCoreTemplateById(labTestId);
    this.assertCoreInvariants({
      priceMsrp: dto.priceMsrp ?? existing.priceMsrp,
      priceMaximum: dto.priceMaximum ?? existing.priceMaximum,
      priceMinimum: dto.priceMinimum ?? existing.priceMinimum,
      isMandatoryTest: false,
      mandatoryDeptId: null,
      isRepeatIntervalRestriction:
        dto.isRepeatIntervalRestriction ?? existing.isRepeatIntervalRestriction,
      repeatIntervalValue:
        dto.repeatIntervalValue ?? existing.repeatIntervalValue ?? null,
      repeatIntervalUnit:
        dto.repeatIntervalUnit ?? existing.repeatIntervalUnit ?? null,
    });
    await this.assertCatalogueRefs(null, {
      departmentId: dto.departmentId,
      categoryId: dto.categoryId,
      subCategoryId: dto.subCategoryId,
    });
    (dto.resultParams ?? []).forEach((p) => this.assertParam(p));
    this.assertFormulaSet(dto.resultParams ?? []);
    const ageRestriction = resolveAgeRestriction(dto, existing);

    const { samples, resultParams, ...scalars } = dto;
    const now = new Date();
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.labTest.update({
          where: { id: labTestId },
          data: {
            ...scalars,
            ...ageRestriction,
            ...TEMPLATE_NULLED_MANDATORY_REFS,
          },
        });
        if (samples !== undefined) {
          await tx.labTestSample.updateMany({
            where: { labTestId, tenantId: null, deletedAt: null },
            data: { deletedAt: now },
          });
          await this.createSamples(tx, null, null, labTestId, samples);
        }
        if (resultParams !== undefined) {
          // A template's parameters are replaced wholesale (soft-deleted and created again), so a parameter that
          // arrives WITHOUT `abnormalFlagLogic` would silently lose its style. The contract is "omitted = unchanged,
          // null = clear" (as for a tenant test): carry the stored style over, matched by id, else by code, and
          // reduce a High/Low style to its basic style when the type is no longer Quantitative.
          const stored = await tx.labTestResultParam.findMany({
            where: { labTestId, tenantId: null, deletedAt: null },
            select: { id: true, parameterCode: true, abnormalFlagLogic: true },
          });
          const carried = resultParams.map((p) => {
            if (p.abnormalFlagLogic !== undefined) return p;
            const was =
              stored.find((x) => p.id !== undefined && x.id === p.id) ??
              stored.find((x) => x.parameterCode === p.parameterCode);
            if (!was) return p;
            return {
              ...p,
              abnormalFlagLogic: styleForResultType(
                was.abnormalFlagLogic,
                p.resultType,
              ),
            };
          });
          await tx.labTestReferenceRange.updateMany({
            where: { labTestId, tenantId: null, deletedAt: null },
            data: { deletedAt: now },
          });
          await tx.labTestReferenceValue.updateMany({
            where: { labTestId, tenantId: null, deletedAt: null },
            data: { deletedAt: now },
          });
          await tx.labTestResultParam.updateMany({
            where: { labTestId, tenantId: null, deletedAt: null },
            data: { deletedAt: now },
          });
          await this.createParams(tx, null, null, labTestId, carried);
        }
      });
    } catch (e) {
      this.rethrowConflict(e, dto.testName ?? '', dto.testCode ?? '');
      throw e;
    }
    return this.findTemplateById(labTestId);
  }

  /**
   * Soft-delete a SITE_ADMIN template lab test and cascade soft-delete its
   * children, in one transaction.
   * @param labTestId template id
   * @throws LabTestNotFoundException if missing/soft-deleted/not a template
   */
  async removeTemplate(labTestId: string): Promise<LabTest> {
    await this.findCoreTemplateById(labTestId);
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const where = { labTestId, tenantId: null, deletedAt: null };
      await tx.labTestReferenceRange.updateMany({
        where,
        data: { deletedAt: now },
      });
      await tx.labTestReferenceValue.updateMany({
        where,
        data: { deletedAt: now },
      });
      await tx.labTestResultParam.updateMany({
        where,
        data: { deletedAt: now },
      });
      await tx.labTestSample.updateMany({ where, data: { deletedAt: now } });
      return tx.labTest.update({
        where: { id: labTestId },
        data: { deletedAt: now },
      });
    });
  }

  /**
   * Clone a SITE_ADMIN template lab test into a tenant's catalogue (business-user
   * flow). `tenantId` comes from the caller's JWT; `branchId` from the target
   * master data; only `masterDataId` is client-supplied (validated to belong to
   * the tenant). The new test is `source = TENANT` with fresh ids and a fresh
   * `versionHistory` v1. Fully transactional.
   * @param templateId the SITE_ADMIN template to clone
   * @param tenantId caller's tenant
   * @param masterDataId target master data (validated against the tenant)
   * @returns the newly-created tenant lab test with children
   * @throws LabTestNotFoundException if `templateId` is not a live template
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws LabTestNameConflictException / LabTestCodeConflictException on a clash
   */
  async cloneToTenant(
    templateId: string,
    tenantId: string,
    masterDataId: string,
  ): Promise<LabTestWithChildren> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    const template = await this.findCoreTemplateById(templateId);
    let newId: string;
    try {
      newId = await this.prisma.withTenant(tenantId, async (tx) => {
        const created = await this.clonePersistTest(tx, template, {
          tenantId,
          branchId: masterData.branchId,
          masterDataId,
          source: DataSource.TENANT,
          actorId: null,
        });
        return created.id;
      });
    } catch (e) {
      this.rethrowConflict(e, template.testName, template.testCode);
      throw e;
    }
    return this.findById(masterDataId, newId, tenantId);
  }

  /**
   * Bulk-import SITE_ADMIN template lab tests into a tenant's master data. Each
   * template is imported in its own transaction so one failure never aborts the
   * batch: templates already imported into this master data (tracked by
   * `clonedFromId`) are skipped, missing/deleted templates and name/code
   * conflicts are reported as failures.
   * @param tenantId tenant scope (from the JWT)
   * @param actorId person recorded on the seed version (or null)
   * @param dto target master data + SITE_ADMIN template ids
   * @returns an `{ imported, skipped, failed }` summary
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async importTemplates(
    tenantId: string,
    actorId: string | null,
    dto: ImportLabTestTemplatesDto,
  ): Promise<LabTestImportResult> {
    const masterData = await this.masterDataService.findById(
      dto.masterDataId,
      tenantId,
    );
    const templates = await this.prisma.labTest.findMany({
      where: {
        id: { in: dto.templateIds },
        source: DataSource.SITE_ADMIN,
        deletedAt: null,
      },
    });
    const templateById = new Map(templates.map((t) => [t.id, t]));
    const already = await this.prisma.labTest.findMany({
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

    const result: LabTestImportResult = {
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
        const newId = await this.prisma.withTenant(tenantId, async (tx) => {
          const created = await this.clonePersistTest(tx, template, {
            tenantId,
            branchId: masterData.branchId,
            masterDataId: dto.masterDataId,
            source: DataSource.TENANT,
            actorId,
          });
          return created.id;
        });
        result.imported.push({
          templateId,
          labTestId: newId,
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
   * Re-pull previously-imported lab tests from their SITE_ADMIN templates. The
   * tenant copy's scalars are replaced from the template (version bumped);
   * its samples are rebuilt (full-replace) but its result params are
   * matched-and-patched by `parameterCode` via `upsertTestChildren`,
   * preserving each matched param's id (and thus any `LabReportResultValue`
   * already saved against it) — see that method's doc. Identity
   * (`id`/`tenantId`/`branchId`/`masterDataId`/`source`/`clonedFromId`) is
   * preserved, `versionHistory` is bumped, and `templateSyncedAt` is stamped.
   * The template's department / category / sub-category are re-pointed at the
   * tenant's own rows (`adoptTemplateClassification`).
   * Hand-created tests (`clonedFromId = null`) are never touched. Each test is
   * synced in its own transaction so one failure never aborts the batch.
   * @param tenantId tenant scope (from the JWT)
   * @param actorId person recorded on the bumped version (or null)
   * @param dto master data + optional subset of tenant lab-test ids
   * @returns a `{ synced, skipped, failed }` summary
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  async syncTemplates(
    tenantId: string,
    actorId: string | null,
    dto: SyncLabTestTemplatesDto,
  ): Promise<LabTestSyncResult> {
    await this.masterDataService.findById(dto.masterDataId, tenantId);
    const where: Prisma.LabTestWhereInput = {
      tenantId,
      masterDataId: dto.masterDataId,
      clonedFromId: { not: null },
      deletedAt: null,
    };
    if (dto.labTestIds?.length) {
      where.id = { in: dto.labTestIds };
    }
    const tests = await this.prisma.labTest.findMany({ where });

    const result: LabTestSyncResult = { synced: [], skipped: [], failed: [] };
    for (const test of tests) {
      const templateId = test.clonedFromId;
      if (!templateId) {
        continue;
      }
      const template = await this.prisma.labTest.findFirst({
        where: {
          id: templateId,
          source: DataSource.SITE_ADMIN,
          deletedAt: null,
        },
      });
      if (!template) {
        result.skipped.push({
          labTestId: test.id,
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
          // Full overwrite of scalars from the template; identity + provenance
          // are preserved via `stripMeta` (it drops id/tenant/branch/masterData/
          // source/clonedFromId/templateSyncedAt/versionHistory). The template's
          // SITE_ADMIN classification is re-pointed at the tenant's own rows.
          const templateScalars = this.stripMeta(template);
          for (const key of TEMPLATE_SYNC_PRESERVED_KEYS) {
            delete templateScalars[key];
          }
          await tx.labTest.update({
            where: { id: test.id },
            data: {
              ...templateScalars,
              ...(await this.adoptTemplateClassification(
                tx,
                template,
                tenantId,
              )),
              templateSyncedAt: new Date(),
              versionHistory: history as unknown as Prisma.InputJsonValue,
            },
          });
          // Rebuild samples (no natural key, full-replace); match-and-patch
          // params by `parameterCode` instead of hard-deleting them, so an
          // existing `LabReportResultValue.resultParamId` isn't orphaned (see
          // `upsertTestChildren` doc).
          await tx.labTestSample.deleteMany({
            where: { labTestId: test.id, tenantId },
          });
          await this.upsertTestChildren(tx, template.id, template.tenantId, {
            tenantId,
            branchId: test.branchId,
            labTestId: test.id,
          });
        });
        result.synced.push({
          labTestId: test.id,
          testName: template.testName,
          templateId,
        });
      } catch (e) {
        result.failed.push({
          labTestId: test.id,
          testName: test.testName,
          templateId,
          reason: this.conflictReason(e, template.testName, template.testCode),
        });
      }
    }
    return result;
  }

  /**
   * Clone a SITE_ADMIN template lab test into a tenant within an EXISTING
   * transaction — used by `LabPanelService` when adopting a template panel, so
   * the panel and its cloned tests share one all-or-nothing transaction. Returns
   * the new TENANT test row.
   * @param tx the caller's transaction client (already in `withTenant`)
   * @param templateId the SITE_ADMIN template test to clone
   * @param target tenant/branch/master data for the new test
   * @throws LabTestNotFoundException if `templateId` is not a live template
   */
  async cloneTemplateTestWithinTx(
    tx: Prisma.TransactionClient,
    templateId: string,
    target: { tenantId: string; branchId: string | null; masterDataId: string },
  ): Promise<LabTest> {
    const template = await tx.labTest.findFirst({
      where: { id: templateId, source: DataSource.SITE_ADMIN, deletedAt: null },
    });
    if (!template) {
      throw new LabTestNotFoundException(templateId);
    }
    return this.clonePersistTest(tx, template, {
      tenantId: target.tenantId,
      branchId: target.branchId,
      masterDataId: target.masterDataId,
      source: DataSource.TENANT,
      actorId: null,
    });
  }

  /**
   * Fetch one active SITE_ADMIN template lab test (core row only).
   * @throws LabTestNotFoundException if missing/soft-deleted/not a template
   */
  private async findCoreTemplateById(labTestId: string): Promise<LabTest> {
    const labTest = await this.prisma.labTest.findFirst({
      where: { id: labTestId, source: DataSource.SITE_ADMIN, deletedAt: null },
    });
    if (!labTest) {
      throw new LabTestNotFoundException(labTestId);
    }
    return labTest;
  }

  /**
   * Bulk-edit lab tests: apply each item's scalar changes to its own `labTestId`
   * (all scoped to the caller's tenant + the path's master data). All-or-nothing —
   * every item is validated up front (against the test's existing values) and the
   * updates run in one transaction, so if any item is invalid or its `labTestId`
   * can't be resolved nothing changes. Children and `testName`/`testCode` are not
   * bulk-editable. For a Branch Master Data, each test's resulting TAT is
   * propagated to its Lab Test List copies in the same transaction (see
   * `propagateTatToBranchLabTestCopies`).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param dto the array of per-test edits
   * @returns the number of lab tests updated
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws ValidationException on duplicate ids, an empty item, or a broken invariant
   * @throws LabTestNotFoundException if a `labTestId` doesn't resolve to an active test
   */
  async bulkEdit(
    masterDataId: string,
    tenantId: string,
    dto: BulkEditLabTestsDto,
  ): Promise<BulkEditResult> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );
    const isBranchMasterData = masterData.branchId !== null;

    const items = dto.data;
    const ids = items.map((i) => i.labTestId);
    if (new Set(ids).size !== ids.length) {
      throw new ValidationException('Duplicate labTestId in payload');
    }

    const edits = items.map((item) => {
      const { labTestId, ...changes } = item;
      const data = this.pickDefined(changes);
      if (Object.keys(data).length === 0) {
        throw new ValidationException(
          `No changes provided for lab test ${labTestId}`,
        );
      }
      return { labTestId, changes, data };
    });

    const tests = await this.prisma.labTest.findMany({
      where: { id: { in: ids }, masterDataId, tenantId, deletedAt: null },
    });
    const testById = new Map(tests.map((t) => [t.id, t]));
    const missing = ids.find((id) => !testById.has(id));
    if (missing) {
      throw new LabTestNotFoundException(missing);
    }

    for (const { labTestId, changes } of edits) {
      const test = testById.get(labTestId)!;
      // Branch Admin may deactivate but never reactivate a test (spec §3).
      if (isBranchMasterData && changes.isActive === true && !test.isActive) {
        throw new BranchTestReactivationForbiddenException(labTestId);
      }
      this.assertCoreInvariants({
        priceMsrp: changes.priceMsrp ?? test.priceMsrp,
        priceMaximum: changes.priceMaximum ?? test.priceMaximum,
        priceMinimum: changes.priceMinimum ?? test.priceMinimum,
        isMandatoryTest: changes.isMandatoryTest ?? test.isMandatoryTest,
        mandatoryDeptId:
          changes.mandatoryDeptId ?? test.mandatoryDeptId ?? null,
        isRepeatIntervalRestriction:
          changes.isRepeatIntervalRestriction ??
          test.isRepeatIntervalRestriction,
        repeatIntervalValue:
          changes.repeatIntervalValue ?? test.repeatIntervalValue ?? null,
        repeatIntervalUnit:
          changes.repeatIntervalUnit ?? test.repeatIntervalUnit ?? null,
      });
      await this.assertCatalogueRefs(tenantId, {
        departmentId: changes.departmentId,
        categoryId: changes.categoryId,
        subCategoryId: changes.subCategoryId,
        mandatoryDeptId: changes.mandatoryDeptId,
        mandatoryCatId: changes.mandatoryCatId,
        mandatorySubcatId: changes.mandatorySubcatId,
      });
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      for (const { labTestId, data } of edits) {
        await tx.labTest.update({ where: { id: labTestId }, data });
      }
      // All tests share the path's master data, so one branch scope (if any).
      const branchId = tests[0]?.branchId;
      if (branchId) {
        await this.propagateTatToBranchLabTestCopies(
          tx,
          tenantId,
          branchId,
          edits.map(({ labTestId, changes }) => {
            const prev = pickTat(testById.get(labTestId)!);
            return {
              branchTestId: labTestId,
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
   * Bulk-import lab tests (create-only) from the frontend's parsed Excel rows.
   * Every row is validated first — structural (class-validator), cross-field
   * (price/mandatory/repeat invariants), and duplicate `testName`/`testCode`
   * (against the batch itself and against existing active tests in the master
   * data). If ANY row fails, nothing is saved and a single
   * `LabTestImportValidationException` carries the row-numbered messages. On
   * success every row is created in one transaction (seeded `versionHistory` v1).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param actorId person id recorded as `modifiedBy` on each seeded v1
   * @param dto the rows to import
   * @returns the number of lab tests created
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws LabTestImportValidationException if any row fails validation
   */
  async importAll(
    masterDataId: string,
    tenantId: string,
    actorId: string,
    dto: ImportLabTestsDto,
  ): Promise<ImportResult> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );

    // Errors keyed by row label so messages stay ordered and de-duplicated.
    const errors: { row: number; message: string }[] = [];
    const rows: { row: number; dto: ImportLabTestRowDto }[] = [];

    for (let i = 0; i < dto.rows.length; i++) {
      const raw = dto.rows[i];
      const row = plainToInstance(ImportLabTestRowDto, raw);
      const label = row.rowNumber ?? i + 1;

      const failures = await validate(row, {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
      if (failures.length) {
        for (const f of failures) {
          for (const msg of Object.values(f.constraints ?? {})) {
            errors.push({ row: label, message: msg });
          }
        }
        continue; // skip semantic checks for a structurally invalid row
      }

      try {
        this.assertCoreInvariants({
          priceMsrp: row.priceMsrp ?? 0,
          priceMaximum: row.priceMaximum ?? 0,
          priceMinimum: row.priceMinimum ?? 0,
          isMandatoryTest: row.isMandatoryTest ?? false,
          mandatoryDeptId: row.mandatoryDeptId ?? null,
          isRepeatIntervalRestriction: row.isRepeatIntervalRestriction ?? false,
          repeatIntervalValue: row.repeatIntervalValue ?? null,
          repeatIntervalUnit: row.repeatIntervalUnit ?? null,
        });
        await this.assertCatalogueRefs(tenantId, {
          departmentId: row.departmentId,
          categoryId: row.categoryId,
          subCategoryId: row.subCategoryId,
          mandatoryDeptId: row.mandatoryDeptId,
          mandatoryCatId: row.mandatoryCatId,
          mandatorySubcatId: row.mandatorySubcatId,
        });
      } catch (e) {
        if (e instanceof ValidationException) {
          errors.push({ row: label, message: e.message });
          continue;
        }
        throw e;
      }
      rows.push({ row: label, dto: row });
    }

    // Duplicate detection (within the batch + against existing active tests).
    this.collectDuplicateErrors(
      rows,
      await this.existingKeys(masterDataId, tenantId, rows),
      errors,
    );

    if (errors.length) {
      const messages = errors
        .sort((a, b) => a.row - b.row)
        .map((e) => `Row ${e.row}: ${e.message}`);
      throw new LabTestImportValidationException(messages);
    }

    await this.prisma.withTenant(tenantId, (tx) =>
      tx.labTest.createMany({
        data: rows.map(({ dto: r }) => {
          const scalars = { ...r };
          delete scalars.rowNumber; // not a column; only used for error labels
          return {
            ...scalars,
            tenantId,
            branchId: masterData.branchId,
            masterDataId,
            versionHistory: [
              this.seedVersion(actorId),
            ] as unknown as Prisma.InputJsonValue,
          };
        }),
      }),
    );
    return { created: rows.length };
  }

  /**
   * Full, unpaginated snapshot of every active lab test in a master data plus
   * all of its children (samples, result parameters, reference ranges/values),
   * for the "Export" Excel workbook. Classification names are resolved so the
   * exported sheet is human-editable (round-tripped back to ids on import).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   */
  /**
   * Full unpaginated snapshot of a master data's active lab tests, fully
   * composed with their samples and result parameters (each carrying nested
   * reference ranges/values), for the frontend to build the single flat
   * "Lab Tests" export sheet (see `labTestExcel.ts`'s row-expansion
   * algorithm). Classification ids are resolved to display names; no
   * per-grid-tab "views" projection any more — this new format is one sheet,
   * not twelve.
   */
  async exportAll(
    masterDataId: string,
    tenantId: string,
  ): Promise<LabTestExportPayload> {
    await this.masterDataService.findById(masterDataId, tenantId);
    const tests = await this.prisma.labTest.findMany({
      where: { masterDataId, tenantId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
    });
    const ids = tests.map((t) => t.id);

    const [deptNames, catNames, subcatNames] = await Promise.all([
      this.resolveNames('department', tenantId, [
        ...tests.map((t) => t.departmentId),
        ...tests.map((t) => t.mandatoryDeptId),
      ]),
      this.resolveNames('category', tenantId, [
        ...tests.map((t) => t.categoryId),
        ...tests.map((t) => t.mandatoryCatId),
      ]),
      this.resolveNames('subCategory', tenantId, [
        ...tests.map((t) => t.subCategoryId),
        ...tests.map((t) => t.mandatorySubcatId),
      ]),
    ]);

    const [samplesByTest, paramsByTest, rangesByTest, valuesByTest] =
      await Promise.all([
        this.fetchSamples(tenantId, ids),
        this.fetchParams(tenantId, ids),
        this.fetchRanges(tenantId, ids),
        this.fetchValues(tenantId, ids),
      ]);

    const personIds = new Set<string>();
    for (const t of tests) {
      for (const v of this.readVersionHistory(t.versionHistory)) {
        if (v.modifiedBy) personIds.add(v.modifiedBy);
        if (v.approvedBy) personIds.add(v.approvedBy);
      }
    }
    const personNames = await this.personNamesById([...personIds]);

    const exportTests: LabTestExportTest[] = tests.map((t) => {
      const params = paramsByTest.get(t.id) ?? [];
      return {
        ...t,
        versionHistory: this.readVersionHistory(t.versionHistory).map((v) => ({
          ...v,
          modifiedBy: v.modifiedBy
            ? (personNames.get(v.modifiedBy) ?? v.modifiedBy)
            : null,
          approvedBy: v.approvedBy
            ? (personNames.get(v.approvedBy) ?? v.approvedBy)
            : null,
        })),
        departmentName: this.nameOf(deptNames, t.departmentId),
        mandatoryDeptName: this.nameOf(deptNames, t.mandatoryDeptId),
        mandatoryCatName: this.nameOf(catNames, t.mandatoryCatId),
        mandatorySubcatName: this.nameOf(subcatNames, t.mandatorySubcatId),
        categoryName: this.nameOf(catNames, t.categoryId),
        subCategoryName: this.nameOf(subcatNames, t.subCategoryId),
        samples: samplesByTest.get(t.id) ?? [],
        resultParams: params.map((p) => {
          const { reflexTests, ...scalars } = p;
          const refs = (reflexTests ?? []) as unknown as ReflexTestRef[];
          return {
            ...scalars,
            reflexTestNames: refs.map((r) => r.name).join('; '),
            referenceRanges: (rangesByTest.get(t.id) ?? []).filter(
              (r) => r.paramId === p.id,
            ),
            referenceValues: (valuesByTest.get(t.id) ?? []).filter(
              (v) => v.paramId === p.id,
            ),
          };
        }),
      };
    });

    return { tests: exportTests };
  }

  /**
   * Import (upsert) lab tests from an uploaded `.xlsx` workbook: ONE flat
   * worksheet named `Lab Tests` (`XLSX_SHEET_NAME`), 123 columns (117 match
   * the reference file exactly plus 6 added — see `ImportXlsxTestRowDto`'s
   * doc comment; `XLSX_COLUMNS`, positional order — several header labels
   * repeat, e.g. "Parameter Name"/"Method"/"GENDER" each appear in the
   * Result Parameter block AND the Reference Range block AND the Reference
   * Value block, so columns are read by POSITION, not by unique header
   * text). A test spans one or more physical rows — Test-level scalar
   * columns are populated only on the test's FIRST row (a row with a blank
   * `Test Name` continues the nearest test above it, per the row-span
   * grouping below); Samples align positionally within the row-span
   * (`buildSamplesForSpan`); Result Parameters and their nested Reference
   * Ranges/Values form contiguous blocks (`buildParamsForSpan`).
   *
   * PARTIAL IMPORT: every assembled test is validated independently. A test
   * with an error is skipped (not saved) and reported in the returned
   * `skipped` array with every reason for that specific test — but every
   * OTHER valid test in the same file is still created/updated in one
   * transaction. This is deliberately NOT all-or-nothing: a large edited
   * sheet where only one test has a typo should not block updating the
   * rest. The one exception is a FILE-level structural failure (unreadable
   * file, missing sheet, missing a required column, no data rows at all) —
   * those have no single test to blame and still reject the whole upload,
   * since there's no per-row context to partially trust.
   *
   * A test matches an existing active test by `testCode` (case-insensitive)
   * — no match creates a new test. Whether matched or newly created, EVERY
   * written test's samples are fully replaced (delete-and-recreate); each
   * Result Parameter matches an existing one by `parameterCode` to preserve
   * its id (see `upsertParamsByCode`), and its Reference Ranges/Values are
   * fully replaced. Version Control columns are exported for round-trip
   * fidelity but IGNORED on import (version history is an audit trail
   * managed elsewhere, never bulk-edited via Excel). For a Branch Master Data,
   * a matched test's resulting TAT is propagated to its Lab Test List copies
   * (see `propagateTatToBranchLabTestCopies`).
   * @param masterDataId parent master data id
   * @param tenantId tenant scope
   * @param actorId person id recorded as `modifiedBy` on newly-created tests
   * @param buffer the uploaded `.xlsx` file bytes
   * @returns `{ created, updated, skipped }` — `skipped` is empty on a fully clean import
   * @throws MasterDataNotFoundException if the master data is missing/other tenant
   * @throws LabTestImportValidationException only for a file-level structural failure
   */
  async importXlsx(
    masterDataId: string,
    tenantId: string,
    actorId: string,
    buffer: Buffer,
  ): Promise<ImportXlsxResult> {
    const masterData = await this.masterDataService.findById(
      masterDataId,
      tenantId,
    );

    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
    } catch {
      throw new LabTestImportValidationException([
        'The uploaded file could not be read — make sure it is a valid .xlsx workbook',
      ]);
    }

    const sheet = workbook.getWorksheet(XLSX_SHEET_NAME);
    if (!sheet) {
      throw new LabTestImportValidationException([
        `Missing sheet: ${XLSX_SHEET_NAME}`,
      ]);
    }

    const errors: string[] = [];
    // Structured, per-test skip reasons — {rowLabel, column?, message} — used
    // to build the final `skipped` result directly, without re-parsing the
    // flat `errors` strings above. `column` is the exact Excel column label
    // (from `FIELD_TO_COLUMN_LABEL`) when the error is attributable to one
    // column; omitted for cross-field/structural errors (e.g. "at least one
    // sample is required") that don't name a single column.
    const skipDetails: {
      rowLabel: string;
      column?: string;
      message: string;
    }[] = [];

    // ── 1. Locate the header row. The reference file's row 1 is entirely
    //        blank and row 2 carries the headers — so the header row is
    //        found by CONTENT (the first row containing "Test Name"), not
    //        assumed to be row 1. Resolve each of the 117 canonical columns
    //        (`XLSX_COLUMNS`, positional) to a worksheet column NUMBER on
    //        that row. Several header labels repeat (e.g. "Parameter Name"
    //        appears at canonical positions 68/84/98 — Result Parameter /
    //        Reference Range / Reference Value blocks); the Nth occurrence
    //        of a label in `XLSX_COLUMNS` is matched to the Nth occurrence
    //        of that same label in the worksheet's header row, so a
    //        straight header-text→column Map (which can only hold one
    //        column per text) is NOT used here. ──────────────────────────
    const maxScanRow = Math.min(sheet.lastRow?.number ?? 1, 10);
    let headerRowNum = -1;
    for (let r = 1; r <= maxScanRow; r++) {
      const row = sheet.getRow(r);
      let found = false;
      row.eachCell((cell) => {
        if (this.cellToString(cell.value).trim() === 'Test Name') found = true;
      });
      if (found) {
        headerRowNum = r;
        break;
      }
    }
    if (headerRowNum === -1) {
      throw new LabTestImportValidationException([
        `Could not find the header row (looking for a "Test Name" column in the first ${maxScanRow} rows)`,
      ]);
    }
    const headerRow = sheet.getRow(headerRowNum);
    const worksheetColsByLabel = new Map<string, number[]>();
    headerRow.eachCell((cell, colNumber) => {
      const text = this.cellToString(cell.value).trim();
      if (!text) return;
      const arr = worksheetColsByLabel.get(text);
      if (arr) arr.push(colNumber);
      else worksheetColsByLabel.set(text, [colNumber]);
    });
    const occurrenceIndex = new Map<string, number>();
    const colForCanonicalIndex: (number | undefined)[] = XLSX_COLUMNS.map(
      (label) => {
        const seen = occurrenceIndex.get(label) ?? 0;
        occurrenceIndex.set(label, seen + 1);
        return worksheetColsByLabel.get(label)?.[seen];
      },
    );
    const missingColumns = XLSX_COLUMNS.filter(
      (label, i) =>
        colForCanonicalIndex[i] === undefined &&
        !OPTIONAL_XLSX_COLUMNS.includes(label),
    );
    if (missingColumns.length) {
      throw new LabTestImportValidationException(
        [...new Set(missingColumns)].map((c) => `Missing column: ${c}`),
      );
    }

    const COL = this.buildColumnIndex();
    const ignoredColumnNotices = this.oldAbnormalFlagColumnNotices(
      headerRow,
      colForCanonicalIndex[XLSX_COLUMNS.indexOf('abnormal flag logic')],
    );

    // ── 2. Extract every data row into a plain `string[]` positioned by
    //        CANONICAL column index (0-based, matching `XLSX_COLUMNS`). The
    //        exported file vertically merges a test's scalar columns
    //        (including Test Name) across its whole row-span, and a Result
    //        Parameter's own columns (including its Parameter Name) across
    //        just its own range/value sub-block, for readability (see
    //        `labTestExcel.ts`). ExcelJS's `getCell()` returns the SAME text
    //        for every cell in a merged range, so a continuation row's Test
    //        Name / Parameter Name would otherwise read as non-blank too —
    //        blank them back out here (BEFORE anything downstream reads
    //        `v[COL.testName]`/`v[COL.paramName]`) so a merge-continuation
    //        row is indistinguishable from a genuinely blank one, exactly
    //        matching what an unmerged file would produce. ─────────────────
    type RawRow = { rowNum: number; v: string[] };
    const rawRows: RawRow[] = [];
    const lastRow = sheet.lastRow?.number ?? headerRowNum;
    const mergeSensitiveCanonicalCols = [COL.testName, COL.paramName];
    for (let rowNum = headerRowNum + 1; rowNum <= lastRow; rowNum++) {
      const row = sheet.getRow(rowNum);
      if (row.cellCount === 0) continue;
      const v = colForCanonicalIndex.map((col) =>
        col ? this.cellToString(row.getCell(col).value) : '',
      );
      for (const canonicalIdx of mergeSensitiveCanonicalCols) {
        const col = colForCanonicalIndex[canonicalIdx];
        const cell = col ? row.getCell(col) : undefined;
        // `Cell.master.row` is mistyped as `string` in @types/exceljs (it's
        // actually a `number` at runtime, verified directly) — cast to compare.
        const isMergeContinuation = Boolean(
          cell?.isMerged && (cell.master.row as unknown as number) !== rowNum,
        );
        if (isMergeContinuation) v[canonicalIdx] = '';
      }
      if (v.every((x) => x === '')) continue;
      rawRows.push({ rowNum, v });
    }

    if (!rawRows.length) {
      throw new LabTestImportValidationException([
        'The uploaded file has no data rows',
      ]);
    }

    // Per-test error tracking for PARTIAL import: every error message is
    // pushed as `${rowLabel}: ...` (rowLabel uniquely identifies one test's
    // row-span within this file — no two spans can share a range), so
    // grouping the flat `errors` list by that prefix tells us exactly which
    // tests to exclude from the write step while keeping every other valid
    // test. A structural failure (unreadable file, missing sheet/columns,
    // no data rows — all thrown directly, above) has no single test to
    // blame and still aborts the whole import; only per-test errors from
    // here on are skip-only. Declared here (before span-grouping) rather
    // than later so step 3's own checks can use it too.
    const rowLabelsWithErrors = new Set<string>();
    const recordError = (
      rowLabel: string,
      message: string,
      column?: string,
    ): void => {
      errors.push(`${rowLabel}: ${message}`);
      skipDetails.push({ rowLabel, column, message });
      rowLabelsWithErrors.add(rowLabel);
    };

    // ── 3. Group rows into per-test row-spans: a row with a non-blank
    //        "Test Name" starts a new test; every row until (not including)
    //        the next non-blank "Test Name" belongs to that same test. ──────
    type TestSpan = { rows: RawRow[]; rowLabel: string };
    const spans: TestSpan[] = [];
    for (const raw of rawRows) {
      const testName = raw.v[COL.testName];
      if (testName !== '' || spans.length === 0) {
        spans.push({ rows: [raw], rowLabel: `Row ${raw.rowNum}` });
      } else {
        // `spans.length > 0` here, so this is always the just-pushed span.
        const span = spans[spans.length - 1]!;
        span.rows.push(raw);
        const first = span.rows[0]!.rowNum;
        const last = raw.rowNum;
        span.rowLabel =
          first === last ? `Row ${first}` : `Rows ${first}-${last}`;
      }
    }
    for (const span of spans) {
      // Every span is constructed with at least one row (see the push above).
      if (span.rows[0]!.v[COL.testName] === '') {
        recordError(
          span.rowLabel,
          "Test Name is required on a test's first row",
          'Test Name',
        );
        continue;
      }
      // A continuation row (blank Test Name, so it silently joins the
      // PREVIOUS test's span per the contiguous-block rule above) whose own
      // Test Code is non-blank AND differs from the span's own first-row
      // Test Code is the exact signature of a user forgetting to fill Test
      // Name on what was meant to be a NEW test's row — without this check
      // that row's sample/parameter data gets silently fused into the wrong
      // test with no warning at all (confirmed via live testing 2026-09-06).
      // Reject the whole span rather than guess which test the stray data
      // actually belonged to.
      const ownTestCode = span.rows[0]!.v[COL.testCode] ?? '';
      for (const row of span.rows.slice(1)) {
        const rowCode = row.v[COL.testCode] ?? '';
        if (
          rowCode !== '' &&
          rowCode.toLowerCase() !== ownTestCode.toLowerCase()
        ) {
          recordError(
            span.rowLabel,
            `Row ${row.rowNum}'s Test Code '${rowCode}' does not match this test's own Test Code '${ownTestCode}' — Test Name may be missing on what was meant to be a new test's row`,
            'Test Name',
          );
          break;
        }
      }
    }

    // ── 4. Assemble each span into one `ImportXlsxTestRowDto`. ─────────────
    const assembled: { dto: ImportXlsxTestRowDto; span: TestSpan }[] = [];
    // Sample Names saved under the list's own spelling, per test row-span (reported to the user).
    const sampleNameNotesBySpan = new Map<string, SampleNameNote[]>();
    // The tenant's Sample Names / Types (Accession Settings). A value that is not on them, or is disabled, skips its test.
    const sampleIndex = await this.sampleMaster.loadIndex(tenantId);
    for (const span of spans) {
      const firstRow = span.rows[0]!;
      if (firstRow.v[COL.testName] === '') continue; // already reported
      const dto = this.buildTestScalarsDto(firstRow, span.rowLabel);
      const sampleNameNotes: SampleNameNote[] = [];
      dto.samples = this.buildSamplesForSpan(
        span.rows,
        COL,
        sampleIndex,
        sampleNameNotes,
        (message, column) => recordError(span.rowLabel, message, column),
      );
      sampleNameNotesBySpan.set(span.rowLabel, sampleNameNotes);
      dto.resultParams = this.buildParamsForSpan(
        span.rows,
        COL,
        errors,
        skipDetails,
      );
      assembled.push({ dto, span });
    }

    // ── 5. Resolve Department/Category/Sub Category/Mandatory-for-*
    //        name → id lookups. Each Mandatory-for-* field reuses the same
    //        lookup table as its non-mandatory counterpart. ────────────────
    const deptNameToId = await this.namesToIds('department', tenantId, [
      ...assembled.map((a) => a.dto.departmentId),
      ...assembled.map((a) => a.dto.mandatoryDeptId),
    ]);
    const catNameToId = await this.namesToIds('category', tenantId, [
      ...assembled.map((a) => a.dto.categoryId),
      ...assembled.map((a) => a.dto.mandatoryCatId),
    ]);
    const subcatNameToId = await this.namesToIds('subCategory', tenantId, [
      ...assembled.map((a) => a.dto.subCategoryId),
      ...assembled.map((a) => a.dto.mandatorySubcatId),
    ]);

    // ── 5a. Upfront, file-wide summary of every distinct classification name
    //        that doesn't resolve — reported once per (column, name) pair, so
    //        the user learns about every missing Department/Category/
    //        Sub-Category in one pass instead of discovering them one at a
    //        time across repeated upload attempts. This does not change which
    //        tests get skipped (step 5's per-row resolution below is still
    //        the authority for that) — it's purely an additional, earlier
    //        summary surfaced to the caller. ────────────────────────────────
    const unresolvedClassifications = this.collectUnresolvedClassifications([
      {
        column: 'Department',
        raw: assembled.map((a) => a.dto.departmentId),
        nameToId: deptNameToId,
      },
      {
        column: 'Mandatory for  Department',
        raw: assembled.map((a) => a.dto.mandatoryDeptId),
        nameToId: deptNameToId,
      },
      {
        column: 'Category',
        raw: assembled.map((a) => a.dto.categoryId),
        nameToId: catNameToId,
      },
      {
        column: 'Mandatory for Category',
        raw: assembled.map((a) => a.dto.mandatoryCatId),
        nameToId: catNameToId,
      },
      {
        column: 'Sub Category',
        raw: assembled.map((a) => a.dto.subCategoryId),
        nameToId: subcatNameToId,
      },
      {
        column: 'Mandatory for Sub-Category',
        raw: assembled.map((a) => a.dto.mandatorySubcatId),
        nameToId: subcatNameToId,
      },
    ]);
    for (const { dto, span } of assembled) {
      const nameErrors: { column: string; message: string }[] = [];
      dto.departmentId = this.resolveOptionalNameField(
        dto.departmentId,
        'Department',
        deptNameToId,
        span.rowLabel,
        nameErrors,
      );
      dto.mandatoryDeptId = this.resolveOptionalNameField(
        dto.mandatoryDeptId,
        'Mandatory for  Department',
        deptNameToId,
        span.rowLabel,
        nameErrors,
      );
      dto.mandatoryCatId = this.resolveOptionalNameField(
        dto.mandatoryCatId,
        'Mandatory for Category',
        catNameToId,
        span.rowLabel,
        nameErrors,
      );
      dto.mandatorySubcatId = this.resolveOptionalNameField(
        dto.mandatorySubcatId,
        'Mandatory for Sub-Category',
        subcatNameToId,
        span.rowLabel,
        nameErrors,
      );
      dto.categoryId = this.resolveOptionalNameField(
        dto.categoryId,
        'Category',
        catNameToId,
        span.rowLabel,
        nameErrors,
      );
      dto.subCategoryId = this.resolveOptionalNameField(
        dto.subCategoryId,
        'Subcategory',
        subcatNameToId,
        span.rowLabel,
        nameErrors,
      );
      for (const { column, message } of nameErrors) {
        recordError(span.rowLabel, message, column);
      }
    }

    // ── 6. class-validator + cross-field invariants, per assembled test
    //        (skipping any span step 5 already failed — its resolved ids
    //        are unreliable, so validating it further would just pile on
    //        confusing secondary errors for a test we're excluding anyway). ─
    const validTests: {
      dto: ImportXlsxTestRowDto;
      matchedId: string | null;
    }[] = [];
    for (const { dto: raw, span } of assembled) {
      if (rowLabelsWithErrors.has(span.rowLabel)) continue;
      const instance = plainToInstance(ImportXlsxTestRowDto, raw);
      const failures = await validate(instance, {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
      if (failures.length) {
        for (const f of failures) {
          for (const {
            rowLabel,
            column,
            message,
          } of this.flattenValidationMessages(f, span.rowLabel)) {
            recordError(rowLabel, message, column);
          }
        }
        continue;
      }
      try {
        this.assertCoreInvariants({
          priceMsrp: instance.priceMsrp ?? 0,
          priceMaximum: instance.priceMaximum ?? 0,
          priceMinimum: instance.priceMinimum ?? 0,
          isMandatoryTest: instance.isMandatoryTest ?? false,
          mandatoryDeptId: instance.mandatoryDeptId ?? null,
          isRepeatIntervalRestriction:
            instance.isRepeatIntervalRestriction ?? false,
          repeatIntervalValue: instance.repeatIntervalValue ?? null,
          repeatIntervalUnit: instance.repeatIntervalUnit ?? null,
        });
        await this.assertCatalogueRefs(tenantId, {
          departmentId: instance.departmentId,
          categoryId: instance.categoryId,
          subCategoryId: instance.subCategoryId,
          mandatoryDeptId: instance.mandatoryDeptId,
          mandatoryCatId: instance.mandatoryCatId,
          mandatorySubcatId: instance.mandatorySubcatId,
        });
        this.assertImportSamples(instance.samples);
        // Check EVERY parameter and report each problem (named by parameter), so the user can fix
        // them all in one pass instead of finding the next one after each re-upload.
        const paramProblems: string[] = [];
        for (const p of instance.resultParams ?? []) {
          try {
            this.assertImportParam(p);
          } catch (e) {
            if (!(e instanceof ValidationException)) throw e;
            paramProblems.push(this.validationMessage(e));
          }
        }
        if (paramProblems.length) {
          for (const message of paramProblems) {
            recordError(span.rowLabel, message);
          }
          continue;
        }
      } catch (e) {
        if (e instanceof ValidationException) {
          recordError(span.rowLabel, this.validationMessage(e));
          continue;
        }
        throw e;
      }

      // A lab test must carry at least one sample (drives OrderSample
      // generation). An update-match row also wipes+recreates its samples
      // below, so an empty one would clear them — reject it here.
      if (!instance.samples?.length) {
        recordError(span.rowLabel, 'A lab test must have at least one sample');
        continue;
      }

      let matchedId: string | null = null;
      const byCode = await this.prisma.labTest.findFirst({
        where: {
          masterDataId,
          tenantId,
          deletedAt: null,
          testCode: { equals: instance.testCode, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (byCode) matchedId = byCode.id;

      validTests.push({ dto: instance, matchedId });
    }

    // ── 7. Duplicate testName/testCode checks (within batch + against
    //        existing, excluding a row's own matched id). Also duplicate
    //        Parameter Code within the same test. Runs only over tests that
    //        passed steps 5-6 — a duplicate here excludes just that test,
    //        same as any other per-test failure. ─────────────────────────
    const existing = await this.prisma.labTest.findMany({
      where: { masterDataId, tenantId, deletedAt: null },
      select: { id: true, testName: true, testCode: true },
    });
    const existingByName = new Map(
      existing.map((t) => [t.testName.toLowerCase(), t.id]),
    );
    const existingByCode = new Map(
      existing.map((t) => [t.testCode.toLowerCase(), t.id]),
    );
    const seenNames = new Map<string, string>();
    const seenCodes = new Map<string, string>();
    for (const { dto, matchedId } of validTests) {
      const rowLabel = dto.rowLabel ?? '';
      const nameKey = dto.testName.toLowerCase();
      const codeKey = dto.testCode.toLowerCase();
      const nameOwner = existingByName.get(nameKey);
      if (nameOwner && nameOwner !== matchedId) {
        recordError(
          rowLabel,
          `testName '${dto.testName}' already exists in this master data`,
          'Test Name',
        );
      } else if (
        seenNames.has(nameKey) &&
        seenNames.get(nameKey) !== rowLabel
      ) {
        recordError(
          rowLabel,
          `testName '${dto.testName}' is duplicated in the import`,
          'Test Name',
        );
        recordError(
          seenNames.get(nameKey)!,
          `testName '${dto.testName}' is duplicated in the import`,
          'Test Name',
        );
      } else {
        seenNames.set(nameKey, rowLabel);
      }
      const codeOwner = existingByCode.get(codeKey);
      if (codeOwner && codeOwner !== matchedId) {
        recordError(
          rowLabel,
          `testCode '${dto.testCode}' already exists in this master data`,
          'Test Code',
        );
      } else if (
        seenCodes.has(codeKey) &&
        seenCodes.get(codeKey) !== rowLabel
      ) {
        recordError(
          rowLabel,
          `testCode '${dto.testCode}' is duplicated in the import`,
          'Test Code',
        );
        recordError(
          seenCodes.get(codeKey)!,
          `testCode '${dto.testCode}' is duplicated in the import`,
          'Test Code',
        );
      } else {
        seenCodes.set(codeKey, rowLabel);
      }

      const seenParamCodes = new Set<string>();
      for (const p of dto.resultParams ?? []) {
        const pKey = p.parameterCode.toLowerCase();
        if (seenParamCodes.has(pKey)) {
          recordError(
            rowLabel,
            `Parameter Code '${p.parameterCode}' is duplicated within this test`,
            'Parameter Code',
          );
        } else {
          seenParamCodes.add(pKey);
        }
      }
    }

    // ── 8. Write every test that never accumulated an error, in batches
    //        (see WRITE_BATCH_SIZE below — NOT one transaction for the
    //        whole file); skip the rest and report why. A test whose error
    //        surfaced only in step 7 (e.g. a duplicate) is still sitting in
    //        `validTests` from step 6 — filter those out here rather than
    //        threading a second removal through step 7's loop. ────────────
    const testsToWrite = validTests.filter(
      ({ dto }) => !rowLabelsWithErrors.has(dto.rowLabel ?? ''),
    );

    let created = 0;
    let updated = 0;
    // Write in fixed-size batches, each its own transaction, instead of one
    // transaction for the entire file: every test already passed steps 1-7's
    // validation, so a write-phase failure here means an UNANTICIPATED
    // database rejection (a constraint no explicit check above covers). With
    // a single all-file transaction, that one bad test rolls back every
    // other valid test in the same upload — silently breaking the
    // documented "partial import" guarantee for a class of problem no
    // pre-write check can ever fully rule out in advance. Batching bounds
    // the damage to one batch (default 25 tests) instead of the whole file;
    // on a batch failure, that batch is retried ONE TEST AT A TIME to save
    // every test in it except the actual offender, which is recorded as
    // skipped via `conflictReason` (the same friendly-message helper used
    // for other per-row import/sync failures).
    const WRITE_BATCH_SIZE = 25;
    const writeOneTest = async (
      tx: Prisma.TransactionClient,
      entry: (typeof testsToWrite)[number],
      now: Date,
    ): Promise<void> => {
      const { dto, matchedId } = entry;
      const { samples, resultParams, rowLabel: _rowLabel, ...scalars } = dto;
      const cleanSamples = this.cleanImportSampleDtos(samples);
      const cleanParams = this.cleanImportParamDtos(resultParams);
      // Validate any calculated-parameter formulas across this test's sheet rows
      // (a failure records this row as skipped via the batch retry + conflictReason).
      this.assertFormulaSet(cleanParams ?? []);
      if (matchedId) {
        const before = masterData.branchId
          ? await tx.labTest.findUnique({
              where: { id: matchedId },
              select: TAT_SELECT,
            })
          : null;
        await tx.labTest.update({ where: { id: matchedId }, data: scalars });
        if (masterData.branchId && before) {
          const prev = pickTat(before);
          await this.propagateTatToBranchLabTestCopies(
            tx,
            tenantId,
            masterData.branchId,
            [
              {
                branchTestId: matchedId,
                prev,
                next: applyTatChanges(prev, scalars),
              },
            ],
          );
        }
        const where = { labTestId: matchedId, tenantId, deletedAt: null };
        await tx.labTestSample.updateMany({
          where,
          data: { deletedAt: now },
        });
        await this.createSamples(
          tx,
          tenantId,
          masterData.branchId,
          matchedId,
          cleanSamples,
        );
        await this.upsertParamsByCode(
          tx,
          tenantId,
          masterData.branchId,
          matchedId,
          cleanParams,
          now,
          { fromImport: true },
        );
        updated += 1;
      } else {
        const labTest = await tx.labTest.create({
          data: {
            ...scalars,
            tenantId,
            branchId: masterData.branchId,
            masterDataId,
            versionHistory: [
              this.seedVersion(actorId),
            ] as unknown as Prisma.InputJsonValue,
          },
        });
        await this.createSamples(
          tx,
          tenantId,
          masterData.branchId,
          labTest.id,
          cleanSamples,
        );
        await this.createParams(
          tx,
          tenantId,
          masterData.branchId,
          labTest.id,
          cleanParams,
        );
        created += 1;
      }
    };

    for (let i = 0; i < testsToWrite.length; i += WRITE_BATCH_SIZE) {
      const batch = testsToWrite.slice(i, i + WRITE_BATCH_SIZE);
      try {
        await this.prisma.withTenant(tenantId, async (tx) => {
          const now = new Date();
          for (const entry of batch) {
            await writeOneTest(tx, entry, now);
          }
        });
      } catch {
        // This batch's transaction rolled back in full — retry its tests
        // one at a time (each its own transaction) so every test except
        // the actual offender still gets written.
        for (const entry of batch) {
          try {
            await this.prisma.withTenant(tenantId, async (tx) => {
              await writeOneTest(tx, entry, new Date());
            });
          } catch (e) {
            recordError(
              entry.dto.rowLabel ?? '',
              this.conflictReason(
                e,
                entry.dto.testName ?? '',
                entry.dto.testCode ?? '',
              ),
            );
          }
        }
      }
    }

    // Built AFTER the write phase (not alongside step 7's validation
    // failures) so a batch retried and skipped above — a write-phase
    // failure `recordError` couldn't have known about earlier — is
    // included in the response the same way any other skip is.
    const skippedByRowLabel = new Map<
      string,
      { column?: string; message: string }[]
    >();
    for (const { rowLabel, column, message } of skipDetails) {
      const list = skippedByRowLabel.get(rowLabel);
      const entry = column ? { column, message } : { message };
      if (list) list.push(entry);
      else skippedByRowLabel.set(rowLabel, [entry]);
    }
    const skipped: ImportXlsxSkippedTest[] = [
      ...skippedByRowLabel.entries(),
    ].map(([rowLabel, errs]) => ({ rowLabel, errors: errs }));

    const sampleNameNotices: ImportXlsxSampleNameNotice[] =
      summariseSampleNameNotes(
        sampleNameNotesBySpan,
        new Set(skippedByRowLabel.keys()),
      );

    return {
      created,
      updated,
      skipped,
      unresolvedClassifications,
      sampleNameNotices,
      ignoredColumnNotices,
    };
  }

  /**
   * A file exported before the Abnormal Flag Logic change carries an "ABNORMAL FLAG LOGIC" column in the
   * Reference Range block and another in the Reference Value block. The style now belongs to the parameter,
   * so those two columns are not read — say so, instead of letting their styles vanish unannounced.
   *
   * @param headerRow the worksheet's header row
   * @param paramFlagCol the worksheet column of the parameter-level "abnormal flag logic" column, if the file has it
   * @returns one notice for the whole file, or none when the file has no old column
   */
  private oldAbnormalFlagColumnNotices(
    headerRow: ExcelJS.Row,
    paramFlagCol: number | undefined,
  ): string[] {
    let oldColumns = 0;
    headerRow.eachCell((cell, colNumber) => {
      const text = this.cellToString(cell.value).trim().toLowerCase();
      if (text === 'abnormal flag logic' && colNumber !== paramFlagCol) {
        oldColumns += 1;
      }
    });
    if (oldColumns === 0) return [];
    return [
      paramFlagCol === undefined
        ? `This file is from before the Abnormal Flag Logic change: its ${oldColumns} "ABNORMAL FLAG LOGIC" column(s) in the Reference Range / Reference Value blocks were ignored. The style now belongs to the parameter, so existing parameters kept their current style and new ones are saved without a style. Export again to get the new layout.`
        : `${oldColumns} "ABNORMAL FLAG LOGIC" column(s) in the Reference Range / Reference Value blocks were ignored. The style is read from the parameter's own "abnormal flag logic" column.`,
    ];
  }

  /**
   * The real human-readable message from a `ValidationException` (or any
   * `KaltrosException`). `HttpException.message` is NOT this — Nest derives it
   * from the exception's constructor name when the `super()` response is an
   * object (as `KaltrosException` always passes), so the actual message must
   * be read back out of `getResponse().error.message`.
   */
  private validationMessage(e: ValidationException): string {
    const response = e.getResponse();
    if (
      typeof response === 'object' &&
      response !== null &&
      'error' in response
    ) {
      const err = (response as { error?: { message?: unknown } }).error;
      if (typeof err?.message === 'string') return err.message;
    }
    return e.message;
  }

  /**
   * Strip the import-only `rowLabel` field from a set of assembled sample
   * rows before handing them to `createSamples` (which passes them straight
   * to Prisma's `createMany` — an unknown column throws).
   */
  private cleanImportSampleDtos(
    samples: ImportXlsxSampleRowDto[] | undefined,
  ): CreateLabTestDto['samples'] | undefined {
    return samples?.map(({ rowLabel: _rowLabel, ...rest }) => rest);
  }

  /**
   * Strip the import-only `rowLabel`/`reflexTestNames` fields from a set of
   * assembled result-parameter rows (and their nested reference ranges/
   * values) before handing them to `createParams`. `reflexTestNames` is
   * export-only/informational (no name→id lookup is built for v1 — see the
   * DTO's doc comment) so it never reaches the write payload.
   */
  private cleanImportParamDtos(
    params: ImportXlsxResultParamRowDto[] | undefined,
  ): LabTestResultParamDto[] | undefined {
    return params?.map(
      ({
        rowLabel: _rowLabel,
        mismatchedEchoNames: _mismatchedEchoNames,
        reflexTestNames: _reflexTestNames,
        referenceRanges,
        referenceValues,
        ...rest
      }) => ({
        ...rest,
        referenceRanges: referenceRanges?.map(({ rowLabel: _rrl, ...r }) => r),
        referenceValues: referenceValues?.map(({ rowLabel: _vrl, ...v }) => v),
      }),
    );
  }

  /**
   * Flatten a (possibly nested, e.g. a `samples[0].containerType` failure)
   * class-validator error into `{ rowLabel, column, message }` triples,
   * recursing through `children` since a parent-level error (e.g. on
   * `samples`) carries no `constraints` of its own — only its children do.
   * Each nested item (a sample/result-param/range/value DTO instance)
   * carries its OWN `rowLabel` on `error.target` when set; falls back to the
   * parent test's row-span label otherwise. `column` is the exact Excel
   * column label for `error.property` (via `FIELD_TO_COLUMN_LABEL`), so a
   * caller can report exactly which cell failed, not just which row.
   */
  private flattenValidationMessages(
    error: {
      property: string;
      constraints?: Record<string, string>;
      children?: unknown[];
      target?: unknown;
    },
    fallbackRowLabel: string,
  ): { rowLabel: string; column: string; message: string }[] {
    const ownRowLabel =
      (error.target as { rowLabel?: string } | undefined)?.rowLabel ??
      fallbackRowLabel;
    const column = FIELD_TO_COLUMN_LABEL[error.property] ?? error.property;
    const messages: { rowLabel: string; column: string; message: string }[] =
      [];
    if (error.constraints) {
      messages.push(
        ...Object.values(error.constraints).map((m) => ({
          rowLabel: ownRowLabel,
          column,
          message: this.humanizeValidationMessage(error.property, m),
        })),
      );
    }
    for (const child of error.children ?? []) {
      messages.push(
        ...this.flattenValidationMessages(
          child as {
            property: string;
            constraints?: Record<string, string>;
            children?: unknown[];
            target?: unknown;
          },
          ownRowLabel,
        ),
      );
    }
    return messages;
  }

  /**
   * Rewrite a raw class-validator constraint message (which always embeds
   * the DTO's camelCase property name, e.g. "priceMsrp must be an integer
   * number") into one naming the actual Excel column a spreadsheet user
   * sees (e.g. "Price MSRP must be an integer number"). Falls back to the
   * bare property name only if it's not in `FIELD_TO_COLUMN_LABEL` (should
   * not happen for any field on the import DTOs — see that map's doc
   * comment — but never worse than the previous, fully-raw message).
   */
  private humanizeValidationMessage(property: string, message: string): string {
    const label = FIELD_TO_COLUMN_LABEL[property] ?? property;
    // Replace whole-word occurrences only, so a property name that happens
    // to be a substring of another word in the message is left alone.
    const fieldPattern = new RegExp(
      `\\b${property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
      'g',
    );
    let result = message.replace(fieldPattern, label);
    // An @IsEnum failure lists valid values by raw enum member (e.g.
    // "SINGLE_STEP, MULTI_STEP") — swap each for the label the user actually
    // types into the sheet. Looked up by THIS field specifically (not a
    // global value→label map) since several fields share enum values under
    // different alias sets (e.g. ageFromUnit's DAYS→"Day" vs tatMinUnit's
    // DAYS→"Days") — using the failing field's own map keeps each message's
    // suggested valid values honest for that field.
    const valueToLabel = ENUM_VALUE_TO_LABEL[property];
    if (valueToLabel) {
      for (const [value, valueLabel] of Object.entries(valueToLabel)) {
        const valuePattern = new RegExp(`\\b${value}\\b`, 'g');
        result = result.replace(valuePattern, valueLabel);
      }
    }
    return result;
  }

  // ── Excel import parsing helpers (single flat sheet) ────────────────────

  /** A cell's value as a trimmed string (handles ExcelJS rich-text/formula cells). */
  private cellToString(value: ExcelJS.CellValue): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object' && 'text' in (value as object)) {
      return this.asString((value as { text: unknown }).text).trim();
    }
    if (typeof value === 'object' && 'result' in (value as object)) {
      return this.asString((value as { result: unknown }).result).trim();
    }
    return this.asString(value).trim();
  }

  /** Safely stringify a value of unknown shape without risking `[object Object]`. */
  private asString(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    if (value instanceof Date) return value.toISOString();
    return '';
  }

  /** Coerce one cell's raw (already-stringified) value according to the
   * target field's declared type. `str === ''` → `undefined` (blank cell). */
  private coerceCellValue(field: string, str: string): unknown {
    if (str === '') return undefined;
    if (BOOLEAN_FIELDS.has(field)) {
      return ['true', 'yes', '1'].includes(str.toLowerCase());
    }
    if (field === 'isActive') {
      return STATUS_LABEL_TO_ACTIVE[str] ?? str;
    }
    if (field === 'scheduleDays') {
      // Accept comma, colon, and semicolon as the day delimiter — real
      // source files use different ones (e.g. MASTER DATA.xlsx uses
      // "Mon; Tue; Wed" rather than "Mon,Tue,Wed").
      return str
        .split(/[,:;]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => DAY_LABEL_TO_ENUM[s] ?? s);
    }
    if (SEMICOLON_LIST_FIELDS.has(field)) {
      // Accept comma, colon, and semicolon as the list delimiter — matches
      // the live UI's input, which now accepts all three too (2026-09-06).
      return str
        .split(/[,:;]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (field === 'discountCapPct') {
      // "20%" or "20" — strip a trailing percent sign before numeric coercion.
      const n = Number(str.replace(/%\s*$/, ''));
      return Number.isFinite(n) ? Math.round(n) : str;
    }
    if (INTEGER_FIELDS.has(field)) {
      const n = Number(str);
      return Number.isFinite(n) ? Math.round(n) : str;
    }
    if (NUMERIC_FIELDS.has(field)) {
      const n = Number(str);
      return Number.isFinite(n) ? n : str;
    }
    if (ENUM_LABEL_FIELDS[field]) {
      return this.lookupEnumLabel(field, str) ?? str;
    }
    return str;
  }

  /** Case-insensitive lookup into `ENUM_LABEL_FIELDS[field]` — the reference
   * file itself uses inconsistent casing for free-typed shorthand (e.g.
   * "yrs" vs "Yrs", "day" vs "Days"), so an exact-case match would reject
   * perfectly legible data. Built once per field and cached. */
  private static readonly LOWERCASED_ENUM_LABELS = new Map<
    string,
    Map<string, string>
  >();
  private lookupEnumLabel(field: string, str: string): string | undefined {
    let map = LabTestService.LOWERCASED_ENUM_LABELS.get(field);
    if (!map) {
      const labels = ENUM_LABEL_FIELDS[field] ?? {};
      map = new Map(
        Object.entries(labels).map(([label, value]) => [
          label.toLowerCase(),
          value,
        ]),
      );
      LabTestService.LOWERCASED_ENUM_LABELS.set(field, map);
    }
    return map.get(str.toLowerCase());
  }

  /**
   * Convert a 12-hour clock string (e.g. "11:00 AM", "2:30 pm") — or an ISO
   * timestamp produced by `asString()` from an Excel time-formatted cell
   * (ExcelJS returns those as a `Date`, e.g. "1899-12-31T11:00:00.000Z") — to
   * 24-hour `HH:mm`. Returns the original string unchanged if it matches
   * neither shape (so a malformed value surfaces as a normal
   * `Matches(HH_MM)` validation failure instead of silently disappearing).
   */
  private to24Hour(value: string): string {
    const iso = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2}):\d{2}(?:\.\d+)?Z$/.exec(
      value.trim(),
    );
    if (iso) return `${iso[1]}:${iso[2]}`;
    const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(value.trim());
    if (!m) return value;
    let hour = Number(m[1]);
    const minute = m[2];
    const period = m[3]!.toUpperCase();
    if (period === 'AM') {
      if (hour === 12) hour = 0;
    } else if (hour !== 12) {
      hour += 12;
    }
    return `${String(hour).padStart(2, '0')}:${minute}`;
  }

  /** Batch-resolve a set of catalogue names (case-insensitive) → ids. */
  private async namesToIds(
    model: 'department' | 'category' | 'subCategory',
    tenantId: string,
    namesRaw: (string | undefined)[],
  ): Promise<Map<string, string>> {
    const names = [
      ...new Set(
        namesRaw
          .map((n) => (typeof n === 'string' ? n.trim() : ''))
          .filter(Boolean),
      ),
    ];
    const map = new Map<string, string>();
    if (!names.length) return map;
    // `mode: 'insensitive'` — the sheet's Department/Category/Sub Category
    // text is free-typed by a business user and won't reliably match the
    // catalogue's stored casing (e.g. reference file has "BIOCHEMISTRY" for
    // a catalogue row actually named "Biochemistry").
    const where = {
      tenantId,
      deletedAt: null,
      OR: names.map((name) => ({
        name: { equals: name, mode: 'insensitive' as const },
      })),
    };
    const rows =
      model === 'department'
        ? await this.prisma.department.findMany({
            where,
            select: { id: true, name: true },
          })
        : model === 'category'
          ? await this.prisma.category.findMany({
              where,
              select: { id: true, name: true },
            })
          : await this.prisma.subCategory.findMany({
              where,
              select: { id: true, name: true },
            });
    for (const r of rows) map.set(r.name.toLowerCase(), r.id);
    return map;
  }

  /**
   * File-wide, deduplicated list of every (column, name) pair that appears
   * somewhere in the sheet but has no matching id in that column's lookup
   * map — used to give the user one upfront summary of everything to create
   * before re-uploading, instead of finding out about each missing name only
   * after fixing the previous one. Matching is case-insensitive/trimmed,
   * same as `resolveOptionalNameField`'s own lookup, so a name reported here
   * is genuinely unresolvable, not just differently-cased from the sheet.
   */
  private collectUnresolvedClassifications(
    groups: {
      column: string;
      raw: (string | undefined)[];
      nameToId: Map<string, string>;
    }[],
  ): ImportXlsxUnresolvedClassification[] {
    const result: ImportXlsxUnresolvedClassification[] = [];
    for (const { column, raw, nameToId } of groups) {
      const seen = new Set<string>();
      for (const name of raw) {
        if (!name || !name.trim()) continue;
        const key = name.trim().toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (!nameToId.has(key)) {
          result.push({ column, name: name.trim() });
        }
      }
    }
    return result;
  }

  /** Resolve one classification-name field (currently holding the raw sheet
   * text) to an id, or record a lookup error. Blank stays blank/undefined. */
  private resolveOptionalNameField(
    raw: string | undefined,
    label: string,
    nameToId: Map<string, string>,
    rowLabel: string,
    errors: { column: string; message: string }[],
  ): string | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const id = nameToId.get(raw.trim().toLowerCase());
    if (!id) {
      errors.push({ column: label, message: `${label} '${raw}' not found` });
      return undefined;
    }
    return id;
  }

  /**
   * Resolve every canonical `XLSX_COLUMNS` position this parser needs, once
   * per import, keyed by a friendly name. Several header labels repeat
   * (`Parameter Name`/`Method`/`GENDER`/`AGE FROM`/`AGE FROM UNIT`/`AGE TO`/
   * `AGE TO UNIT` each appear in the Result Parameter
   * block AND the Reference Range block AND/or the Reference Value block —
   * see the header-count check in the reference CSV), so `occurrence`
   * disambiguates which one a given field means (0 = Result Parameter
   * block's own copy, 1 = Reference Range block's copy, 2 = Reference Value
   * block's copy, matching left-to-right order in `XLSX_COLUMNS`).
   */
  private buildColumnIndex(): ColumnIndex {
    const idx = (label: string, occurrence = 0): number => {
      let seen = -1;
      for (let i = 0; i < XLSX_COLUMNS.length; i++) {
        if (XLSX_COLUMNS[i] === label) {
          seen += 1;
          if (seen === occurrence) return i;
        }
      }
      throw new Error(
        `Unknown column label '${label}' (occurrence ${occurrence})`,
      );
    };
    return {
      testName: idx('Test Name'),
      testCode: idx('Test Code'),
      sampleName: idx('Sample Name'),
      sampleType: idx('Sample Type'),
      containerType: idx('Container Type'),
      sampleSize: idx('Sample Size'),
      collectionMethod: idx('collection method'),
      numberOfSamples: idx('number of samples'),
      stability: idx('stability'),
      transportTemperature: idx('transport temperature'),
      preservative: idx('preservative'),
      sampleHandlingInstructions: idx('sample handling instructions'),
      fastingRequired: idx('fasting required'),
      lightProtection: idx('light protection'),
      setAsDefault: idx('set as default'),
      groupName: idx('Group Name'),
      groupLayout: idx('Group Layout'),
      groupSettings: idx('Group Settings'),
      paramName: idx('Parameter Name', 0),
      parameterCode: idx('Parameter Code'),
      paramMethod: idx('Method', 0),
      reportingUnit: idx('reporting unit'),
      resultType: idx('Result type'),
      parameterType: idx('parameter type'),
      nabl: idx('NABL'),
      cap: idx('CAP'),
      resultRoundingType: idx('result rounding type'),
      paramFlag: idx('abnormal flag logic'),
      iconSettings: idx('icon settings'),
      reflexTest: idx('reflex test'),
      calculationFormula: idx('calculation formula'),
      allowableUnits: idx('allowable units'),
      paramNotes: idx('Notes'),
      rangeParamName: idx('Parameter Name', 1),
      rangeMethod: idx('Method', 1),
      rangeGender: idx('GENDER', 0),
      rangeAgeFrom: idx('AGE FROM', 0),
      rangeAgeFromUnit: idx('AGE FROM UNIT', 0),
      rangeAgeTo: idx('AGE TO', 0),
      rangeAgeToUnit: idx('AGE TO UNIT', 0),
      lowerLimit: idx('LOWER LIMIT'),
      upperLimit: idx('UPPER LIMIT'),
      criticalMin: idx('CRITICAL MIN'),
      criticalMax: idx('CRITICAL MAX'),
      displayOfRange: idx('DISPLAY OF REFERENCE RANGE'),
      valueParamName: idx('Parameter Name', 2),
      valueMethod: idx('Method', 2),
      valueGender: idx('GENDER', 1),
      valueAgeFrom: idx('AGE FROM', 1),
      valueAgeFromUnit: idx('AGE FROM UNIT', 1),
      valueAgeTo: idx('AGE TO', 1),
      valueAgeToUnit: idx('AGE TO UNIT', 1),
      displayOfValue: idx('DISPLAY OF REFERENCE VALUE'),
    };
  }

  /** Assemble a test-span's FIRST row into the Test-level scalar `ImportXlsxTestRowDto` fields. */
  private buildTestScalarsDto(
    firstRow: { v: string[] },
    rowLabel: string,
  ): ImportXlsxTestRowDto {
    const v = firstRow.v;
    const at = (i: number) => v[i] ?? '';
    const dto = new ImportXlsxTestRowDto();
    dto.rowLabel = rowLabel;
    dto.testName = at(0);
    dto.testDisplayName = this.coerceCellValue('testDisplayName', at(1)) as
      | string
      | undefined;
    dto.testCode = at(2);
    dto.aka = this.coerceCellValue('aka', at(3)) as string | undefined;
    // Department/Category/Sub Category are resolved name→id AFTER this
    // build step (see step 5 in `importXlsx`) — stash the raw name here.
    dto.departmentId = at(4) || undefined;
    dto.categoryId = at(5) || undefined;
    dto.subCategoryId = at(6) || undefined;
    dto.processMethod = this.coerceCellValue('processMethod', at(7)) as
      | ProcessMethod
      | undefined;
    dto.approvalWorkflow = this.coerceCellValue('approvalWorkflow', at(8)) as
      | ApprovalWorkflow
      | undefined;
    dto.isMandatoryTest = this.coerceCellValue('isMandatoryTest', at(9)) as
      | boolean
      | undefined;
    // "Mandatory for  Department"/"Mandatory for Category"/"Mandatory for
    // Sub-Category" (added on top of the reference file's 117 columns — see
    // the doc comment on `ImportXlsxTestRowDto`) are resolved name→id AFTER
    // this build step, same as departmentId/categoryId above.
    dto.mandatoryDeptId = at(10) || undefined;
    dto.mandatoryCatId = at(11) || undefined;
    dto.mandatorySubcatId = at(12) || undefined;
    dto.isRepeatIntervalRestriction = this.coerceCellValue(
      'isRepeatIntervalRestriction',
      at(13),
    ) as boolean | undefined;
    dto.repeatIntervalValue = this.coerceCellValue(
      'repeatIntervalValue',
      at(14),
    ) as number | undefined;
    dto.repeatIntervalUnit = this.coerceCellValue(
      'repeatIntervalUnit',
      at(15),
    ) as RepeatIntervalUnit | undefined;
    dto.isOverrideAllowed = this.coerceCellValue(
      'isOverrideAllowed',
      at(16),
    ) as boolean | undefined;
    dto.isHideInOrderScreen = this.coerceCellValue(
      'isHideInOrderScreen',
      at(17),
    ) as boolean | undefined;
    dto.clinicalTags = this.coerceCellValue('clinicalTags', at(18)) as
      | string[]
      | undefined;
    dto.icdCode = at(19) || undefined;
    dto.loincCode = at(20) || undefined;
    dto.reportTemplateId = at(21) || undefined;
    dto.samplePriorityType = this.coerceCellValue(
      'samplePriorityType',
      at(22),
    ) as SamplePriority | undefined;
    dto.pdfSettingsId = at(23) || undefined;
    dto.imageSettingsId = at(24) || undefined;
    dto.isEnableCms = this.coerceCellValue('isEnableCms', at(25)) as
      | boolean
      | undefined;
    dto.priceMsrp = this.coerceCellValue('priceMsrp', at(26)) as
      | number
      | undefined;
    dto.priceMaximum = this.coerceCellValue('priceMaximum', at(27)) as
      | number
      | undefined;
    dto.priceMinimum = this.coerceCellValue('priceMinimum', at(28)) as
      | number
      | undefined;
    dto.priceOriginal = this.coerceCellValue('priceOriginal', at(29)) as
      | number
      | undefined;
    dto.franchisePrice = this.coerceCellValue('franchisePrice', at(30)) as
      | number
      | undefined;
    dto.emergencyPrice = this.coerceCellValue('emergencyPrice', at(31)) as
      | number
      | undefined;
    dto.isAllowPriceOverride = this.coerceCellValue(
      'isAllowPriceOverride',
      at(32),
    ) as boolean | undefined;
    dto.discountCapPct = this.coerceCellValue('discountCapPct', at(33)) as
      | number
      | undefined;
    dto.tatMinValue = this.coerceCellValue('tatMinValue', at(34)) as
      | number
      | undefined;
    dto.tatMinUnit = this.coerceCellValue('tatMinUnit', at(35)) as
      | TatUnit
      | undefined;
    dto.tatMaxValue = this.coerceCellValue('tatMaxValue', at(36)) as
      | number
      | undefined;
    dto.tatMaxUnit = this.coerceCellValue('tatMaxUnit', at(37)) as
      | TatUnit
      | undefined;
    dto.scheduleDays = this.coerceCellValue('scheduleDays', at(38)) as
      | DayOfWeek[]
      | undefined;
    dto.scheduleFrom = at(39) ? this.to24Hour(at(39)) : undefined;
    dto.scheduleTo = at(40) ? this.to24Hour(at(40)) : undefined;
    dto.procTimeMinValue = this.coerceCellValue('procTimeMinValue', at(41)) as
      | number
      | undefined;
    dto.procTimeMinUnit = this.coerceCellValue('procTimeMinUnit', at(42)) as
      | TatUnit
      | undefined;
    dto.procTimeMaxValue = this.coerceCellValue('procTimeMaxValue', at(43)) as
      | number
      | undefined;
    dto.procTimeMaxUnit = this.coerceCellValue('procTimeMaxUnit', at(44)) as
      | TatUnit
      | undefined;
    dto.approvalDurationMinValue = this.coerceCellValue(
      'approvalDurationMinValue',
      at(45),
    ) as number | undefined;
    dto.approvalDurationMinUnit = this.coerceCellValue(
      'approvalDurationMinUnit',
      at(46),
    ) as TatUnit | undefined;
    dto.approvalDurationMaxValue = this.coerceCellValue(
      'approvalDurationMaxValue',
      at(47),
    ) as number | undefined;
    dto.approvalDurationMaxUnit = this.coerceCellValue(
      'approvalDurationMaxUnit',
      at(48),
    ) as TatUnit | undefined;
    dto.reportingTimeFrom = at(49) ? this.to24Hour(at(49)) : undefined;
    dto.reportingTimeTo = at(50) ? this.to24Hour(at(50)) : undefined;
    dto.isBillOnlyTest = this.coerceCellValue('isBillOnlyTest', at(51)) as
      | boolean
      | undefined;
    dto.isAllowDiscounts = this.coerceCellValue('isAllowDiscounts', at(52)) as
      | boolean
      | undefined;
    dto.isOutsource = this.coerceCellValue('isOutsource', at(53)) as
      | boolean
      | undefined;
    dto.isPreferenceTest = this.coerceCellValue('isPreferenceTest', at(54)) as
      | boolean
      | undefined;
    dto.isSampleFlow = this.coerceCellValue('isSampleFlow', at(55)) as
      | boolean
      | undefined;
    dto.isActive = this.coerceCellValue('isActive', at(56)) as
      | boolean
      | undefined;
    dto.usefulFor = at(112) || undefined;
    dto.interpretationOfResults = at(113) || undefined;
    dto.limitations = at(114) || undefined;
    dto.remarks = at(115) || undefined;
    dto.references = at(116) || undefined;
    return dto;
  }

  /**
   * Build a test's sample list from its row-span: Samples align
   * POSITIONALLY — the Nth row of the span (that has any non-blank Sample
   * column) contributes the Nth sample. A row with every Sample column blank
   * contributes no sample (the Parameter/Range/Value "track" may simply be
   * longer for that test). Sample Name and Type are matched to the tenant's lists
   * (capitals, spaces and punctuation ignored) and take the list's spelling.
   * @param sampleIndex the tenant's Sample Names / Types
   * @param sampleNameNotes collects the names saved under another spelling
   * @param reportProblem called for a value that is not on the lists, or is disabled
   */
  private buildSamplesForSpan(
    rows: { rowNum: number; v: string[] }[],
    COL: ColumnIndex,
    sampleIndex: SampleMasterIndex,
    sampleNameNotes: SampleNameNote[],
    reportProblem: (message: string, column: string) => void,
  ): ImportXlsxSampleRowDto[] {
    const samples: ImportXlsxSampleRowDto[] = [];
    const listed = (
      kind: SampleMasterKind,
      typed: string,
      rowNum: number,
    ): string | undefined => {
      if (!typed) return undefined;
      const entry = SampleMasterService.match(sampleIndex, kind, typed);
      if (entry?.isActive) return entry.name;
      reportProblem(
        `Row ${rowNum}: ${sampleValueProblem(kind, entry?.name ?? typed, !!entry)}`,
        kind === SampleMasterKind.SAMPLE_NAME ? 'Sample Name' : 'Sample Type',
      );
      return typed;
    };
    for (const row of rows) {
      const v = row.v;
      const sampleName = v[COL.sampleName] ?? '';
      const sampleType = v[COL.sampleType] ?? '';
      const hasAny =
        sampleName !== '' ||
        sampleType !== '' ||
        (v[COL.containerType] ?? '') !== '' ||
        (v[COL.sampleSize] ?? '') !== '' ||
        (v[COL.collectionMethod] ?? '') !== '' ||
        (v[COL.numberOfSamples] ?? '') !== '' ||
        (v[COL.stability] ?? '') !== '' ||
        (v[COL.transportTemperature] ?? '') !== '' ||
        (v[COL.preservative] ?? '') !== '' ||
        (v[COL.sampleHandlingInstructions] ?? '') !== '' ||
        (v[COL.fastingRequired] ?? '') !== '' ||
        (v[COL.lightProtection] ?? '') !== '' ||
        (v[COL.setAsDefault] ?? '') !== '';
      if (!hasAny) continue;
      const dto = new ImportXlsxSampleRowDto();
      dto.rowLabel = `Row ${row.rowNum}`;
      dto.sampleName = listed(
        SampleMasterKind.SAMPLE_NAME,
        sampleName,
        row.rowNum,
      );
      if (dto.sampleName && dto.sampleName !== sampleName)
        sampleNameNotes.push({ typed: sampleName, mappedTo: dto.sampleName });
      dto.sampleType = listed(
        SampleMasterKind.SAMPLE_TYPE,
        sampleType,
        row.rowNum,
      );
      dto.containerType = this.coerceCellValue(
        'containerType',
        v[COL.containerType] ?? '',
      ) as ContainerType | undefined;
      dto.sampleSize = v[COL.sampleSize] || undefined;
      dto.collectionMethod = v[COL.collectionMethod] || undefined;
      dto.numberOfSamples = this.coerceCellValue(
        'numberOfSamples',
        v[COL.numberOfSamples] ?? '',
      ) as number | undefined;
      dto.stability = v[COL.stability] || undefined;
      dto.transportTemperature = v[COL.transportTemperature] || undefined;
      dto.preservative = v[COL.preservative] || undefined;
      dto.sampleHandlingInstructions =
        v[COL.sampleHandlingInstructions] || undefined;
      dto.isFastingRequired = this.coerceCellValue(
        'isFastingRequired',
        v[COL.fastingRequired] ?? '',
      ) as boolean | undefined;
      dto.isLightProtection = this.coerceCellValue(
        'isLightProtection',
        v[COL.lightProtection] ?? '',
      ) as boolean | undefined;
      dto.isDefault = this.coerceCellValue(
        'isDefault',
        v[COL.setAsDefault] ?? '',
      ) as boolean | undefined;
      samples.push(dto);
    }
    return samples;
  }

  /**
   * Build a test's result-parameter list (with nested reference ranges/
   * values) from its row-span, per the contiguous-block rule: a row whose
   * "Parameter Name" is non-blank starts a new parameter block (its own
   * columns filled, plus its first range/value if present on that same
   * row); continuation rows (blank Parameter Name) contribute only their
   * Reference Range and/or Reference Value columns to the CURRENT (most
   * recent) parameter, until the row-span ends or another non-blank
   * Parameter Name starts the next block.
   */
  private buildParamsForSpan(
    rows: { rowNum: number; v: string[] }[],
    COL: ColumnIndex,
    errors: string[],
    skipDetails: { rowLabel: string; column?: string; message: string }[],
  ): ImportXlsxResultParamRowDto[] {
    const params: ImportXlsxResultParamRowDto[] = [];
    let current: ImportXlsxResultParamRowDto | null = null;
    let ownerRowLabel = '';

    const rangeHasAny = (v: string[]) =>
      (v[COL.rangeMethod] ?? '') !== '' ||
      (v[COL.rangeGender] ?? '') !== '' ||
      (v[COL.rangeAgeFrom] ?? '') !== '' ||
      (v[COL.rangeAgeFromUnit] ?? '') !== '' ||
      (v[COL.rangeAgeTo] ?? '') !== '' ||
      (v[COL.rangeAgeToUnit] ?? '') !== '' ||
      (v[COL.lowerLimit] ?? '') !== '' ||
      (v[COL.upperLimit] ?? '') !== '' ||
      (v[COL.criticalMin] ?? '') !== '' ||
      (v[COL.criticalMax] ?? '') !== '' ||
      (v[COL.displayOfRange] ?? '') !== '';

    const valueHasAny = (v: string[]) =>
      (v[COL.valueMethod] ?? '') !== '' ||
      (v[COL.valueGender] ?? '') !== '' ||
      (v[COL.valueAgeFrom] ?? '') !== '' ||
      (v[COL.valueAgeFromUnit] ?? '') !== '' ||
      (v[COL.valueAgeTo] ?? '') !== '' ||
      (v[COL.valueAgeToUnit] ?? '') !== '' ||
      (v[COL.displayOfValue] ?? '') !== '';

    for (const row of rows) {
      const v = row.v;
      const paramName = v[COL.paramName] ?? '';
      if (paramName !== '') {
        const dto = new ImportXlsxResultParamRowDto();
        dto.rowLabel = `Row ${row.rowNum}`;
        dto.groupName = v[COL.groupName] || undefined;
        dto.groupLayoutId = v[COL.groupLayout] || undefined;
        dto.groupSettingsId = v[COL.groupSettings] || undefined;
        dto.parameterName = paramName;
        dto.parameterCode = v[COL.parameterCode] ?? '';
        dto.method = v[COL.paramMethod] || undefined;
        dto.reportingUnit = v[COL.reportingUnit] || undefined;
        dto.resultType = (this.coerceCellValue(
          'resultType',
          v[COL.resultType] ?? '',
        ) ?? 'QUANTITATIVE') as ResultType;
        dto.parameterType = this.coerceCellValue(
          'parameterType',
          v[COL.parameterType] ?? '',
        ) as ParameterType | undefined;
        dto.isNabl = this.coerceCellValue('isNabl', v[COL.nabl] ?? '') as
          | boolean
          | undefined;
        dto.isCap = this.coerceCellValue('isCap', v[COL.cap] ?? '') as
          | boolean
          | undefined;
        dto.resultRoundingType = this.coerceCellValue(
          'resultRoundingType',
          v[COL.resultRoundingType] ?? '',
        ) as ResultRounding | undefined;
        dto.abnormalFlagLogic = this.coerceCellValue(
          'abnormalFlagLogic',
          v[COL.paramFlag] ?? '',
        ) as AbnormalFlag | undefined;
        dto.iconSettingsId = v[COL.iconSettings] || undefined;
        // `imgae settings` (sic) — no matching DB field; not read.
        dto.reflexTestNames = v[COL.reflexTest] || undefined;
        dto.calculationFormula = v[COL.calculationFormula] || undefined;
        dto.allowableUnits = v[COL.allowableUnits] || undefined;
        dto.notes = v[COL.paramNotes] || undefined;
        dto.referenceRanges = [];
        dto.referenceValues = [];
        params.push(dto);
        current = dto;
        ownerRowLabel = `Row ${row.rowNum}`;
      }

      if (!current) {
        if (rangeHasAny(v) || valueHasAny(v)) {
          const rowLabel = `Row ${row.rowNum}`;
          const message =
            'a Reference Range/Value is present but no Result Parameter has been introduced yet';
          errors.push(`${rowLabel}: ${message}`);
          skipDetails.push({ rowLabel, column: 'Parameter Name', message });
        }
        continue;
      }

      // A Reference Range/Value row carries its OWN "Parameter Name" column
      // (a courtesy echo, exported for readability — see rangeCells/
      // valueCells in labTestExcel.ts). The join to the owning parameter is
      // otherwise purely positional (contiguous-block rule) — stash any
      // non-blank echo that disagrees with the currently-active parameter so
      // the validated loop in `importXlsx` (which has the test's own span
      // rowLabel, needed to actually exclude the test via `recordError`) can
      // reject it, instead of silently mis-attaching the row with no warning.
      const rangeEchoName = (v[COL.rangeParamName] ?? '').trim();
      if (
        rangeEchoName !== '' &&
        rangeEchoName.toLowerCase() !== current.parameterName.toLowerCase()
      ) {
        current.mismatchedEchoNames = current.mismatchedEchoNames ?? [];
        current.mismatchedEchoNames.push({
          block: 'Reference Range',
          echoName: rangeEchoName,
        });
      }
      const valueEchoName = (v[COL.valueParamName] ?? '').trim();
      if (
        valueEchoName !== '' &&
        valueEchoName.toLowerCase() !== current.parameterName.toLowerCase()
      ) {
        current.mismatchedEchoNames = current.mismatchedEchoNames ?? [];
        current.mismatchedEchoNames.push({
          block: 'Reference Value',
          echoName: valueEchoName,
        });
      }

      if (rangeHasAny(v)) {
        const range = new ImportXlsxReferenceRangeRowDto();
        range.rowLabel = `Row ${row.rowNum}`;
        range.method = v[COL.rangeMethod] || undefined;
        range.gender = this.coerceCellValue(
          'gender',
          v[COL.rangeGender] ?? '',
        ) as ReferenceGender | undefined;
        range.ageFrom = this.coerceCellValue(
          'ageFrom',
          v[COL.rangeAgeFrom] ?? '',
        ) as number | undefined;
        range.ageFromUnit = this.coerceCellValue(
          'ageFromUnit',
          v[COL.rangeAgeFromUnit] ?? '',
        ) as AgeUnit | undefined;
        range.ageTo = this.coerceCellValue('ageTo', v[COL.rangeAgeTo] ?? '') as
          | number
          | undefined;
        range.ageToUnit = this.coerceCellValue(
          'ageToUnit',
          v[COL.rangeAgeToUnit] ?? '',
        ) as AgeUnit | undefined;
        range.lowerLimit = this.coerceCellValue(
          'lowerLimit',
          v[COL.lowerLimit] ?? '',
        ) as number | undefined;
        range.upperLimit = this.coerceCellValue(
          'upperLimit',
          v[COL.upperLimit] ?? '',
        ) as number | undefined;
        range.criticalMin = this.coerceCellValue(
          'criticalMin',
          v[COL.criticalMin] ?? '',
        ) as number | undefined;
        range.criticalMax = this.coerceCellValue(
          'criticalMax',
          v[COL.criticalMax] ?? '',
        ) as number | undefined;
        range.displayOfReferenceRange = v[COL.displayOfRange] || undefined;
        this.assertImportRangeQuiet(range, range.rowLabel, errors, skipDetails);
        current.referenceRanges = current.referenceRanges ?? [];
        current.referenceRanges.push(range);
      }

      if (valueHasAny(v)) {
        const value = new ImportXlsxReferenceValueRowDto();
        value.rowLabel = `Row ${row.rowNum}`;
        value.method = v[COL.valueMethod] || undefined;
        value.gender = this.coerceCellValue(
          'gender',
          v[COL.valueGender] ?? '',
        ) as ReferenceGender | undefined;
        value.ageFrom = this.coerceCellValue(
          'ageFrom',
          v[COL.valueAgeFrom] ?? '',
        ) as number | undefined;
        value.ageFromUnit = this.coerceCellValue(
          'ageFromUnit',
          v[COL.valueAgeFromUnit] ?? '',
        ) as AgeUnit | undefined;
        value.ageTo = this.coerceCellValue('ageTo', v[COL.valueAgeTo] ?? '') as
          | number
          | undefined;
        value.ageToUnit = this.coerceCellValue(
          'ageToUnit',
          v[COL.valueAgeToUnit] ?? '',
        ) as AgeUnit | undefined;
        value.normalValueText = v[COL.displayOfValue] ?? '';
        this.assertImportValueQuiet(value, value.rowLabel, errors, skipDetails);
        current.referenceValues = current.referenceValues ?? [];
        current.referenceValues.push(value);
      }
    }
    void ownerRowLabel;

    return params;
  }

  /** Reject a test whose samples have more than one marked "set as default"
   * (import path). The live Add Test UI can never produce this state — its
   * "Set Default" action always unsets every other sample first — but a
   * hand-edited Excel file has no such guard, and only a DB partial-unique-
   * index (`lab_test_sample_default_active_unique`) previously caught it.
   * That index violation, uncaught, would otherwise surface deep inside the
   * write phase and (since the whole batch shares one transaction) roll back
   * every other valid test in the same upload — not just this one. */
  private assertImportSamples(
    samples: ImportXlsxSampleRowDto[] | undefined,
  ): void {
    const defaultCount = (samples ?? []).filter((s) => s.isDefault).length;
    if (defaultCount > 1) {
      throw new ValidationException(
        `Only one sample may be marked "set as default" per test (found ${defaultCount})`,
      );
    }
  }

  /** Validate a result parameter + its embedded reference ranges (import path).
   * `calculationFormula` is not required even when parameterType is CALCULATED
   * — a business decision to allow a Calculated parameter to be saved without
   * a formula filled in yet (2026-09-05). Also rejects a Reference Range/
   * Value row whose own echoed "Parameter Name" cell named a DIFFERENT
   * parameter than the one it was positioned under (stashed onto
   * `mismatchedEchoNames` by `buildParamsForSpan`) — previously such a
   * mismatch was silently ignored and the row mis-attached with no warning. */
  private assertImportParam(p: ImportXlsxResultParamRowDto): void {
    if (p.mismatchedEchoNames?.length) {
      const first = p.mismatchedEchoNames[0]!;
      throw new ValidationException(
        `${first.block}'s Parameter Name '${first.echoName}' does not match the parameter it is positioned under ('${p.parameterName}')`,
        { parameterCode: p.parameterCode },
      );
    }
    this.assertAbnormalStyleAllowed(
      p.abnormalFlagLogic,
      p.resultType,
      p.parameterCode,
      p.parameterName,
    );
    (p.referenceRanges ?? []).forEach((r) => this.assertRange(r));
    (p.referenceValues ?? []).forEach((v) => this.assertAgeBounds(v));
    this.assertNoRangeOverlap(p.referenceRanges ?? [], p.parameterCode);
  }

  /**
   * A parameter's abnormal style must be allowed for its result type: the seven
   * "…with High and Low" styles are Quantitative-only (Abnormal Flag Logic v1.3). Nothing
   * is checked when no style is sent or the style is cleared (`null`): a new parameter is then
   * saved with no style, an existing one keeps its style (omitted) or loses it (null).
   *
   * @param style the style sent, if any
   * @param resultType the parameter's result type
   * @param parameterCode the parameter, for the error context
   * @param parameterName the parameter's name, put in the message so the user can find the row
   * @throws ValidationException when a High Low style is sent for a non-Quantitative parameter
   */
  private assertAbnormalStyleAllowed(
    style: AbnormalFlag | null | undefined,
    resultType: ResultType,
    parameterCode: string,
    parameterName?: string,
  ): void {
    if (
      style !== undefined &&
      style !== null &&
      !isStyleAllowedForResultType(style, resultType)
    ) {
      const who = parameterName
        ? `Parameter "${parameterName}" (${parameterCode}): `
        : `Parameter ${parameterCode}: `;
      const typeLabel: Record<ResultType, string> = {
        QUANTITATIVE: 'Quantitative',
        SEMI_QUANTITATIVE: 'Semi-quantitative',
        QUALITATIVE: 'Qualitative',
      };
      throw new ValidationException(
        `${who}Abnormal Flag Logic "${ABNORMAL_FLAG_LABELS[style]}" is only available for Quantitative results (this parameter is ${typeLabel[resultType]})`,
        { parameterCode, abnormalFlagLogic: style, resultType },
      );
    }
  }

  /** Validate a reference-value row's Age From / Age To without throwing (aggregate instead). */
  private assertImportValueQuiet(
    v: ImportXlsxReferenceValueRowDto,
    rowLabel: string | undefined,
    errors: string[],
    skipDetails: { rowLabel: string; column?: string; message: string }[],
  ): void {
    try {
      this.assertAgeBounds(v);
    } catch (e) {
      if (e instanceof ValidationException) {
        const label = rowLabel ?? '';
        const message = this.validationMessage(e);
        errors.push(`${label}: ${message}`);
        skipDetails.push({ rowLabel: label, message });
        return;
      }
      throw e;
    }
  }

  /** Validate a range row's numeric bounds without throwing (aggregate instead). */
  private assertImportRangeQuiet(
    r: ImportXlsxReferenceRangeRowDto,
    rowLabel: string | undefined,
    errors: string[],
    skipDetails: { rowLabel: string; column?: string; message: string }[],
  ): void {
    try {
      this.assertRange(r);
    } catch (e) {
      if (e instanceof ValidationException) {
        const label = rowLabel ?? '';
        const message = this.validationMessage(e);
        errors.push(`${label}: ${message}`);
        // Cross-field range-bound check (e.g. lower > upper) — no single
        // column to blame, so `column` is omitted.
        skipDetails.push({ rowLabel: label, message });
        return;
      }
      throw e;
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────

  /** Strip undefined keys from one bulk-edit item's changes, yielding a Prisma update. */
  private pickDefined(
    changes: Omit<BulkEditLabTestItemDto, 'labTestId'>,
  ): Prisma.LabTestUpdateInput {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changes)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  }

  /**
   * The `testName`/`testCode` values already taken by active tests in this master
   * data among the import batch's values. One batched query (exact match, mirroring
   * the case-sensitive partial unique indexes in prisma/rls.sql).
   */
  private async existingKeys(
    masterDataId: string,
    tenantId: string,
    rows: { dto: ImportLabTestRowDto }[],
  ): Promise<{ names: Set<string>; codes: Set<string> }> {
    const names = [...new Set(rows.map((r) => r.dto.testName))];
    const codes = [...new Set(rows.map((r) => r.dto.testCode))];
    const found = await this.prisma.labTest.findMany({
      where: {
        masterDataId,
        tenantId,
        deletedAt: null,
        OR: [{ testName: { in: names } }, { testCode: { in: codes } }],
      },
      select: { testName: true, testCode: true },
    });
    return {
      names: new Set(found.map((t) => t.testName)),
      codes: new Set(found.map((t) => t.testCode)),
    };
  }

  /**
   * Append duplicate-`testName`/`testCode` errors for the import: a value already
   * used by an existing active test, or repeated earlier in the same batch, is
   * flagged on the row that (re)introduces it.
   */
  private collectDuplicateErrors(
    rows: { row: number; dto: ImportLabTestRowDto }[],
    existing: { names: Set<string>; codes: Set<string> },
    errors: { row: number; message: string }[],
  ): void {
    const seenNames = new Set<string>();
    const seenCodes = new Set<string>();
    for (const { row, dto } of rows) {
      if (existing.codes.has(dto.testCode)) {
        errors.push({
          row,
          message: `testCode '${dto.testCode}' already exists in this master data`,
        });
      } else if (seenCodes.has(dto.testCode)) {
        errors.push({
          row,
          message: `testCode '${dto.testCode}' is duplicated in the import`,
        });
      } else {
        seenCodes.add(dto.testCode);
      }

      if (existing.names.has(dto.testName)) {
        errors.push({
          row,
          message: `testName '${dto.testName}' already exists in this master data`,
        });
      } else if (seenNames.has(dto.testName)) {
        errors.push({
          row,
          message: `testName '${dto.testName}' is duplicated in the import`,
        });
      } else {
        seenNames.add(dto.testName);
      }
    }
  }

  /**
   * Fetch one active lab test (core row only) scoped to its tenant + master data.
   * @throws LabTestNotFoundException if missing/soft-deleted/other master data
   */
  private async findCoreById(
    labTestId: string,
    masterDataId: string,
    tenantId: string,
  ): Promise<LabTest> {
    const labTest = await this.prisma.labTest.findFirst({
      where: { id: labTestId, masterDataId, tenantId, deletedAt: null },
    });
    if (!labTest) {
      throw new LabTestNotFoundException(labTestId);
    }
    return labTest;
  }

  /**
   * Insert a test's sample rows (no-op for an empty/absent list). `tenantId` /
   * `branchId` are NULL when the parent test is a SITE_ADMIN template.
   * A tenant's Sample Names / Types must be on its lists (Accession Settings) and enabled; the row stores the entry ids and the
   * list's spelling. A client-sent id is ignored. A template has no tenant, so its values are free text.
   * @param opts.policy how a missing value is treated (default: refused)
   * @param opts.current the test's samples before this save (a disabled value it already has may stay)
   * @throws SampleValueNotAvailableException
   */
  private async createSamples(
    tx: Prisma.TransactionClient,
    tenantId: string | null,
    branchId: string | null,
    labTestId: string,
    samples: CreateLabTestDto['samples'] | undefined,
    opts: {
      policy?: SampleValuePolicy;
      current?: readonly SampleValues[];
    } = {},
  ): Promise<void> {
    if (!samples?.length) {
      return;
    }
    const resolved =
      tenantId === null
        ? samples.map((s) => ({ ...s, sampleNameId: null, sampleTypeId: null }))
        : await this.sampleMaster.resolveSamplesInTx(
            tx,
            tenantId,
            samples,
            opts.policy ?? 'STRICT',
            opts.current,
          );
    await tx.labTestSample.createMany({
      data: resolved.map((s) => ({ ...s, tenantId, branchId, labTestId })),
    });
  }

  /**
   * Insert a test's result parameters and, per parameter, its reference
   * ranges/values (mapped to the freshly-created `paramId`).
   */
  private async createParams(
    tx: Prisma.TransactionClient,
    tenantId: string | null,
    branchId: string | null,
    labTestId: string,
    params: LabTestResultParamDto[] | undefined,
  ): Promise<void> {
    for (const p of params ?? []) {
      // `reflexTests` is stored as a JSON snapshot of { id, name } objects,
      // exactly as sent (no FK extraction). A client-sent `id` is dropped: a new
      // row always gets its own generated id.
      const {
        id: _clientId,
        referenceRanges,
        referenceValues,
        reflexTests,
        ...paramScalars
      } = p;
      const param = await tx.labTestResultParam.create({
        data: {
          ...blankNotesToNull(paramScalars),
          reflexTests: (reflexTests ?? []) as unknown as Prisma.InputJsonValue,
          tenantId,
          branchId,
          labTestId,
        },
      });
      if (referenceRanges?.length) {
        await tx.labTestReferenceRange.createMany({
          data: referenceRanges.map((r) => ({
            ...r,
            tenantId,
            branchId,
            labTestId,
            paramId: param.id,
          })),
        });
      }
      if (referenceValues?.length) {
        await tx.labTestReferenceValue.createMany({
          data: referenceValues.map((v) => ({
            ...v,
            tenantId,
            branchId,
            labTestId,
            paramId: param.id,
          })),
        });
      }
    }
  }

  /**
   * Shared update-path helper (used by both `LabTestService.update()` and the
   * xlsx-import update path): replace a test's result parameters while keeping
   * the DB `id` of every parameter that is already active on this test. Other
   * modules hold logical (non-FK) references to `LabTestResultParam.id` —
   * `LabReportResultValue.resultParamId`, `CriticalAlert.resultParamId`,
   * `OutOfRangeFlag.resultParamId` — so a blind delete-and-recreate on every
   * save would silently orphan any existing lab report tied to that parameter.
   *
   * Which existing parameter an incoming one updates (`matchParamsToExisting`):
   * first by the `id` the editor echoes back (so a rename keeps the parameter and
   * every result entered for it), then by `parameterCode` (case-insensitive).
   * A matched parameter's scalars are patched in place; an unmatched incoming one
   * is created; an existing active parameter that nothing matched is soft-deleted.
   * Matched parameters are updated BEFORE new ones are created, so a code that one
   * parameter gives up can be taken by a new one in the same save.
   *
   * Reference ranges of a matched parameter:
   *  - edit (`fromImport` false): `syncRangesKeepingIds` — a range whose meaning is
   *    unchanged keeps its row and id, so a report that already picked it still
   *    points at a live range; only changed/removed ranges are soft-deleted and
   *    changed/added ones created;
   *  - xlsx import (`fromImport` true): fully replaced, unchanged contract (the
   *    sheet carries no natural key for a range).
   * Reference values are always fully replaced (neither DTO carries a natural key).
   *
   * `options.fromImport` (the xlsx-import update path only) protects what the
   * sheet cannot carry, so a re-import never erases it:
   *  - ranges tied to an analyzer (`labAdapterId` set) are kept untouched, with
   *    their Default flag and unit; only the analyzer-less ranges are replaced
   *    by the sheet's rows;
   *  - a re-created analyzer-less range keeps the unit and Default flag of the
   *    old analyzer-less range with the same method, gender and age band;
   *  - reflex tests are left alone when the sheet sent none (the edit form
   *    always sends its own set, where `undefined` means "none").
   */
  private async upsertParamsByCode(
    tx: Prisma.TransactionClient,
    tenantId: string | null,
    branchId: string | null,
    labTestId: string,
    params: LabTestResultParamDto[] | undefined,
    now: Date,
    options: { fromImport?: boolean } = {},
  ): Promise<void> {
    const fromImport = options.fromImport === true;
    const existing = await tx.labTestResultParam.findMany({
      where: { labTestId, tenantId, deletedAt: null },
      select: { id: true, parameterCode: true, abnormalFlagLogic: true },
    });
    const existingStyleById = new Map(
      existing.map((e) => [e.id, e.abnormalFlagLogic]),
    );
    const incoming = params ?? [];
    const matches = this.matchParamsToExisting(existing, incoming);
    const matchedIds = new Set<string>();
    const toCreate: LabTestResultParamDto[] = [];

    // 1. Matched parameters first (a rename frees its old code before any create).
    for (const [i, p] of incoming.entries()) {
      const existingId = matches[i];
      if (!existingId) {
        toCreate.push(p);
        continue;
      }
      matchedIds.add(existingId);
      const {
        id: _clientId,
        referenceRanges,
        referenceValues,
        reflexTests,
        ...paramScalars
      } = p;
      // A client that changes the result type but sends no style must not leave a High Low
      // style on a non-Quantitative parameter (the database CHECK would refuse it): turn it
      // back into the basic style it extends.
      const storedStyle = existingStyleById.get(existingId);
      const keptStyle =
        p.abnormalFlagLogic === undefined && storedStyle !== undefined
          ? styleForResultType(storedStyle, p.resultType)
          : undefined;
      await tx.labTestResultParam.update({
        where: { id: existingId },
        data: {
          ...blankNotesToNull(paramScalars),
          ...(keptStyle !== undefined && keptStyle !== storedStyle
            ? { abnormalFlagLogic: keptStyle }
            : {}),
          ...(fromImport && reflexTests === undefined
            ? {}
            : {
                reflexTests: (reflexTests ??
                  []) as unknown as Prisma.InputJsonValue,
              }),
        },
      });
      const scope = { tenantId, branchId, labTestId, paramId: existingId };

      if (fromImport) {
        const previousRanges: PreviousRangeSettings[] =
          await tx.labTestReferenceRange.findMany({
            where: {
              paramId: existingId,
              tenantId,
              deletedAt: null,
              labAdapterId: null,
            },
            select: {
              method: true,
              gender: true,
              ageFrom: true,
              ageFromUnit: true,
              ageTo: true,
              ageToUnit: true,
              unit: true,
              isDefault: true,
            },
          });
        // An import keeps the ranges tied to an analyzer (the sheet cannot carry them).
        await tx.labTestReferenceRange.updateMany({
          where: {
            paramId: existingId,
            tenantId,
            deletedAt: null,
            labAdapterId: null,
          },
          data: { deletedAt: now },
        });
        if (referenceRanges?.length) {
          await tx.labTestReferenceRange.createMany({
            data: referenceRanges.map((r) => ({
              ...this.carryOverRangeSettings(r, previousRanges),
              ...scope,
            })),
          });
        }
      } else {
        await this.syncRangesKeepingIds(tx, scope, referenceRanges ?? [], now);
      }

      await tx.labTestReferenceValue.updateMany({
        where: { paramId: existingId, tenantId, deletedAt: null },
        data: { deletedAt: now },
      });
      if (referenceValues?.length) {
        await tx.labTestReferenceValue.createMany({
          data: referenceValues.map((v) => ({ ...v, ...scope })),
        });
      }
    }

    // 2. New parameters.
    for (const p of toCreate) {
      const {
        id: _clientId,
        referenceRanges,
        referenceValues,
        reflexTests,
        ...paramScalars
      } = p;
      const created = await tx.labTestResultParam.create({
        data: {
          ...blankNotesToNull(paramScalars),
          reflexTests: (reflexTests ?? []) as unknown as Prisma.InputJsonValue,
          tenantId,
          branchId,
          labTestId,
        },
      });
      const scope = { tenantId, branchId, labTestId, paramId: created.id };
      if (referenceRanges?.length) {
        await tx.labTestReferenceRange.createMany({
          data: referenceRanges.map((r) => ({ ...r, ...scope })),
        });
      }
      if (referenceValues?.length) {
        await tx.labTestReferenceValue.createMany({
          data: referenceValues.map((v) => ({ ...v, ...scope })),
        });
      }
    }

    const droppedIds = existing
      .map((p) => p.id)
      .filter((id) => !matchedIds.has(id));
    if (droppedIds.length) {
      await tx.labTestResultParam.updateMany({
        where: { id: { in: droppedIds } },
        data: { deletedAt: now },
      });
      await tx.labTestReferenceRange.updateMany({
        where: { paramId: { in: droppedIds }, deletedAt: null },
        data: { deletedAt: now },
      });
      await tx.labTestReferenceValue.updateMany({
        where: { paramId: { in: droppedIds }, deletedAt: null },
        data: { deletedAt: now },
      });
    }
  }

  /**
   * Decide, for each incoming parameter, which EXISTING active parameter of the
   * test it updates (`undefined` = none, so it is created). A parameter that
   * carries the `id` of a live parameter of this test claims that parameter first
   * (this is what lets a rename keep the parameter and its entered results); every
   * other incoming parameter then matches by `parameterCode` (case-insensitive)
   * among the parameters no `id` claimed. An `id` that is not a live parameter of
   * this test is ignored (the parameter falls back to its code).
   *
   * @param existing the test's active parameters
   * @param incoming the parameters sent by the client, in order
   * @returns one entry per incoming parameter: the matched existing id or `undefined`
   * @throws ValidationException when two incoming parameters carry the same `id`
   */
  private matchParamsToExisting(
    existing: Array<{ id: string; parameterCode: string }>,
    incoming: LabTestResultParamDto[],
  ): Array<string | undefined> {
    const existingIds = new Set(existing.map((p) => p.id));
    const claimedById = new Set<string>();
    const result: Array<string | undefined> = incoming.map(() => undefined);
    for (const [i, p] of incoming.entries()) {
      if (!p.id || !existingIds.has(p.id)) continue;
      if (claimedById.has(p.id)) {
        throw new ValidationException(
          'The same parameter was sent more than once',
          { parameterCode: p.parameterCode },
        );
      }
      claimedById.add(p.id);
      result[i] = p.id;
    }
    const byCode = new Map(
      existing
        .filter((p) => !claimedById.has(p.id))
        .map((p) => [p.parameterCode.toLowerCase(), p.id]),
    );
    for (const [i, p] of incoming.entries()) {
      if (result[i]) continue;
      result[i] = byCode.get(p.parameterCode.toLowerCase());
    }
    return result;
  }

  /**
   * Make a parameter's live reference ranges equal the incoming set WITHOUT
   * touching a range that did not change. A range is identified by what decides
   * how a result is judged against it (see `rangeIdentityKey`); an incoming range
   * with the same identity as a live one keeps that row — so its id never changes
   * and a report that picked it still points at a live range. A live range that
   * nothing matches is soft-deleted; an incoming range nothing matches is created
   * (a changed limit is therefore a new row, and the old row stays frozen for the
   * reports that used it). Each live row is matched at most once, so duplicates in
   * the payload can never share one row.
   *
   * Only three things on a kept row are patched in place — the Default flag, the
   * Display text and its list position (`sortOrder`, when the client sends one) —
   * because none takes part in judging a result (print shows the Display text saved
   * on the result value, Default only decides which range the technician screen
   * pre-selects, and the position is only the Master Data editor's display order).
   * So reordering ranges never replaces a row or changes its id.
   *
   * @param tx caller's transaction client (already in `withTenant`)
   * @param scope tenant / branch / test / parameter the ranges belong to
   * @param incoming the ranges the client sent for this parameter
   * @param now timestamp used for every soft delete
   */
  private async syncRangesKeepingIds(
    tx: Prisma.TransactionClient,
    scope: {
      tenantId: string | null;
      branchId: string | null;
      labTestId: string;
      paramId: string;
    },
    incoming: LabTestReferenceRangeDto[],
    now: Date,
  ): Promise<void> {
    const live = await tx.labTestReferenceRange.findMany({
      where: {
        paramId: scope.paramId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
    });
    const pool = new Map<string, typeof live>();
    for (const row of live) {
      const key = this.rangeIdentityKey(row);
      pool.set(key, [...(pool.get(key) ?? []), row]);
    }

    const toCreate: LabTestReferenceRangeDto[] = [];
    for (const r of incoming) {
      const kept = pool.get(this.rangeIdentityKey(r))?.shift();
      if (!kept) {
        toCreate.push(r);
        continue;
      }
      const isDefault = r.isDefault ?? false;
      const display = r.displayOfReferenceRange ?? null;
      // An omitted `sortOrder` (an older client) keeps the row's current position.
      const sortOrder = r.sortOrder ?? kept.sortOrder;
      if (
        kept.isDefault !== isDefault ||
        (kept.displayOfReferenceRange ?? null) !== display ||
        kept.sortOrder !== sortOrder
      ) {
        await tx.labTestReferenceRange.update({
          where: { id: kept.id },
          data: { isDefault, displayOfReferenceRange: display, sortOrder },
        });
      }
    }

    const leftoverIds = [...pool.values()].flat().map((row) => row.id);
    if (leftoverIds.length) {
      await tx.labTestReferenceRange.updateMany({
        where: { id: { in: leftoverIds }, deletedAt: null },
        data: { deletedAt: now },
      });
    }
    if (toCreate.length) {
      await tx.labTestReferenceRange.createMany({
        data: toCreate.map((r) => ({ ...r, ...scope })),
      });
    }
  }

  /**
   * The identity of a reference range: every field that decides how a result is
   * judged against it — analyzer, method, unit, gender, age band, lower/upper limit
   * and critical limits. (The abnormal style used to be part of it; since v1.3 it
   * belongs to the parameter, not the range.) Two ranges with the same identity are
   * the same range. The Default flag and the Display text are deliberately NOT part
   * of it (see `syncRangesKeepingIds`).
   *
   * Works on both an incoming DTO and a stored row: a missing value is normalised to
   * the database default (gender ALL, age 0–999 Years), a number to
   * the 4 decimals the database stores, and the method/unit are compared trimmed. Any
   * mismatch here is harmless: it only makes a range look "changed", which creates a
   * new row (the previous behaviour).
   *
   * @param r a range DTO or a stored range row
   * @returns a string that is equal for two ranges with the same identity
   */
  private rangeIdentityKey(r: {
    labAdapterId?: string | null;
    method?: string | null;
    unit?: string | null;
    gender?: ReferenceGender | null;
    ageFrom?: number | null;
    ageFromUnit?: AgeUnit | null;
    ageTo?: number | null;
    ageToUnit?: AgeUnit | null;
    lowerLimit?: number | Prisma.Decimal | null;
    upperLimit?: number | Prisma.Decimal | null;
    criticalMin?: number | Prisma.Decimal | null;
    criticalMax?: number | Prisma.Decimal | null;
  }): string {
    const num = (v: number | Prisma.Decimal | null | undefined): string =>
      v === null || v === undefined ? '' : Number(v).toFixed(4);
    return [
      r.labAdapterId ?? '',
      (r.method ?? '').trim(),
      (r.unit ?? '').trim(),
      r.gender ?? ReferenceGender.ALL,
      r.ageFrom ?? 0,
      r.ageFromUnit ?? AgeUnit.YEARS,
      r.ageTo ?? 999,
      r.ageToUnit ?? AgeUnit.YEARS,
      num(r.lowerLimit),
      num(r.upperLimit),
      num(r.criticalMin),
      num(r.criticalMax),
    ].join('\u0000');
  }

  /**
   * An imported (analyzer-less) range keeps the unit and Default flag the sheet cannot carry: they
   * come from the previous analyzer-less range with the same method, gender and age band, unless the
   * row itself sets them. A range with no previous match is returned unchanged.
   *
   * @param range the range as read from the sheet
   * @param previous the parameter's previous analyzer-less ranges
   */
  private carryOverRangeSettings(
    range: LabTestReferenceRangeDto,
    previous: PreviousRangeSettings[],
  ): LabTestReferenceRangeDto {
    if (previous.length === 0) return range;
    const key = (r: {
      method?: string | null;
      gender?: ReferenceGender | null;
      ageFrom?: number | null;
      ageFromUnit?: AgeUnit | null;
      ageTo?: number | null;
      ageToUnit?: AgeUnit | null;
    }): string => {
      const { from, to } = this.ageBoundsOf(r);
      return `${(r.method ?? '').trim()}\u0000${r.gender ?? ReferenceGender.ALL}\u0000${ageRangeKey(from, to)}`;
    };
    const wanted = key(range);
    const match = previous.find((p) => key(p) === wanted);
    if (!match) return range;
    return {
      ...range,
      unit: range.unit ?? match.unit ?? undefined,
      isDefault: range.isDefault ?? match.isDefault,
    };
  }

  /** A shallow copy of a row with the re-derived meta keys removed (for cloning). */
  private stripMeta(row: Record<string, unknown>): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...row };
    for (const key of META_KEYS) {
      delete copy[key];
    }
    return copy;
  }

  /**
   * Build the scalar UPDATE payload for syncing a Tenant Master Data test onto an
   * existing Branch Master Data copy. Starts from `stripMeta` (all scalars,
   * identity/scope dropped) and — unless `overrideBranchEditable` — also drops the
   * {@link BRANCH_EDITABLE_TEST_KEYS} so the branch's own pricing/TAT/schedule/
   * template/flag customisations survive the sync. Business-owned fields always
   * win. The caller still sets `sourceMasterLabTestId` / `versionHistory`.
   * @param src the tenant (source) lab test row
   * @param overrideBranchEditable when true, branch-editable columns are also overwritten (Import = "Yes")
   */
  private buildBranchSyncData(
    src: LabTest,
    overrideBranchEditable: boolean,
  ): Record<string, unknown> {
    const data = this.stripMeta(src);
    if (!overrideBranchEditable) {
      for (const key of BRANCH_EDITABLE_TEST_KEYS) {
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
   * anyway (`overrideBranchEditable` — the source row is already consistent).
   * Mutates `data` in place.
   */
  private clampBranchPrices(
    data: Record<string, unknown>,
    copy: LabTest,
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
  private seedVersion(actorId: string | null): LabTestVersionEntry {
    return {
      version: 1,
      effectiveFrom: new Date().toISOString().slice(0, 10),
      effectiveTo: null,
      modifiedBy: actorId,
      approvedBy: null,
    };
  }

  /** Read a lab test's `versionHistory` Json into a typed, mutable array. */
  private readVersionHistory(value: Prisma.JsonValue): LabTestVersionEntry[] {
    return Array.isArray(value)
      ? (value as unknown as LabTestVersionEntry[])
      : [];
  }

  /**
   * Derive a short parameter code from a parameter name, for a brand-new
   * "Results" sheet row that has no `Parameter Code` column to read one from
   * (that column isn't on the Results tab — see `RESULT_PARAMS_SHEET_FIELDS`).
   * Not guaranteed globally unique; a genuine collision within the same test
   * surfaces as a normal 409 via the DB's partial unique index.
   */
  private slugifyParamCode(parameterName: string | undefined): string {
    const slug = (parameterName ?? '')
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return (slug || 'PARAM').slice(0, 50);
  }

  /** The day before a `YYYY-MM-DD` date, as `YYYY-MM-DD` (UTC). */
  private previousDay(dateStr: string): string {
    const d = new Date(`${dateStr}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }

  /** Validate cross-field invariants that class-validator can't express per-field. */
  private assertCoreInvariants(c: {
    priceMsrp: number;
    priceMaximum: number;
    priceMinimum: number;
    isMandatoryTest: boolean;
    mandatoryDeptId: string | null;
    isRepeatIntervalRestriction: boolean;
    repeatIntervalValue: number | null;
    repeatIntervalUnit: string | null;
  }): void {
    if (c.priceMaximum > c.priceMsrp) {
      throw new ValidationException('Price Maximum must be ≤ Price MSRP', {
        priceMaximum: String(c.priceMaximum),
        priceMsrp: String(c.priceMsrp),
      });
    }
    if (c.priceMinimum > c.priceMaximum) {
      throw new ValidationException('Price Minimum must be ≤ Price Maximum', {
        priceMinimum: String(c.priceMinimum),
        priceMaximum: String(c.priceMaximum),
      });
    }
    if (c.isMandatoryTest && !c.mandatoryDeptId) {
      throw new ValidationException(
        'Mandatory Department is required when Mandatory Test is Yes',
        { mandatoryDeptId: 'missing' },
      );
    }
    if (
      c.isRepeatIntervalRestriction &&
      (c.repeatIntervalValue == null || c.repeatIntervalUnit == null)
    ) {
      throw new ValidationException(
        'Repeat Interval Value and Repeat Interval Unit are required when Repeat Interval Restriction is Yes',
        { repeatIntervalValue: 'missing', repeatIntervalUnit: 'missing' },
      );
    }
  }

  /**
   * Check whether a catalogue row (department / category / sub-category) exists
   * as an active row of the given tenant — or, for `tenantId = null`, as a live
   * SITE_ADMIN global template (templates are the only NULL-tenant rows).
   * @param tenantId tenant scope, or null for the SITE_ADMIN template catalogue
   * @param model which catalogue table to look in
   * @param id the id to look up
   * @returns true if a live row of this scope has that id
   */
  private async catalogueRowExists(
    tenantId: string | null,
    model: CatalogueModel,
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
   * Validate that any provided classification / mandatory-test catalogue refs
   * point at an active row of the caller's tenant (or, for a SITE_ADMIN template,
   * `tenantId = null`, at a live SITE_ADMIN catalogue template). These columns are
   * real foreign keys (CLAUDE.md §4.7), so an unknown id would otherwise surface
   * as a raw DB error instead of a clean 400.
   * @param tenantId tenant scope, or null for a SITE_ADMIN template
   * @param refs the dept/cat/subcat ids from the payload (any may be
   *   undefined/null = not being set)
   * @throws ValidationException if a provided id is not a live row of this scope
   */
  private async assertCatalogueRefs(
    tenantId: string | null,
    refs: {
      departmentId?: string | null;
      categoryId?: string | null;
      subCategoryId?: string | null;
      mandatoryDeptId?: string | null;
      mandatoryCatId?: string | null;
      mandatorySubcatId?: string | null;
    },
  ): Promise<void> {
    const checks: ReadonlyArray<
      [string | null | undefined, CatalogueModel, string, string]
    > = [
      [refs.departmentId, 'department', 'departmentId', 'department'],
      [refs.categoryId, 'category', 'categoryId', 'category'],
      [refs.subCategoryId, 'subCategory', 'subCategoryId', 'sub-category'],
      [refs.mandatoryDeptId, 'department', 'mandatoryDeptId', 'department'],
      [refs.mandatoryCatId, 'category', 'mandatoryCatId', 'category'],
      [
        refs.mandatorySubcatId,
        'subCategory',
        'mandatorySubcatId',
        'sub-category',
      ],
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
   * Validate the optional per-test report template mapping: when set, it must be
   * an active (non-deleted) `PdfReportTemplate` of the caller's tenant AND of
   * type `lab_report` (a single-test report template). Keeps the mapping
   * consumed by the print resolver (`LabReportService.print` / the per-test body
   * inside a Lab All Report) from ever pointing at a deleted/foreign template or
   * a wrong-type one (e.g. a `lab_all_report` container), which would break
   * rendering.
   * @throws ValidationException if the id isn't an active `lab_report` template
   *   of the tenant
   */
  private async assertReportTemplate(
    tenantId: string,
    reportTemplateId: string | null | undefined,
  ): Promise<void> {
    if (!reportTemplateId) return;
    const template = await this.prisma.pdfReportTemplate.findFirst({
      where: {
        id: reportTemplateId,
        tenantId,
        deletedAt: null,
        isActive: true,
      },
      select: { id: true, type: true },
    });
    if (!template) {
      throw new ValidationException(
        'reportTemplateId does not reference an active report template',
        { reportTemplateId },
      );
    }
    if (template.type !== 'lab_report') {
      throw new ValidationException(
        "reportTemplateId must reference a 'lab_report' template",
        { reportTemplateId, type: template.type },
      );
    }
  }

  /** Validate a result parameter + its embedded reference ranges.
   * `calculationFormula` is not required even when parameterType is CALCULATED
   * — a business decision to allow a Calculated parameter to be saved without
   * a formula filled in yet (2026-09-05). */
  private assertParam(p: LabTestResultParamDto): void {
    if (
      p.criticalMin != null &&
      p.criticalMax != null &&
      p.criticalMin > p.criticalMax
    ) {
      throw new ValidationException('criticalMin must be ≤ criticalMax', {
        parameterCode: p.parameterCode,
      });
    }
    this.assertAbnormalStyleAllowed(
      p.abnormalFlagLogic,
      p.resultType,
      p.parameterCode,
      p.parameterName,
    );
    (p.referenceRanges ?? []).forEach((r) => this.assertRange(r));
    (p.referenceValues ?? []).forEach((v) => this.assertAgeBounds(v));
    this.assertNoRangeOverlap(p.referenceRanges ?? [], p.parameterCode, true);
    this.assertAdapterDefaultsPresent(p.referenceRanges ?? [], p.parameterCode);
  }

  /**
   * Every (labAdapterId, method, unit, gender, age-band) group of TWO OR MORE ranges
   * must carry exactly one `isDefault` range — an ambiguous group with none
   * would leave the technician screen unable to choose a range for an
   * analyzer's value. A group with only one range is exempt: there's no
   * ambiguity to resolve, since that single range is the only candidate either
   * way. This applies identically whether `labAdapterId` is a real adapter or
   * null (a range not scoped to any analyzer) — null is just another group
   * value.
   *
   * The METHOD is part of the key: each method has its own Default (the same rule
   * as in Master Data's "Make Default", which only un-defaults ranges of the SAME
   * parameter, analyzer, method, unit, gender and age band). The method is compared
   * trimmed (the form sends it trimmed) and otherwise exactly, like the overlap check; a
   * missing method is the same as ''. An analyzer does not send the method, so when
   * several methods each have a Default for one analyzer + unit, the technician
   * screen still decides by analyzer + unit and takes the first Default in its fixed
   * candidate order (see `compareRangeCandidates`). The unit ignores letter case and
   * surrounding spaces ("g/dL" = "g/dl"), identical to the overlap check (a missing /
   * null unit is the same as '').
   *
   * Note: the overlap check (partition: analyzer, method, unit) runs first and already
   * rejects two ranges that share this whole key, so this rule only fires for spellings
   * the overlap check treats as different but this key treats as the same ("SLS" vs
   * "SLS ", or a unit differing only in case). See
   * lab-test.service.default-grouping.spec.ts.
   */
  private assertAdapterDefaultsPresent(
    ranges: Array<{
      labAdapterId?: string;
      method?: string;
      unit?: string;
      gender?: ReferenceGender;
      ageFrom?: number | null;
      ageFromUnit?: AgeUnit | null;
      ageTo?: number | null;
      ageToUnit?: AgeUnit | null;
      isDefault?: boolean;
    }>,
    parameterCode: string,
  ): void {
    const groups = new Map<string, typeof ranges>();
    for (const r of ranges) {
      const { from, to } = this.ageBoundsOf(r);
      const key = `${r.labAdapterId ?? ''}\u0000${(r.method ?? '').trim()}\u0000${normalizeUnit(r.unit)}\u0000${r.gender ?? ReferenceGender.ALL}\u0000${ageRangeKey(from, to)}`;
      const group = groups.get(key);
      if (group) group.push(r);
      else groups.set(key, [r]);
    }
    for (const group of groups.values()) {
      const defaultCount = group.filter((r) => r.isDefault).length;
      if (group.length > 1 && defaultCount === 0) {
        throw new ValidationException(
          `Mark a Default range for parameter '${parameterCode}' (each analyzer + method + unit, or no analyzer, requires one Default per gender/age when more than one range applies)`,
          { parameterCode },
        );
      }
      if (defaultCount > 1) {
        throw new ValidationException(
          `Only one range can be Default per analyzer/method/unit/gender/age for parameter '${parameterCode}' (found ${defaultCount})`,
          { parameterCode },
        );
      }
    }
  }

  /**
   * Validate that every Adapter-wise reference range's `labAdapterId` points at
   * an active LabAdapter of the caller's tenant. Batched across the whole
   * parameter set into one query (unlike per-range checks in `assertRange`)
   * since this requires a DB lookup. `LabAdapterModule` isn't a NestJS
   * dependency of this module (CLAUDE.md §2 rule 3 — no direct cross-module
   * service injection for a single existence check); queried directly via
   * `PrismaService`, mirroring `assertBranchLabTestRefs` in
   * `lab-adapter.service.ts`.
   *
   * @param tenantId tenant scope
   * @param params the full result-parameter set being persisted for the test.
   * @throws ValidationException listing any id that isn't a live adapter of
   *   this tenant.
   */
  private async assertLabAdapterRefs(
    tenantId: string,
    params: LabTestResultParamDto[],
  ): Promise<void> {
    const ids = new Set<string>();
    for (const p of params) {
      for (const r of p.referenceRanges ?? []) {
        if (r.labAdapterId) ids.add(r.labAdapterId);
      }
    }
    if (!ids.size) return;
    const unique = [...ids];
    const found = await this.prisma.labAdapter.findMany({
      where: { id: { in: unique }, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      const foundIds = new Set(found.map((a) => a.id));
      const missing = unique.filter((id) => !foundIds.has(id));
      throw new ValidationException(
        `labAdapterId does not reference an existing lab adapter: ${missing.join(', ')}`,
        { labAdapterId: missing.join(', ') },
      );
    }
  }

  /**
   * Validate the calculated-parameter formulas across a test's whole parameter
   * set: syntax, that every referenced code exists in this set and is not the
   * parameter itself, and that the formulas contain no dependency cycle. A
   * calculated parameter with no formula is skipped (a formula is optional even
   * when parameterType is CALCULATED — see {@link assertParam}). References are
   * scoped to this test only.
   *
   * @param params the full result-parameter set being persisted for the test.
   * @throws InvalidFormulaException on a syntax error or self-reference.
   * @throws UnknownFormulaReferenceException when a referenced code is unknown.
   * @throws CircularFormulaDependencyException on a dependency cycle.
   */
  private assertFormulaSet(params: LabTestResultParamDto[]): void {
    const formulaParams: FormulaParam[] = params.map((p) => ({
      code: p.parameterCode,
      isCalculated:
        p.parameterType === ParameterType.CALCULATED ||
        !!p.calculationFormula?.trim(),
      formula: p.calculationFormula,
    }));
    const result = validateFormulaSet(formulaParams);
    if (result.ok) return;
    switch (result.kind) {
      case 'SYNTAX':
        throw new InvalidFormulaException(result.code, 'syntax');
      case 'SELF_REF':
        throw new InvalidFormulaException(result.code, 'self');
      case 'UNKNOWN_REF':
        throw new UnknownFormulaReferenceException(result.code, result.ref);
      case 'CYCLE':
        throw new CircularFormulaDependencyException(result.cycle);
    }
  }

  /** Validate a numeric reference range's bounds. */
  private assertRange(r: LabTestReferenceRangeDto): void {
    if (
      r.lowerLimit != null &&
      r.upperLimit != null &&
      r.lowerLimit > r.upperLimit
    ) {
      throw new ValidationException('lowerLimit must be ≤ upperLimit');
    }
    if (
      r.criticalMin != null &&
      r.lowerLimit != null &&
      r.criticalMin > r.lowerLimit
    ) {
      throw new ValidationException('criticalMin must be ≤ lowerLimit');
    }
    if (
      r.criticalMax != null &&
      r.upperLimit != null &&
      r.criticalMax < r.upperLimit
    ) {
      throw new ValidationException('criticalMax must be ≥ upperLimit');
    }
    this.assertAgeBounds(r);
  }

  /**
   * Validate a reference range's / reference value's Age From and Age To, each a
   * number plus a unit (Days / Months / Years). The two bounds are compared on
   * the calendar, never by raw number, so "15 Days to 1 Year" is accepted and
   * "1 Year to 11 Months" is rejected. Both ends are inclusive and "To" covers
   * its whole unit (see `common/utils/age-bounds.util.ts`). Omitted values use the same
   * defaults as the database (0 Years to 999 Years).
   *
   * @param r any object carrying the four age fields (range, value or import row)
   * @throws ValidationException when Age From is later than Age To for some birth date
   */
  private assertAgeBounds(r: {
    ageFrom?: number | null;
    ageFromUnit?: AgeUnit | null;
    ageTo?: number | null;
    ageToUnit?: AgeUnit | null;
  }): void {
    const from = {
      value: r.ageFrom ?? 0,
      unit: r.ageFromUnit ?? AgeUnit.YEARS,
    };
    const to = { value: r.ageTo ?? 999, unit: r.ageToUnit ?? AgeUnit.YEARS };
    if (!isAgeRangeValid(from, to)) {
      throw new ValidationException(
        `Age From (${formatAgeBound(from)}) cannot be later than Age To (${formatAgeBound(to)}). Ages in different units are compared by calendar date.`,
      );
    }
  }

  /**
   * A range's Age From / Age To as bounds. Missing values fall back to the same
   * defaults as the database (0 Years to 999 Years). Bounds are compared on the
   * calendar (see `common/utils/age-bounds.util.ts`), never converted to a fixed number of days.
   */
  private ageBoundsOf(r: {
    ageFrom?: number | null;
    ageFromUnit?: AgeUnit | null;
    ageTo?: number | null;
    ageToUnit?: AgeUnit | null;
  }): { from: AgeBound; to: AgeBound } {
    return {
      from: { value: r.ageFrom ?? 0, unit: r.ageFromUnit ?? AgeUnit.YEARS },
      to: { value: r.ageTo ?? 999, unit: r.ageToUnit ?? AgeUnit.YEARS },
    };
  }

  /** Whether two Gender applicabilities can apply to the same person (ALL
   * overlaps both MALE and FEMALE; MALE/FEMALE only overlap themselves). */
  private gendersOverlap(a: ReferenceGender, b: ReferenceGender): boolean {
    if (a === ReferenceGender.ALL || b === ReferenceGender.ALL) return true;
    return a === b;
  }

  /**
   * Reject reference ranges on the same parameter whose Gender + Age-band
   * conditions overlap (or are identical), so a technician resolving a result
   * never finds two ranges that both apply.
   *
   * Two ranges only genuinely conflict when they share the exact same
   * (labAdapterId, method, unit) AND their Gender/Age overlaps — checked as a
   * separate partition per (labAdapterId, method, unit) group. A parameter can be
   * measured by more than one Method, and one Method can have more than one Unit,
   * so a different Method, or the same Method with a different Unit, is a different
   * group. This holds for a range with an analyzer AND for a range without one (its
   * `labAdapterId` is then null, which is its own value): a range without an
   * analyzer is never compared against a real adapter's group.
   *
   * `allowSameKeyDifferentLimits` (the Add/Edit Test save; false for the xlsx import):
   * two ranges that share the exact same analyzer, method, unit, gender and age band
   * are NOT a conflict when their lower or upper limit differs — the user copied a
   * range and changed only its limits. Such a set is then a Default group of two or
   * more, so `assertAdapterDefaultsPresent` requires exactly one Default among them.
   * Identical limits are still "a similar range", and a partial Gender/Age overlap is
   * still "overlapping".
   */
  private assertNoRangeOverlap(
    ranges: Array<{
      labAdapterId?: string;
      method?: string;
      unit?: string;
      gender?: ReferenceGender;
      ageFrom?: number | null;
      ageFromUnit?: AgeUnit | null;
      ageTo?: number | null;
      ageToUnit?: AgeUnit | null;
      lowerLimit?: number;
      upperLimit?: number;
    }>,
    parameterCode: string,
    allowSameKeyDifferentLimits = false,
  ): void {
    const groups = new Map<string, typeof ranges>();
    for (const r of ranges) {
      // The unit is compared ignoring letter case and surrounding spaces ("g/dL" = "g/dl").
      const key = `${r.labAdapterId ?? ''}\u0000${r.method ?? ''}\u0000${normalizeUnit(r.unit)}`;
      const group = groups.get(key);
      if (group) group.push(r);
      else groups.set(key, [r]);
    }
    for (const group of groups.values()) {
      this.assertNoRangeOverlapWithinGroup(
        group,
        parameterCode,
        allowSameKeyDifferentLimits,
      );
    }
  }

  /** Shared O(n²) Gender/Age overlap check for one already-partitioned group
   * of ranges (all sharing the same analyzer (or none) + method + unit) — see
   * {@link assertNoRangeOverlap}. */
  private assertNoRangeOverlapWithinGroup(
    group: Array<{
      gender?: ReferenceGender;
      ageFrom?: number | null;
      ageFromUnit?: AgeUnit | null;
      ageTo?: number | null;
      ageToUnit?: AgeUnit | null;
      lowerLimit?: number;
      upperLimit?: number;
    }>,
    parameterCode: string,
    allowSameKeyDifferentLimits: boolean,
  ): void {
    for (let i = 0; i < group.length; i++) {
      const a = group[i]!;
      const aGender = a.gender ?? ReferenceGender.ALL;
      const { from: aFrom, to: aTo } = this.ageBoundsOf(a);
      for (let j = i + 1; j < group.length; j++) {
        const b = group[j]!;
        const bGender = b.gender ?? ReferenceGender.ALL;
        if (!this.gendersOverlap(aGender, bGender)) continue;
        const { from: bFrom, to: bTo } = this.ageBoundsOf(b);
        // Ages are compared on the calendar. Only a REAL overlap (shared ages for
        // every birth date) is rejected; a few-day calendar edge that occurs for
        // some birth dates only ("0-28 Days" next to "1-11 Months" for a baby born
        // in February) is allowed — the technician side then prefers the later
        // range (see sortRangesByAgeSpecificity).
        if (classifyAgeOverlap(aFrom, aTo, bFrom, bTo) !== 'definite') continue;
        const isExactDuplicate =
          aGender === bGender &&
          ageRangeKey(aFrom, aTo) === ageRangeKey(bFrom, bTo);
        // Same key but a different lower/upper limit: a copy whose limits were
        // changed (Add/Edit Test only). Limits are compared to the 4 decimals the
        // database stores, so 10 and 10.00001 are still the same range.
        if (
          isExactDuplicate &&
          allowSameKeyDifferentLimits &&
          !this.sameLimits(a, b)
        ) {
          continue;
        }
        throw new ValidationException(
          isExactDuplicate
            ? `A similar reference range already exists for parameter '${parameterCode}'`
            : `Overlapping reference range for parameter '${parameterCode}' (Gender/Age already covered by another range)`,
          { parameterCode },
        );
      }
    }
  }

  /**
   * Whether two ranges carry the same lower AND upper limit (an absent limit equals
   * an absent limit). Compared to the 4 decimals the database stores.
   *
   * @param a one range
   * @param b another range
   */
  private sameLimits(
    a: { lowerLimit?: number | null; upperLimit?: number | null },
    b: { lowerLimit?: number | null; upperLimit?: number | null },
  ): boolean {
    const num = (v: number | null | undefined): string =>
      v === null || v === undefined ? '' : v.toFixed(4);
    return (
      num(a.lowerLimit) === num(b.lowerLimit) &&
      num(a.upperLimit) === num(b.upperLimit)
    );
  }

  /**
   * Map a Prisma unique-constraint violation (P2002) to the matching typed 409.
   * The violated index name arrives in `error.meta.target`.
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
    const classification = this.classificationConflictOf(e);
    if (classification) {
      throw classification;
    }
    const rawTarget = (e.meta as { target?: unknown } | undefined)?.target;
    const target = Array.isArray(rawTarget)
      ? rawTarget.join(',')
      : typeof rawTarget === 'string'
        ? rawTarget
        : '';
    if (target.includes('parameter_code')) {
      throw new LabTestParamCodeConflictException('');
    }
    if (target.includes('test_code')) {
      throw new LabTestCodeConflictException(testCode);
    }
    throw new LabTestNameConflictException(testName);
  }

  /**
   * Human-readable reason for a per-row import/sync failure. Maps a Prisma
   * unique-constraint violation (P2002) to a friendly message; falls back to a
   * generic message for anything else (the row is recorded as failed, not thrown).
   */
  private conflictReason(
    e: unknown,
    testName: string,
    testCode: string,
  ): string {
    // Surface a precise formula-validation message (INVALID_FORMULA, etc.) rather
    // than the generic fallback when a calculated-parameter formula is rejected.
    if (e instanceof KaltrosException) {
      return e.message;
    }
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      const classification = this.classificationConflictOf(e);
      if (classification) {
        // The readable text lives in the response body (`HttpException.message`
        // is only the class name here).
        return (classification.getResponse() as { error: { message: string } })
          .error.message;
      }
      const rawTarget = (e.meta as { target?: unknown } | undefined)?.target;
      const target = Array.isArray(rawTarget)
        ? rawTarget.join(',')
        : typeof rawTarget === 'string'
          ? rawTarget
          : '';
      if (target.includes('parameter_code')) {
        return 'A result parameter code already exists in this master data';
      }
      if (target.includes('test_code')) {
        return `Test code "${testCode}" already exists in this master data`;
      }
      return `Test name "${testName}" already exists in this master data`;
    }
    return 'Unexpected error while importing this test';
  }

  /**
   * A unique violation raised while adopting a template's department / category /
   * sub-category into the tenant (see `adoptCatalogueTemplate`) — identified by
   * the Prisma model the violation came from — as a typed 409; null otherwise.
   */
  private classificationConflictOf(
    e: Prisma.PrismaClientKnownRequestError,
  ): LabTestClassificationConflictException | null {
    const labels: Record<string, 'department' | 'category' | 'sub-category'> = {
      Department: 'department',
      Category: 'category',
      SubCategory: 'sub-category',
    };
    const modelName = (e.meta as { modelName?: unknown } | undefined)
      ?.modelName;
    const label = typeof modelName === 'string' ? labels[modelName] : undefined;
    return label ? new LabTestClassificationConflictException(label) : null;
  }
}
