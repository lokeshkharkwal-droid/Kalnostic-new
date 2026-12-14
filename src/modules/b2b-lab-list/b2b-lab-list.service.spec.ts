import { B2bLabListService } from './b2b-lab-list.service';
import {
  B2bLabListAccessDeniedException,
  B2bLabListNotFoundException,
} from './exceptions/b2b-lab-list.exceptions';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import type { B2bLabListContext } from './entities/b2b-lab-list.entity';

/**
 * `B2bLabListService` — Finance › Lab List for B2B Referring Panel users. Covers
 * the session gate, the per-panel scope (only the assigned list is readable),
 * deleted panels/lists, and the explicit projection (no clinical snapshot or
 * internal ids leak to the external panel).
 */
describe('B2bLabListService', () => {
  const TENANT = 't-1';
  const BRANCH = 'b-1';
  const PANEL = 'rp-1';
  const TEST_LIST = 'tl-1';
  const PANEL_LIST = 'pl-1';
  const CTX: B2bLabListContext = {
    tenantId: TENANT,
    branchId: BRANCH,
    referralPanelId: PANEL,
  };

  const user = (over: Partial<JwtPayload> = {}): JwtPayload => ({
    person_id: 'person-1',
    tenant_id: TENANT,
    active_branch_id: BRANCH,
    active_branch_type: 'DIAGNOSTIC',
    active_profile_key: 'b2b_referring_panel',
    is_patient_context: false,
    profiles: [],
    is_patient: false,
    platform_mrn: null,
    referral_panel_id: PANEL,
    ...over,
  });

  const testRow = {
    id: 'blt-1',
    tenantId: TENANT,
    branchId: BRANCH,
    sourceLabTestId: 'src-1',
    listId: TEST_LIST,
    testName: 'CBC',
    testDisplayName: null,
    testCode: 'CBC01',
    aka: 'Haemogram',
    departmentName: 'Haematology',
    categoryName: 'Blood',
    subCategoryName: null,
    sampleSummary: 'EDTA',
    scheduleDays: ['MON'],
    priceMsrp: 500,
    priceMinimum: 300,
    priceMaximum: 600,
    priceOriginal: 450,
    franchisePrice: 350,
    listPrice: 400,
    commissionPrice: 50,
    tatMinValue: 2,
    tatMinUnit: 'HOURS',
    tatMaxValue: 4,
    tatMaxUnit: 'HOURS',
    configSnapshot: { samples: [], resultParams: [] },
  };

  const panelRow = {
    id: 'blp-1',
    tenantId: TENANT,
    branchId: BRANCH,
    listId: PANEL_LIST,
    panelName: 'Lipid Profile',
    panelCode: 'LIP01',
    departmentName: 'Biochemistry',
    categoryName: null,
    sampleSummary: 'Serum',
    applicableAgeGroup: 'ALL',
    applicableGender: 'ALL',
    priceMsrp: 900,
    priceMinimum: 700,
    priceMaximum: 1000,
    priceOriginal: 850,
    franchisePrice: 750,
    listPrice: 800,
    commissionPrice: null,
    tatMinValue: null,
    tatMinUnit: null,
    tatMaxValue: 24,
    tatMaxUnit: 'HOURS',
  };

  const build = (
    opts: {
      panel?: { id: string } | null;
      assignment?: {
        branchLabTestListId: string | null;
        branchLabPanelListId: string | null;
      } | null;
      liveList?: boolean;
    } = {},
  ) => {
    const panel = opts.panel === undefined ? { id: PANEL } : opts.panel;
    const assignment =
      opts.assignment === undefined
        ? { branchLabTestListId: TEST_LIST, branchLabPanelListId: PANEL_LIST }
        : opts.assignment;
    const liveList = opts.liveList ?? true;
    const listRow = (id: string) => ({
      id,
      name: id === TEST_LIST ? 'Corporate' : 'Corporate Panels',
      isDefault: false,
      priceType: 'CUSTOMIZED',
      copyPriceFrom: null,
      copyPercentage: null,
    });
    const listFind = jest.fn((args: { where: { id: string } }) =>
      Promise.resolve(liveList ? listRow(args.where.id) : null),
    );
    const prisma = {
      referralPanel: { findFirst: jest.fn().mockResolvedValue(panel) },
      branchLabTestList: { findFirst: listFind },
      branchLabPanelList: { findFirst: listFind },
      branchLabTest: {
        count: jest.fn().mockResolvedValue(7),
        findMany: jest.fn().mockResolvedValue([
          { id: 'blt-1', testName: 'Cholesterol', testDisplayName: null },
          { id: 'blt-2', testName: 'HDL', testDisplayName: 'HDL Chol.' },
        ]),
      },
      branchLabPanel: { count: jest.fn().mockResolvedValue(3) },
      branchLabPanelTest: {
        findMany: jest.fn().mockResolvedValue([
          { branchLabPanelId: 'blp-1', branchLabTestId: 'blt-2' },
          { branchLabPanelId: 'blp-1', branchLabTestId: 'blt-1' },
        ]),
      },
    };
    const listAssignment = {
      getAssignment: jest.fn().mockResolvedValue(assignment),
    };
    const branchLabTestService = {
      findAll: jest
        .fn()
        .mockResolvedValue({ data: [testRow], total: 1, page: 1, limit: 20 }),
    };
    const branchLabPanelService = {
      findAll: jest
        .fn()
        .mockResolvedValue({ data: [panelRow], total: 1, page: 1, limit: 20 }),
    };
    const service = new B2bLabListService(
      prisma as never,
      listAssignment as never,
      branchLabTestService as never,
      branchLabPanelService as never,
    );
    return {
      service,
      prisma,
      listAssignment,
      branchLabTestService,
      branchLabPanelService,
    };
  };

  describe('resolveContext', () => {
    it('returns the JWT scope for a B2B session', () => {
      const { service } = build();
      expect(service.resolveContext(TENANT, user())).toEqual(CTX);
    });

    it.each([
      ['business admin', { active_profile_key: 'business_admin' }],
      ['lab technician', { active_profile_key: 'lab_technician' }],
      ['B2B without a panel', { referral_panel_id: null }],
      ['B2B without a branch', { active_branch_id: null }],
    ])('refuses a %s session', (_label, over) => {
      const { service } = build();
      expect(() =>
        service.resolveContext(TENANT, user(over as Partial<JwtPayload>)),
      ).toThrow(B2bLabListAccessDeniedException);
    });
  });

  describe('findTestLists / findPanelLists', () => {
    it("returns the panel's assigned list with its orderable-row count", async () => {
      const { service, prisma, listAssignment } = build();
      await expect(service.findTestLists(CTX)).resolves.toEqual([
        expect.objectContaining({
          id: TEST_LIST,
          name: 'Corporate',
          itemCount: 7,
        }),
      ]);
      expect(listAssignment.getAssignment).toHaveBeenCalledWith(
        TENANT,
        BRANCH,
        'PANEL',
        PANEL,
      );
      expect(prisma.branchLabTest.count).toHaveBeenCalledWith({
        where: {
          tenantId: TENANT,
          branchId: BRANCH,
          listId: TEST_LIST,
          deletedAt: null,
          isActive: true,
          isDefault: true,
        },
      });
      await expect(service.findPanelLists(CTX)).resolves.toEqual([
        expect.objectContaining({ id: PANEL_LIST, itemCount: 3 }),
      ]);
    });

    it('looks the list up within the tenant + branch, never deleted', async () => {
      const { service, prisma } = build();
      await service.findTestLists(CTX);
      expect(prisma.branchLabTestList.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: TEST_LIST,
            tenantId: TENANT,
            branchId: BRANCH,
            deletedAt: null,
          },
        }),
      );
    });

    it('returns [] when nothing is assigned', async () => {
      const { service } = build({ assignment: null });
      await expect(service.findTestLists(CTX)).resolves.toEqual([]);
      await expect(service.findPanelLists(CTX)).resolves.toEqual([]);
    });

    it('returns [] for the kind that is not assigned', async () => {
      const { service } = build({
        assignment: {
          branchLabTestListId: TEST_LIST,
          branchLabPanelListId: null,
        },
      });
      await expect(service.findPanelLists(CTX)).resolves.toEqual([]);
      await expect(service.findTestLists(CTX)).resolves.toHaveLength(1);
    });

    it('hides a deleted list', async () => {
      const { service } = build({ liveList: false });
      await expect(service.findTestLists(CTX)).resolves.toEqual([]);
    });

    it('returns [] for a deleted panel without reading its assignment', async () => {
      const { service, listAssignment } = build({ panel: null });
      await expect(service.findTestLists(CTX)).resolves.toEqual([]);
      expect(listAssignment.getAssignment).not.toHaveBeenCalled();
    });
  });

  describe('findListTests', () => {
    it('reads the assigned list: active, default rows only, as a narrow projection', async () => {
      const { service, branchLabTestService } = build();
      const res = await service.findListTests(CTX, TEST_LIST, {
        page: 2,
        limit: 10,
        search: 'cb',
      });
      expect(branchLabTestService.findAll).toHaveBeenCalledWith(
        TENANT,
        BRANCH,
        {
          listId: TEST_LIST,
          status: 'ACTIVE',
          search: 'cb',
          page: 2,
          limit: 10,
        },
        { isDefaultOnly: true },
      );
      const row = res.data[0]!;
      expect(row).toEqual(
        expect.objectContaining({
          id: 'blt-1',
          testName: 'CBC',
          listPrice: 400,
          franchisePrice: 350,
          commissionPrice: 50,
        }),
      );
      for (const leaked of [
        'configSnapshot',
        'tenantId',
        'branchId',
        'sourceLabTestId',
        'listId',
      ]) {
        expect(row).not.toHaveProperty(leaked);
      }
      expect(res.total).toBe(1);
    });

    it("refuses another panel's list with 404 without reading rows", async () => {
      const { service, branchLabTestService } = build();
      await expect(
        service.findListTests(CTX, 'someone-elses-list', {}),
      ).rejects.toBeInstanceOf(B2bLabListNotFoundException);
      expect(branchLabTestService.findAll).not.toHaveBeenCalled();
    });

    it('refuses a list when nothing is assigned', async () => {
      const { service } = build({ assignment: null });
      await expect(
        service.findListTests(CTX, TEST_LIST, {}),
      ).rejects.toBeInstanceOf(B2bLabListNotFoundException);
    });

    it('refuses the assigned list once it is deleted', async () => {
      const { service } = build({ liveList: false });
      await expect(
        service.findListTests(CTX, TEST_LIST, {}),
      ).rejects.toBeInstanceOf(B2bLabListNotFoundException);
    });

    it('does not accept the panel list id on the test-list route', async () => {
      const { service } = build();
      await expect(
        service.findListTests(CTX, PANEL_LIST, {}),
      ).rejects.toBeInstanceOf(B2bLabListNotFoundException);
    });
  });

  describe('findListPanels', () => {
    it('adds member test names in panel order and drops internal fields', async () => {
      const { service, branchLabPanelService, prisma } = build();
      const res = await service.findListPanels(CTX, PANEL_LIST, {});
      expect(branchLabPanelService.findAll).toHaveBeenCalledWith(
        TENANT,
        BRANCH,
        expect.objectContaining({ listId: PANEL_LIST, status: 'ACTIVE' }),
        { isDefaultOnly: true },
      );
      expect(prisma.branchLabPanelTest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: TENANT,
            branchLabPanelId: { in: ['blp-1'] },
            deletedAt: null,
          },
        }),
      );
      const row = res.data[0]!;
      expect(row.memberTests).toEqual(['HDL Chol.', 'Cholesterol']);
      expect(row.listPrice).toBe(800);
      expect(row).not.toHaveProperty('tenantId');
      expect(row).not.toHaveProperty('listId');
    });

    it("refuses another panel's list with 404", async () => {
      const { service } = build();
      await expect(
        service.findListPanels(CTX, TEST_LIST, {}),
      ).rejects.toBeInstanceOf(B2bLabListNotFoundException);
    });
  });
});
