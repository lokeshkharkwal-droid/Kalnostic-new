import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LabReportService } from './lab-report.service';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import type { WorklistBranchScope } from './access/worklist-branch-scope';
import type { MemberEntryMatches } from './utils/member-test-match.util';
import { labTestIdsInClassification } from '../../common/utils/classification-test-ids.util';
import { splitOrdersByOrderStatus } from '../../common/utils/order-overall-status.util';
import {
  externalCenterWhere,
  internalCenterWhere,
  outsourceCenterWhere,
  reportDateWhere,
} from './utils/worklist-report-filters.util';

jest.mock('../../common/utils/classification-test-ids.util', () => ({
  labTestIdsInClassification: jest.fn(),
}));
jest.mock('../../common/utils/order-overall-status.util', () => ({
  splitOrdersByOrderStatus: jest.fn(),
}));

const SINGLE_BRANCH: WorklistBranchScope = {
  rules: [{ branchId: 'b1', statuses: 'ALL' }],
};

const UUID = '3f1c2b7e-8a4d-4c1e-9f6a-2b7d5e8a1c34';

/**
 * Technician -> Reporting: the Category, Sub-category, Internal / External Ref. Center, Outsource Center and Order
 * Status filters. Category / Sub-category and Order Status need a lookup first (resolved once per request into the
 * `MemberEntryMatches` the list, the counts and the TAT summary all share); the three center filters are rules on
 * the report's samples (see `worklist-report-filters.util`). The rules are the Accession lists' own.
 */
describe('LabReportService — worklist: Category, Sub-category, Ref. / Outsource Center and Order Status filters', () => {
  const deps = Array(11).fill(undefined) as unknown[];
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const fakePrisma = { withTenant: jest.fn() };
  (service as unknown as { prisma: unknown }).prisma = fakePrisma;

  const build = (
    filters: Partial<ListLabReportsDto>,
    members?: Partial<MemberEntryMatches>,
  ) =>
    (
      service as unknown as {
        buildListWhere: (
          tenantId: string,
          scope: WorklistBranchScope,
          f: ListLabReportsDto,
          scopeIds: string[],
          m?: MemberEntryMatches,
        ) => Prisma.LabReportWhereInput;
      }
    ).buildListWhere(
      't1',
      SINGLE_BRANCH,
      filters,
      [],
      members ? { search: [], testFilter: [], ...members } : undefined,
    );
  const resolve = (filters: Partial<ListLabReportsDto>) =>
    (
      service as unknown as {
        resolveMemberEntryMatches: (
          tenantId: string,
          scope: WorklistBranchScope,
          f: ListLabReportsDto,
        ) => Promise<MemberEntryMatches>;
      }
    ).resolveMemberEntryMatches('t1', SINGLE_BRANCH, filters);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('the where clause', () => {
    it('without these filters nothing is added', () => {
      const w = build({});
      expect(w.labTestId).toBeUndefined();
      expect(w.orderItem?.order).toBeUndefined();
    });

    it('Category / Sub-category: the report’s own test must be one of the tests in that classification', () => {
      const w = build(
        { categoryId: UUID },
        { classificationLabTestIds: ['t1', 't2'] },
      );
      expect(w.labTestId).toEqual({ in: ['t1', 't2'] });
    });

    it('a classification with no test matches no report (an empty list, never "no filter")', () => {
      const w = build(
        { subCategoryId: UUID },
        { classificationLabTestIds: [] },
      );
      expect(w.labTestId).toEqual({ in: [] });
    });

    it('Internal / External Ref. Center and Outsource Center are rules on the report’s samples (ANDed, not on the order)', () => {
      const w = build(
        {
          internalCenterId: 'cc1',
          externalCenterName: 'PathKind',
          outsourceCenterId: 'oc1',
        },
        { externalPartnerNames: ['PathKind'] },
      );
      expect(w.orderItem?.order).toBeUndefined();
      expect(w.AND).toEqual(
        expect.arrayContaining([
          internalCenterWhere('cc1'),
          externalCenterWhere(['PathKind']),
          outsourceCenterWhere('oc1'),
        ]),
      );
    });

    it('a blank External Ref. Center is no filter (nothing is resolved for it)', () => {
      const w = build({ externalCenterName: '   ' });
      expect(JSON.stringify(w.AND ?? [])).not.toContain('EXTERNAL');
    });

    it('a partner no transfer carries matches no report (an empty name list, never "any partner")', () => {
      const w = build(
        { externalCenterName: 'Nobody' },
        { externalPartnerNames: [] },
      );
      expect(JSON.stringify(w.AND)).toContain(
        '"externalPartnerName":{"in":[]}',
      );
    });

    it('the date rule reads days on the lab clock (the scope carries the time zone)', () => {
      const w = (
        service as unknown as {
          buildListWhere: (
            t: string,
            s: WorklistBranchScope,
            f: ListLabReportsDto,
            ids: string[],
          ) => Prisma.LabReportWhereInput;
        }
      ).buildListWhere(
        't1',
        { ...SINGLE_BRANCH, timeZone: 'Asia/Kolkata' },
        { dateFrom: '2026-12-08', dateTo: '2026-12-08' },
        [],
      );
      expect(w.AND).toEqual(
        expect.arrayContaining([
          reportDateWhere('2026-12-08', '2026-12-08', 'Asia/Kolkata'),
        ]),
      );
    });

    it('Order Status: the order must be one of those with that overall status', () => {
      const w = build(
        { orderStatus: 'COMPLETED' },
        { orderStatusOrderIds: ['o1'] },
      );
      expect(w.orderItem?.order).toEqual({ id: { in: ['o1'] } });
    });

    it('an order status nobody has matches no report', () => {
      const w = build(
        { orderStatus: 'PUBLISHED' },
        { orderStatusOrderIds: [] },
      );
      expect(w.orderItem?.order).toEqual({ id: { in: [] } });
    });

    it('Order Status with a long list: the order must not be one of the other candidate orders', () => {
      const w = build(
        { orderStatus: 'PENDING' },
        { orderStatusExcludedOrderIds: ['o9'] },
      );
      expect(w.orderItem?.order).toEqual({ id: { notIn: ['o9'] } });
    });

    it('they combine with the existing filters (date, Ref Panel) instead of replacing them', () => {
      const w = build(
        {
          dateFrom: '2026-12-01',
          dateTo: '2026-12-08',
          referralPanelId: 'p1',
          internalCenterId: 'cc1',
        },
        { orderStatusOrderIds: ['o1'] },
      );
      const order = w.orderItem?.order as Prisma.OrderWhereInput;
      expect(order.referralPanelId).toBe('p1');
      expect(order.id).toEqual({ in: ['o1'] });
      expect(w.AND).toEqual(
        expect.arrayContaining([
          reportDateWhere('2026-12-01', '2026-12-08'),
          internalCenterWhere('cc1'),
        ]),
      );
    });

    it('the branch scope is kept', () => {
      const w = build(
        { categoryId: UUID },
        { classificationLabTestIds: ['t1'] },
      );
      expect(w.branchId).toBe('b1');
    });
  });

  describe('the lookups (one per request, only when asked for)', () => {
    it('without these filters no lookup runs and the shared "no matches" value is returned', async () => {
      const m = await resolve({});
      expect(labTestIdsInClassification).not.toHaveBeenCalled();
      expect(splitOrdersByOrderStatus).not.toHaveBeenCalled();
      expect(m.classificationLabTestIds).toBeUndefined();
      expect(m.orderStatusOrderIds).toBeUndefined();
    });

    it('Category and Sub-category ask for the tests in the classification, by the Accession rule', async () => {
      (labTestIdsInClassification as jest.Mock).mockResolvedValue(['t1']);
      const m = await resolve({ categoryId: 'c1', subCategoryId: 's1' });
      expect(labTestIdsInClassification).toHaveBeenCalledWith(
        fakePrisma,
        't1',
        'c1',
        's1',
      );
      expect(m.classificationLabTestIds).toEqual(['t1']);
    });

    it('Order Status looks only at orders with a report in the caller’s branches, narrowed by the worklist date rule', async () => {
      (splitOrdersByOrderStatus as jest.Mock).mockResolvedValue({
        matching: ['o1', 'o2'],
        other: ['o3'],
      });
      const m = await resolve({
        orderStatus: 'PENDING',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-08',
      });
      expect(m.orderStatusOrderIds).toEqual(['o1', 'o2']);
      expect(m.orderStatusExcludedOrderIds).toBeUndefined();
      const [, tenant, orderScope, status] = (
        splitOrdersByOrderStatus as jest.Mock
      ).mock.calls[0] as [unknown, string, Prisma.OrderWhereInput, string];
      expect(tenant).toBe('t1');
      expect(status).toBe('PENDING');
      expect(orderScope.orderDate).toBeUndefined();
      expect(orderScope.items).toEqual({
        some: {
          deletedAt: null,
          labReports: {
            some: {
              AND: [
                { tenantId: 't1', deletedAt: null, branchId: 'b1' },
                reportDateWhere('2026-12-01', '2026-12-08'),
              ],
            },
          },
        },
      });
    });

    it('with no date range the reports are not narrowed by date', async () => {
      (splitOrdersByOrderStatus as jest.Mock).mockResolvedValue({
        matching: [],
        other: [],
      });
      await resolve({ orderStatus: 'APPROVED' });
      const call = (splitOrdersByOrderStatus as jest.Mock).mock.calls[0] as [
        unknown,
        string,
        Prisma.OrderWhereInput,
        string,
      ];
      expect(call[2].items).toEqual({
        some: {
          deletedAt: null,
          labReports: {
            some: { tenantId: 't1', deletedAt: null, branchId: 'b1' },
          },
        },
      });
    });

    it('Order Status: more matching orders than a list can carry -> the other (smaller) half is sent as "none of"', async () => {
      const many = Array.from({ length: 30001 }, (_, i) => `m${i}`);
      (splitOrdersByOrderStatus as jest.Mock).mockResolvedValue({
        matching: many,
        other: ['o1', 'o2'],
      });
      const m = await resolve({ orderStatus: 'PENDING' });
      expect(m.orderStatusOrderIds).toBeUndefined();
      expect(m.orderStatusExcludedOrderIds).toEqual(['o1', 'o2']);
    });

    it('Order Status: both halves too long -> a clear 400 asking for a shorter range, never a 500', async () => {
      const many = Array.from({ length: 30001 }, (_, i) => `m${i}`);
      (splitOrdersByOrderStatus as jest.Mock).mockResolvedValue({
        matching: many,
        other: many,
      });
      await expect(resolve({ orderStatus: 'PENDING' })).rejects.toMatchObject({
        status: 400,
      });
    });

    it('External Ref. Center resolves to the names AS STORED (any case / edge spaces / accent form), exact afterwards', async () => {
      const groupBy = jest
        .fn()
        .mockResolvedValue([
          { externalPartnerName: '  City_Lab ' },
          { externalPartnerName: 'CITY_LAB' },
          { externalPartnerName: 'CityXLab' },
          { externalPartnerName: null },
        ]);
      (service as unknown as { prisma: unknown }).prisma = {
        sampleTransfer: { groupBy },
        withTenant: fakePrisma.withTenant,
      };
      const m = await resolve({ externalCenterName: ' city_lab ' });
      expect(m.externalPartnerNames).toEqual(['  City_Lab ', 'CITY_LAB']);
      expect(groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenantId: 't1',
            deletedAt: null,
            kind: 'EXTERNAL',
          }) as unknown,
        }),
      );
      (service as unknown as { prisma: unknown }).prisma = fakePrisma;
    });

    it('the lookups sit next to the panel-member lookups (a name search and the filters can be used together)', async () => {
      (labTestIdsInClassification as jest.Mock).mockResolvedValue(['t1']);
      fakePrisma.withTenant.mockReset();
      const prismaWithReports = {
        labReport: { findMany: jest.fn().mockResolvedValue([]) },
        branchLabTest: { findMany: jest.fn().mockResolvedValue([]) },
      };
      (service as unknown as { prisma: unknown }).prisma = Object.assign(
        prismaWithReports,
        fakePrisma,
      );
      const m = await resolve({ search: 'lipid', categoryId: 'c1' });
      expect(m.classificationLabTestIds).toEqual(['t1']);
      expect(m.search).toEqual([]);
      (service as unknown as { prisma: unknown }).prisma = fakePrisma;
    });
  });

  describe('the query params', () => {
    const check = async (plain: Record<string, unknown>) =>
      validate(plainToInstance(ListLabReportsDto, plain));

    it('accept ids, a partner name and the five order statuses', async () => {
      expect(
        await check({
          categoryId: UUID,
          subCategoryId: UUID,
          internalCenterId: UUID,
          outsourceCenterId: UUID,
          externalCenterName: 'PathKind - Gurugram',
          orderStatus: 'PARTIALLY_COMPLETED',
        }),
      ).toHaveLength(0);
      for (const s of ['PENDING', 'COMPLETED', 'APPROVED', 'PUBLISHED']) {
        expect(await check({ orderStatus: s })).toHaveLength(0);
      }
    });

    it('refuse a non-id, a too-long partner name and an unknown order status', async () => {
      const errors = await check({
        categoryId: 'nope',
        subCategoryId: 'nope',
        internalCenterId: 'nope',
        outsourceCenterId: 'nope',
        externalCenterName: 'x'.repeat(256),
        orderStatus: 'DONE',
      });
      expect(errors.map((e) => e.property).sort()).toEqual([
        'categoryId',
        'externalCenterName',
        'internalCenterId',
        'orderStatus',
        'outsourceCenterId',
        'subCategoryId',
      ]);
    });
  });

  describe('the External Ref. Center options (distinct partner names in use)', () => {
    const optionsOf = async (
      groups: { externalPartnerName: string | null }[],
      query: { search?: string; page?: number; limit?: number } = {},
    ) => {
      const groupBy = jest.fn().mockResolvedValue(groups);
      (service as unknown as { prisma: unknown }).prisma = {
        sampleTransfer: { groupBy },
      };
      const result = await service.getExternalCenterOptions('t1', query);
      (service as unknown as { prisma: unknown }).prisma = fakePrisma;
      return { result, groupBy };
    };

    it('lists each name once; the id is the name the filter takes', async () => {
      const { result } = await optionsOf([
        { externalPartnerName: 'Pathkind - Gurgaon' },
        { externalPartnerName: 'PathKind - Gurugram' },
      ]);
      expect(result.data).toEqual([
        { id: 'Pathkind - Gurgaon', name: 'Pathkind - Gurgaon' },
        { id: 'PathKind - Gurugram', name: 'PathKind - Gurugram' },
      ]);
      expect(result.total).toBe(2);
    });

    it('names that differ only in case or spaces are one option (the filter ignores case)', async () => {
      const { result } = await optionsOf([
        { externalPartnerName: 'Pathkind' },
        { externalPartnerName: ' pathkind ' },
        { externalPartnerName: '   ' },
        { externalPartnerName: null },
      ]);
      expect(result.data.map((o) => o.name)).toEqual(['Pathkind']);
    });

    it('looks only at live EXTERNAL transfers of the tenant, and searches as typed', async () => {
      const { groupBy } = await optionsOf([], { search: '50%_' });
      expect(groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['externalPartnerName'],
          where: {
            tenantId: 't1',
            deletedAt: null,
            kind: 'EXTERNAL',
            externalPartnerName: {
              not: null,
              contains: '50\\%\\_',
              mode: 'insensitive',
            },
          },
        }),
      );
    });

    it('pages the result', async () => {
      const groups = ['A', 'B', 'C'].map((n) => ({ externalPartnerName: n }));
      const { result } = await optionsOf(groups, { page: 2, limit: 2 });
      expect(result.data.map((o) => o.name)).toEqual(['C']);
      expect(result.total).toBe(3);
    });
  });
});
