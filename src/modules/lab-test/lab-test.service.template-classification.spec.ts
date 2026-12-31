import { DataSource, LabTest, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';
import { DepartmentService } from '../department/department.service';
import { CategoryService } from '../category/category.service';
import { SubCategoryService } from '../sub-category/sub-category.service';
import { ValidationException } from '../../common/exceptions/kaltros.exception';
import { CreateLabTestDto } from './dto/create-lab-test.dto';
import { UpdateLabTestDto } from './dto/update-lab-test.dto';
import { LabTestService } from './lab-test.service';
import { sampleMasterStub } from '../sample-master/sample-master.stub';

/**
 * A SITE_ADMIN template lab test may carry a department / category /
 * sub-category that reference the SITE_ADMIN catalogue templates. Covers:
 * storing + validating them on template create/update (mandatory-test refs stay
 * NULL), and re-pointing them at the tenant's own rows whenever a template is
 * copied into a tenant (import / clone / sync) — reuse the tenant's copy, else a
 * same-named row (linked), else adopt the template via `cloneTemplateWithinTx`.
 */

/** One catalogue row (the columns the adoption logic reads). */
interface Row {
  id: string;
  tenantId: string | null;
  name: string;
  clonedFromId?: string | null;
  deletedAt?: Date | null;
  departmentId?: string | null;
  categoryId?: string | null;
}

/** Whether a row satisfies a (flat) Prisma `where` used by the code under test. */
function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'name' && want && typeof want === 'object') {
      const { equals } = want as { equals: string };
      return row.name.toLowerCase() === equals.toLowerCase();
    }
    return ((row as unknown as Record<string, unknown>)[key] ?? null) === want;
  });
}

/** An in-memory catalogue table exposing the delegate methods the service uses. */
function fakeTable(rows: Row[]) {
  return {
    rows,
    findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve(rows.find((r) => matches(r, where)) ?? null),
    ),
    update: jest.fn(
      ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        const row = rows.find((r) => r.id === where.id);
        if (row) Object.assign(row, data);
        return Promise.resolve(row);
      },
    ),
  };
}

/** A clone service stub: copies the template into the tenant table. */
function fakeCloneService(table: ReturnType<typeof fakeTable>) {
  return {
    cloneTemplateWithinTx: jest.fn(
      (_tx: unknown, templateId: string, tenantId: string) => {
        const template = table.rows.find((r) => r.id === templateId);
        const row: Row = {
          id: `tenant-${templateId}`,
          tenantId,
          name: template?.name ?? '',
          clonedFromId: templateId,
        };
        table.rows.push(row);
        return Promise.resolve(row);
      },
    ),
  };
}

const TENANT = 'tenant-1';

describe('LabTestService — template classification', () => {
  let departments: ReturnType<typeof fakeTable>;
  let categories: ReturnType<typeof fakeTable>;
  let subCategories: ReturnType<typeof fakeTable>;
  let departmentService: ReturnType<typeof fakeCloneService>;
  let categoryService: ReturnType<typeof fakeCloneService>;
  let subCategoryService: ReturnType<typeof fakeCloneService>;
  let prisma: {
    department: ReturnType<typeof fakeTable>;
    category: ReturnType<typeof fakeTable>;
    subCategory: ReturnType<typeof fakeTable>;
    labTest: {
      create: jest.Mock;
      update: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
    };
    labTestSample: { deleteMany: jest.Mock };
    $transaction: jest.Mock;
    withTenant: jest.Mock;
  };
  let masterData: { findById: jest.Mock };
  let service: LabTestService;

  /** Private members reached into by these tests. */
  type Internals = {
    adoptTemplateClassification(
      tx: unknown,
      template: Pick<LabTest, 'departmentId' | 'categoryId' | 'subCategoryId'>,
      tenantId: string,
    ): Promise<Record<string, string | null>>;
    clonePersistTest(
      tx: unknown,
      src: LabTest,
      target: Record<string, unknown>,
    ): Promise<LabTest>;
    conflictReason(e: unknown, testName: string, testCode: string): string;
  };
  const internals = () => service as unknown as Internals;

  beforeEach(() => {
    // SITE_ADMIN templates: Hematology › Routine (under Hematology) › CBC
    // (under Routine), plus a deleted department template.
    departments = fakeTable([
      { id: 'sa-dept', tenantId: null, name: 'Hematology' },
      {
        id: 'sa-dept-gone',
        tenantId: null,
        name: 'Old',
        deletedAt: new Date(),
      },
    ]);
    categories = fakeTable([
      {
        id: 'sa-cat',
        tenantId: null,
        name: 'Routine',
        departmentId: 'sa-dept',
      },
    ]);
    subCategories = fakeTable([
      { id: 'sa-sub', tenantId: null, name: 'CBC', categoryId: 'sa-cat' },
    ]);
    departmentService = fakeCloneService(departments);
    categoryService = fakeCloneService(categories);
    subCategoryService = fakeCloneService(subCategories);
    prisma = {
      department: departments,
      category: categories,
      subCategory: subCategories,
      labTest: {
        create: jest.fn().mockResolvedValue({ id: 'new-test' }),
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn(),
        findMany: jest.fn(),
      },
      labTestSample: { deleteMany: jest.fn() },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
      withTenant: jest.fn((_t: string, cb: (tx: unknown) => unknown) =>
        cb(prisma),
      ),
    };
    masterData = { findById: jest.fn().mockResolvedValue({ branchId: 'b1' }) };
    service = new LabTestService(
      prisma as unknown as PrismaService,
      masterData as unknown as MasterDataService,
      departmentService as unknown as DepartmentService,
      categoryService as unknown as CategoryService,
      subCategoryService as unknown as SubCategoryService,
      sampleMasterStub(),
    );
    // Child-row plumbing is out of scope here.
    const spyable = service as unknown as Record<string, unknown>;
    for (const name of [
      'createSamples',
      'createParams',
      'copyTestChildren',
      'upsertTestChildren',
    ]) {
      jest
        .spyOn(spyable as Record<string, () => Promise<void>>, name)
        .mockResolvedValue(undefined);
    }
    jest.spyOn(service, 'findTemplateById').mockResolvedValue({} as never);
    jest.spyOn(service, 'findById').mockResolvedValue({} as never);
  });

  const template = (overrides: Partial<LabTest> = {}) =>
    ({
      id: 'tpl-1',
      tenantId: null,
      source: DataSource.SITE_ADMIN,
      testName: 'CBC Test',
      testCode: 'CBC',
      departmentId: 'sa-dept',
      categoryId: 'sa-cat',
      subCategoryId: 'sa-sub',
      versionHistory: [],
      ...overrides,
    }) as unknown as LabTest;

  // ── Template create / update ──────────────────────────────────────────────

  describe('createTemplate', () => {
    const dto = (over: Partial<CreateLabTestDto> = {}) =>
      ({
        testName: 'CBC Test',
        testCode: 'CBC',
        departmentId: 'sa-dept',
        categoryId: 'sa-cat',
        subCategoryId: 'sa-sub',
        mandatoryDeptId: 'sa-dept',
        isMandatoryTest: true,
        ...over,
      }) as CreateLabTestDto;

    it('keeps the classification and still nulls the mandatory-test refs', async () => {
      await service.createTemplate('admin-1', dto());

      const [[{ data }]] = prisma.labTest.create.mock.calls as [
        [{ data: Record<string, unknown> }],
      ];
      expect(data).toMatchObject({
        departmentId: 'sa-dept',
        categoryId: 'sa-cat',
        subCategoryId: 'sa-sub',
        mandatoryDeptId: null,
        mandatoryCatId: null,
        mandatorySubcatId: null,
        isMandatoryTest: false,
        tenantId: null,
        source: DataSource.SITE_ADMIN,
      });
    });

    it('rejects a classification id that is not a SITE_ADMIN template', async () => {
      departments.rows.push({ id: 'tenant-dept', tenantId: TENANT, name: 'X' });

      await expect(
        service.createTemplate('admin-1', dto({ departmentId: 'tenant-dept' })),
      ).rejects.toBeInstanceOf(ValidationException);
      await expect(
        service.createTemplate(
          'admin-1',
          dto({ departmentId: 'sa-dept-gone' }),
        ),
      ).rejects.toBeInstanceOf(ValidationException);
      expect(prisma.labTest.create).not.toHaveBeenCalled();
    });
  });

  describe('updateTemplate', () => {
    beforeEach(() => {
      prisma.labTest.findFirst.mockResolvedValue(template());
    });
    const updateData = () =>
      (
        prisma.labTest.update.mock.calls as [
          [{ data: Record<string, unknown> }],
        ]
      )[0][0].data;

    it('leaves an omitted classification unchanged', async () => {
      await service.updateTemplate('tpl-1', {
        testName: 'Renamed',
      });

      expect(updateData()).not.toHaveProperty('departmentId');
      expect(updateData()).not.toHaveProperty('categoryId');
      expect(updateData()).not.toHaveProperty('subCategoryId');
      expect(updateData()).toMatchObject({ mandatoryDeptId: null });
    });

    it('clears a classification sent as null', async () => {
      await service.updateTemplate('tpl-1', {
        departmentId: null,
        categoryId: null,
        subCategoryId: null,
      } as unknown as UpdateLabTestDto);

      expect(updateData()).toMatchObject({
        departmentId: null,
        categoryId: null,
        subCategoryId: null,
      });
    });
  });

  // ── Adoption into a tenant ───────────────────────────────────────────────

  describe('adoptTemplateClassification', () => {
    it("reuses the tenant's existing copy of each template", async () => {
      departments.rows.push({
        id: 't-dept',
        tenantId: TENANT,
        name: 'Hematology',
        clonedFromId: 'sa-dept',
      });
      categories.rows.push({
        id: 't-cat',
        tenantId: TENANT,
        name: 'Routine',
        clonedFromId: 'sa-cat',
      });
      subCategories.rows.push({
        id: 't-sub',
        tenantId: TENANT,
        name: 'CBC',
        clonedFromId: 'sa-sub',
      });

      const ids = await internals().adoptTemplateClassification(
        prisma,
        template(),
        TENANT,
      );

      expect(ids).toEqual({
        departmentId: 't-dept',
        categoryId: 't-cat',
        subCategoryId: 't-sub',
      });
      expect(departmentService.cloneTemplateWithinTx).not.toHaveBeenCalled();
      expect(categoryService.cloneTemplateWithinTx).not.toHaveBeenCalled();
      expect(subCategoryService.cloneTemplateWithinTx).not.toHaveBeenCalled();
    });

    it('reuses a same-named tenant row (any case) and links it to the template', async () => {
      departments.rows.push({
        id: 'hand-dept',
        tenantId: TENANT,
        name: 'HEMATOLOGY',
      });

      const ids = await internals().adoptTemplateClassification(
        prisma,
        template({ categoryId: null, subCategoryId: null }),
        TENANT,
      );

      expect(ids.departmentId).toBe('hand-dept');
      expect(departments.update).toHaveBeenCalledWith({
        where: { id: 'hand-dept' },
        data: { clonedFromId: 'sa-dept' },
      });
      expect(departmentService.cloneTemplateWithinTx).not.toHaveBeenCalled();
    });

    it('adopts missing templates, resolving each parent first', async () => {
      // A hand-made "Hematology" exists: it must be linked (not duplicated) so
      // the category clone's own parent cascade reuses it.
      departments.rows.push({
        id: 'hand-dept',
        tenantId: TENANT,
        name: 'Hematology',
      });

      const ids = await internals().adoptTemplateClassification(
        prisma,
        template({ departmentId: null }),
        TENANT,
      );

      expect(ids).toEqual({
        departmentId: null,
        categoryId: 'tenant-sa-cat',
        subCategoryId: 'tenant-sa-sub',
      });
      expect(departments.update).toHaveBeenCalledWith({
        where: { id: 'hand-dept' },
        data: { clonedFromId: 'sa-dept' },
      });
      expect(departmentService.cloneTemplateWithinTx).not.toHaveBeenCalled();
      expect(categoryService.cloneTemplateWithinTx).toHaveBeenCalledWith(
        prisma,
        'sa-cat',
        TENANT,
      );
      expect(subCategoryService.cloneTemplateWithinTx).toHaveBeenCalledWith(
        prisma,
        'sa-sub',
        TENANT,
      );
    });

    it('leaves a ref blank when its template has been deleted', async () => {
      const ids = await internals().adoptTemplateClassification(
        prisma,
        template({
          departmentId: 'sa-dept-gone',
          categoryId: null,
          subCategoryId: null,
        }),
        TENANT,
      );

      expect(ids.departmentId).toBeNull();
      expect(departmentService.cloneTemplateWithinTx).not.toHaveBeenCalled();
    });
  });

  it('importTemplates writes the tenant ids on the new tenant test', async () => {
    prisma.labTest.findMany
      .mockResolvedValueOnce([template()]) // templates by id
      .mockResolvedValueOnce([]); // none imported yet

    const result = await service.importTemplates(TENANT, 'actor-1', {
      masterDataId: 'md-1',
      templateIds: ['tpl-1'],
    });

    expect(result.imported).toHaveLength(1);
    const [[{ data }]] = prisma.labTest.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(data).toMatchObject({
      tenantId: TENANT,
      clonedFromId: 'tpl-1',
      departmentId: 'tenant-sa-dept',
      categoryId: 'tenant-sa-cat',
      subCategoryId: 'tenant-sa-sub',
    });
  });

  it('does not remap a tenant → tenant clone', async () => {
    const tenantTest = template({
      tenantId: TENANT,
      source: DataSource.TENANT,
      departmentId: 'own-dept',
      categoryId: null,
      subCategoryId: null,
    });

    await internals().clonePersistTest(prisma, tenantTest, {
      tenantId: TENANT,
      branchId: 'b1',
      masterDataId: 'md-2',
      source: DataSource.TENANT,
      actorId: null,
    });

    const [[{ data }]] = prisma.labTest.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(data.departmentId).toBe('own-dept');
    expect(departments.findFirst).not.toHaveBeenCalled();
  });

  it('syncTemplates writes the tenant ids onto the synced test', async () => {
    prisma.labTest.findMany.mockResolvedValueOnce([
      {
        id: 'tenant-test',
        tenantId: TENANT,
        branchId: null,
        testName: 'CBC Test',
        clonedFromId: 'tpl-1',
        versionHistory: [],
      },
    ]);
    prisma.labTest.findFirst.mockResolvedValueOnce(template());

    const result = await service.syncTemplates(TENANT, 'actor-1', {
      masterDataId: 'md-1',
    });

    expect(result.synced).toHaveLength(1);
    const [[{ data }]] = prisma.labTest.update.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(data).toMatchObject({
      departmentId: 'tenant-sa-dept',
      categoryId: 'tenant-sa-cat',
      subCategoryId: 'tenant-sa-sub',
    });
  });

  it('syncTemplates pulls the template prices but keeps the tenant’s own B2B prices and Partial Billing', async () => {
    prisma.labTest.findMany.mockResolvedValueOnce([
      {
        id: 'tenant-test',
        tenantId: TENANT,
        branchId: null,
        testName: 'CBC Test',
        clonedFromId: 'tpl-1',
        versionHistory: [],
      },
    ]);
    prisma.labTest.findFirst.mockResolvedValueOnce({
      ...template(),
      franchisePrice: 70,
      emergencyPrice: 90,
      franchisePriceB2b: 65,
      emergencyPriceB2b: 85,
      isAllowPartialBilling: true,
    });

    await service.syncTemplates(TENANT, 'actor-1', { masterDataId: 'md-1' });

    const [[{ data }]] = prisma.labTest.update.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(data).toMatchObject({ franchisePrice: 70, emergencyPrice: 90 });
    for (const key of [
      'franchisePriceB2b',
      'emergencyPriceB2b',
      'isAllowPartialBilling',
    ]) {
      expect(data).not.toHaveProperty(key);
    }
  });

  it('reports a classification clash as such, not as a test-name clash', () => {
    const clash = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { modelName: 'Department', target: ['tenant_id', 'short_name'] },
    });

    expect(internals().conflictReason(clash, 'CBC Test', 'CBC')).toContain(
      "Could not add this test's department",
    );
  });
});
