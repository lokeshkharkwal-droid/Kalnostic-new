import { LabTest } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MasterDataService } from '../master-data/master-data.service';
import { LabTestListView } from './entities/lab-test.entity';
import { LabTestService } from './lab-test.service';
import { sampleMasterStub } from '../sample-master/sample-master.stub';

/**
 * The Master Data listing's Default tab can show any Basic Details column the
 * user stars in Customize Fields — AKA included. The DEFAULT view rows used to
 * omit `aka`, so that column printed "—" for every test even when an AKA was
 * stored. DEFAULT rows now carry `aka` exactly as stored (the same value the
 * BASIC_DETAILS view returns), null when unset.
 */
describe('LabTestService list views — DEFAULT carries aka', () => {
  const prisma = {
    department: { findMany: jest.fn() },
    category: { findMany: jest.fn() },
    subCategory: { findMany: jest.fn() },
    labTestSample: { findMany: jest.fn() },
    labTestResultParam: { groupBy: jest.fn() },
  };
  const service = new LabTestService(
    prisma as unknown as PrismaService,
    {} as MasterDataService,
    {} as never,
    {} as never,
    {} as never,
    sampleMasterStub(),
  );
  const project = (view: LabTestListView, tests: LabTest[]) =>
    (
      service as unknown as {
        projectListRows: (
          v: LabTestListView,
          tenantId: string,
          tests: LabTest[],
        ) => Promise<Array<Record<string, unknown>>>;
      }
    ).projectListRows(view, 't1', tests);

  const test = (id: string, aka: string | null): LabTest =>
    ({
      id,
      testName: `Test ${id}`,
      testCode: id.toUpperCase(),
      aka,
      departmentId: null,
      categoryId: null,
      subCategoryId: null,
      priceMsrp: 100,
      tatMaxValue: null,
      tatMaxUnit: null,
      isActive: true,
    }) as unknown as LabTest;

  const tests = [
    test('single', 'RF3'),
    test('multi', 'Full Blood Count, Haemogram, FBC'),
    test('none', null),
    test('blank', ''),
  ];

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.department.findMany.mockResolvedValue([]);
    prisma.category.findMany.mockResolvedValue([]);
    prisma.subCategory.findMany.mockResolvedValue([]);
    prisma.labTestSample.findMany.mockResolvedValue([]);
    prisma.labTestResultParam.groupBy.mockResolvedValue([]);
  });

  it('returns each test’s stored aka unchanged (single, several names, null, blank)', async () => {
    const rows = await project(LabTestListView.DEFAULT, tests);
    expect(rows.map((r) => [r.id, r.aka])).toEqual([
      ['single', 'RF3'],
      ['multi', 'Full Blood Count, Haemogram, FBC'],
      ['none', null],
      ['blank', ''],
    ]);
  });

  it('matches the BASIC_DETAILS view’s aka for the same tests', async () => {
    const defaults = await project(LabTestListView.DEFAULT, tests);
    const basics = await project(LabTestListView.BASIC_DETAILS, tests);
    expect(defaults.map((r) => r.aka)).toEqual(basics.map((r) => r.aka));
  });

  it('keeps the existing DEFAULT columns alongside aka', async () => {
    const rows = await project(LabTestListView.DEFAULT, tests.slice(0, 1));
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      [
        'id',
        'testName',
        'testCode',
        'aka',
        'departmentName',
        'priceMsrp',
        'tatMaxValue',
        'tatMaxUnit',
        'defaultSample',
        'parametersCount',
        'isActive',
      ].sort(),
    );
  });
});
