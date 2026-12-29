import { BranchLabTestService } from './branch-lab-test.service';

/** Walk-in (default) list pricing config. */
const WALK_IN = {
  isDefault: true,
  priceType: 'CUSTOMIZED',
  copyPriceFrom: 'MSRP',
  copyPercentage: null,
};
const CUSTOM_LIST = {
  isDefault: false,
  priceType: 'CUSTOMIZED',
  copyPriceFrom: 'MSRP',
  copyPercentage: null,
};

function build(
  rows: Record<string, unknown>[],
  source: Record<string, unknown>,
) {
  const updates: { id: string; data: Record<string, unknown> }[] = [];
  const tx = {
    branchLabTest: {
      update: jest.fn(({ where, data }) => {
        updates.push({ id: where.id, data });
        return Promise.resolve();
      }),
    },
  };
  const prisma = {
    branchLabTest: { findMany: jest.fn().mockResolvedValue(rows) },
    withTenant: jest.fn((_t, fn) => fn(tx)),
  };
  const labTestService = {
    findById: jest
      .fn()
      .mockResolvedValue({ samples: [], resultParams: [], ...source }),
    registerBranchListRefresher: jest.fn(),
  };
  const svc = new BranchLabTestService(
    prisma as never,
    {} as never,
    labTestService as never,
    {} as never,
  );
  return { svc, updates, labTestService };
}

const prev = {
  id: 'bmd1',
  priceMsrp: 100,
  isActive: true,
  tatMinValue: 1,
  tatMinUnit: 'HOURS',
  tatMaxValue: 2,
  tatMaxUnit: 'HOURS',
};
const params = (prevCopy = prev) => ({
  tenantId: 't',
  branchId: 'b',
  branchMasterDataId: 'md',
  branchTestId: 'bmd1',
  prevCopy: prevCopy as never,
  actorId: 'u',
});

describe('BranchLabTestService.refreshListCopiesFromBranchTest', () => {
  it('registers itself with LabTestService on init', () => {
    const { svc, labTestService } = build([], prev);
    svc.onModuleInit();
    expect(labTestService.registerBranchListRefresher).toHaveBeenCalled();
  });

  it('updates every list row incl. duplicates; Walk-in price follows MSRP, CUSTOMIZED price kept', async () => {
    const source = { ...prev, testName: 'New', priceMsrp: 150 };
    const rows = [
      { ...prev, id: 'a', listPrice: 100, list: WALK_IN, isDuplicate: false },
      { ...prev, id: 'b', listPrice: 100, list: WALK_IN, isDuplicate: true },
      {
        ...prev,
        id: 'c',
        listPrice: 90,
        list: CUSTOM_LIST,
        isDuplicate: false,
      },
    ];
    const { svc, updates } = build(rows, source);
    expect(await svc.refreshListCopiesFromBranchTest(params())).toBe(3);
    expect(updates.map((u) => u.id)).toEqual(['a', 'b', 'c']);
    expect(updates[0]!.data).toMatchObject({ testName: 'New', listPrice: 150 });
    expect(updates[1]!.data).toMatchObject({ testName: 'New', listPrice: 150 });
    expect(updates[2]!.data).toMatchObject({ testName: 'New' });
    expect(updates[2]!.data).not.toHaveProperty('listPrice');
  });

  it('keeps a customised Walk-in price and branch-editable fields', async () => {
    const source = {
      ...prev,
      testName: 'New',
      priceMsrp: 150,
      emergencyPrice: 999,
    };
    const rows = [
      { ...prev, id: 'a', listPrice: 120, list: WALK_IN, isDuplicate: false },
    ];
    const { svc, updates } = build(rows, source);
    await svc.refreshListCopiesFromBranchTest(params());
    expect(updates[0]!.data).not.toHaveProperty('listPrice');
    expect(updates[0]!.data).not.toHaveProperty('emergencyPrice');
  });

  it('franchisee prices always follow Business Admin; Emergency – B2B, discount and partial billing stay with the branch', async () => {
    const source = {
      ...prev,
      franchisePrice: 70,
      franchisePriceB2b: 60,
      emergencyPriceB2b: 999,
      isAllowDiscounts: false,
      isAllowPartialBilling: true,
    };
    const rows = [
      { ...prev, id: 'a', listPrice: 100, list: WALK_IN, isDuplicate: false },
    ];
    const { svc, updates } = build(rows, source);
    await svc.refreshListCopiesFromBranchTest(params());
    expect(updates[0]!.data).toMatchObject({
      franchisePrice: 70,
      franchisePriceB2b: 60,
    });
    for (const key of [
      'emergencyPriceB2b',
      'isAllowDiscounts',
      'isAllowPartialBilling',
    ]) {
      expect(updates[0]!.data).not.toHaveProperty(key);
    }
  });

  it('applies isActive only when Business Admin changed it; inherits uncustomised TAT only', async () => {
    const source = { ...prev, isActive: false, tatMaxValue: 5 };
    const rows = [
      { ...prev, id: 'a', listPrice: 100, list: WALK_IN },
      { ...prev, tatMaxValue: 9, id: 'b', listPrice: 100, list: WALK_IN },
    ];
    const { svc, updates } = build(rows, source);
    await svc.refreshListCopiesFromBranchTest(params());
    expect(updates[0]!.data).toMatchObject({ isActive: false, tatMaxValue: 5 });
    expect(updates[1]!.data).toMatchObject({ isActive: false });
    expect(updates[1]!.data).not.toHaveProperty('tatMaxValue');

    const same = build(rows, { ...prev, testName: 'X' });
    await same.svc.refreshListCopiesFromBranchTest(params());
    expect(same.updates[0]!.data).not.toHaveProperty('isActive');
  });

  it('returns 0 when the branch has no list rows', async () => {
    const { svc } = build([], prev);
    expect(await svc.refreshListCopiesFromBranchTest(params())).toBe(0);
  });
});
