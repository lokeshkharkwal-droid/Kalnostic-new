import {
  DiscountMode,
  LabReportStatus,
  OrderStatus,
  SampleStatus,
} from '@prisma/client';
import { OrderPriceSyncService } from './order-price-sync.service';
import { tenantContext } from '../../prisma/tenant-context';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { SettlementPartyType } from '@prisma/client';
import { OrderReferralSettlementLockedException } from './exceptions/order.exceptions';
import {
  changedReferralFields,
  REFERRAL_FIELD_LABEL,
  SETTLEMENT_PARTY_OF_FIELD,
  settlementsHoldingOrderPayments,
} from './utils/settlement-lock.util';
import { PriceSyncDecision } from './dto/price-sync.dto';

// The bill-status rollup reads many tables; it is covered by its own specs.
jest.mock('./utils/bill-status', () => ({
  recomputeBillStatusInTx: jest.fn().mockResolvedValue(undefined),
}));

/** `expect.objectContaining` typed as `unknown`, so it nests inside other matchers. */
const objMatching = (o: Record<string, unknown>): unknown =>
  expect.objectContaining(o);

const TENANT = 't1';
const ORDER = 'o1';

/** An order on panel ABC, priced from the old Walk-in list (a panel change was saved, prices not synced). */
function makeOrder(over: Record<string, unknown> = {}) {
  return {
    id: ORDER,
    orderCode: 'ORD-1',
    branchId: 'b1',
    status: OrderStatus.ORDER,
    isEmergencyPricing: false,
    isBillGenerated: true,
    cancellationCharge: 0,
    referralPanelId: 'p-abc',
    referredByDoctorId: null,
    internalReferralId: null,
    externalReferralId: null,
    ptCategoryId: null,
    branchLabTestListId: 'list-abc',
    branchLabPanelListId: 'plist-abc',
    appointment: null,
    items: [
      {
        id: 'i1',
        branchLabTestId: 't-old-1',
        branchLabPanelId: null,
        direct: null,
        unitPrice: 1000,
        discount: 0,
        discountMode: null,
        discountValue: null,
        rateListId: null,
        priceReviewedListId: null,
        branchLabTest: {
          listId: 'list-walkin',
          sourceLabTestId: 'src-1',
          testName: 'Vitamin D',
          testCode: 'VD',
        },
        branchLabPanel: null,
      },
      {
        id: 'i2',
        branchLabTestId: 't-old-2',
        branchLabPanelId: null,
        direct: null,
        unitPrice: 1000,
        discount: 0,
        discountMode: null,
        discountValue: null,
        rateListId: null,
        priceReviewedListId: null,
        branchLabTest: {
          listId: 'list-walkin',
          sourceLabTestId: 'src-2',
          testName: 'DHEA',
          testCode: 'DH',
        },
        branchLabPanel: null,
      },
    ],
    payments: [
      {
        id: 'pay1',
        entryType: 'PAYMENT',
        paidAmount: 0,
        refundAmount: 0,
        refundCharge: 0,
        totalAmount: 2000,
        orderDiscount: 0,
        orderDiscountMode: null,
        orderDiscountValue: null,
        netDiscount: 0,
        netAmount: 2000,
        payableAmount: 2000,
        remainingBalance: 2000,
        tdsDeduction: 0,
      },
    ],
    ...over,
  };
}

type Fn = jest.Mock;

/** The Prisma delegates the service touches, as plain mocks. */
interface MockPrisma {
  order: { findFirst: Fn; findUnique: Fn; update: Fn };
  branchLabTest: { findMany: Fn };
  branchLabPanel: { findMany: Fn };
  branchLabTestList: { findFirst: Fn };
  branchLabPanelList: { findFirst: Fn };
  labReport: { findMany: Fn };
  orderSampleTest: { findMany: Fn };
  settlementSourcePayment: { findMany: Fn };
  referralPanel: { findFirst: Fn };
  orderItem: { update: Fn; updateMany: Fn };
  paymentDetails: { update: Fn; aggregate: Fn };
  $queryRaw: Fn;
  withTenant: Fn;
}

/** One `orderItem.update` call: `[{ where, data }]`. */
type UpdateCall = [{ where: { id: string }; data: Record<string, unknown> }];

interface Setup {
  order?: ReturnType<typeof makeOrder>;
  clientType?: string;
  reports?: unknown[];
  sampleLinks?: unknown[];
  settlements?: unknown[];
  newRows?: unknown[];
  /** What the referral-list resolver returns (default: the ABC lists). */
  resolved?: { testList: string | null; panelList: string | null };
}

function build(setup: Setup = {}) {
  const order = setup.order ?? makeOrder();
  /* `inTx` is true while the service is inside `prisma.withTenant`. Under enforced RLS a
     service that uses its OWN connection there sees no rows (the Prisma extension stops
     opening a tenant transaction inside withTenant), so such calls are recorded here. */
  const state = { inTx: false };
  const ownConnectionCalls: { fn: string; inTx: boolean }[] = [];
  const prisma: MockPrisma = {
    order: {
      findFirst: jest.fn().mockResolvedValue(order),
      findUnique: jest.fn().mockResolvedValue({ cancellationCharge: 0 }),
      update: jest.fn().mockResolvedValue({}),
    },
    branchLabTest: {
      findMany: jest.fn().mockResolvedValue(
        setup.newRows ?? [
          {
            id: 't-new-1',
            listId: 'list-abc',
            sourceLabTestId: 'src-1',
            listPrice: 800,
            emergencyPrice: 0,
            isActive: true,
            isDefault: true,
          },
        ],
      ),
    },
    branchLabPanel: { findMany: jest.fn().mockResolvedValue([]) },
    branchLabTestList: {
      findFirst: jest.fn().mockResolvedValue({ name: 'ABC list' }),
    },
    branchLabPanelList: {
      findFirst: jest.fn().mockResolvedValue({ name: 'ABC panels' }),
    },
    labReport: { findMany: jest.fn().mockResolvedValue(setup.reports ?? []) },
    orderSampleTest: {
      findMany: jest.fn().mockResolvedValue(setup.sampleLinks ?? []),
    },
    settlementSourcePayment: {
      findMany: jest.fn().mockResolvedValue(setup.settlements ?? []),
    },
    referralPanel: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ clientType: setup.clientType ?? 'POSTPAID' }),
    },
    orderItem: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    paymentDetails: {
      update: jest.fn().mockResolvedValue({}),
      aggregate: jest.fn().mockResolvedValue({
        _sum: {
          paidAmount: 0,
          netAmount: 1800,
          refundAmount: 0,
          refundCharge: 0,
        },
      }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
    withTenant: jest.fn(async (_t: string, fn: (tx: unknown) => unknown) => {
      state.inTx = true;
      try {
        return await fn(prisma);
      } finally {
        state.inTx = false;
      }
    }),
  };
  const orderService = {
    findById: jest.fn().mockResolvedValue({ id: ORDER }),
    assertNotInvoiced: jest.fn().mockResolvedValue(undefined),
    assertDiscountAndTdsRules: jest.fn(),
  };
  const referralLists = {
    resolve: jest.fn().mockImplementation(() => {
      ownConnectionCalls.push({ fn: 'resolve', inTx: state.inTx });
      return Promise.resolve({
        branchLabTestListId: setup.resolved
          ? setup.resolved.testList
          : 'list-abc',
        branchLabPanelListId: setup.resolved
          ? setup.resolved.panelList
          : 'plist-abc',
        source: 'PANEL',
      });
    }),
  };
  const orderSamples = {
    reconcileForOrderInTx: jest.fn().mockResolvedValue(undefined),
  };
  const registrationSettings = {
    getForBranch: jest.fn().mockImplementation(() => {
      ownConnectionCalls.push({ fn: 'getForBranch', inTx: state.inTx });
      return Promise.resolve({});
    }),
  };
  const orderAuditTrail = {
    snapshot: jest.fn().mockResolvedValue({ orderCode: 'ORD-1' }),
    recordDiffInTx: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new OrderPriceSyncService(
    prisma as never,
    orderService as never,
    referralLists as never,
    orderSamples as never,
    registrationSettings as never,
    orderAuditTrail as never,
  );
  return {
    svc,
    prisma,
    orderService,
    orderSamples,
    orderAuditTrail,
    referralLists,
    registrationSettings,
    ownConnectionCalls,
  };
}

const actor = { personId: 'u1' };

describe('OrderPriceSyncService.preview', () => {
  it('re-prices a test the new list carries and flags the rest as off-list', async () => {
    const { svc } = build();
    const p = await svc.preview(TENANT, ORDER, {});
    const i1 = p.lines.find((l) => l.orderItemId === 'i1')!;
    const i2 = p.lines.find((l) => l.orderItemId === 'i2')!;
    expect(i1).toMatchObject({
      status: 'REPRICED',
      oldPrice: 1000,
      newPrice: 800,
    });
    expect(i2).toMatchObject({
      status: 'OFF_LIST',
      canDelete: true,
      decision: 'CONTINUE',
    });
    expect(p.offListCount).toBe(1);
    expect(p.pricesSynced).toBe(false);
    expect(p.targetLists.testListName).toBe('ABC list');
    // Off-list test continues at its old price by default: 800 + 1000.
    expect(p.totals.current.net).toBe(2000);
    expect(p.totals.afterSync.net).toBe(1800);
  });

  it('shows the totals as if the chosen tests were deleted', async () => {
    const { svc } = build();
    const p = await svc.preview(TENANT, ORDER, {
      decisions: [{ orderItemId: 'i2', decision: PriceSyncDecision.DELETE }],
    });
    expect(p.totals.afterSync.gross).toBe(800);
    expect(p.totals.afterSync.net).toBe(800);
  });

  it('disables Delete for a test whose sample the lab has accepted, and says why', async () => {
    const { svc } = build({
      sampleLinks: [
        { orderItemId: 'i2', sample: { status: SampleStatus.ACCEPTED } },
      ],
    });
    const p = await svc.preview(TENANT, ORDER, {});
    const i2 = p.lines.find((l) => l.orderItemId === 'i2')!;
    expect(i2.canDelete).toBe(false);
    expect(i2.deleteBlockReason).toBe('SAMPLE_ACCEPTED');
    expect(i2.deleteBlockMessage).toMatch(/Sample accepted/);
  });

  it('reports a blocker when Delete is chosen for a test that cannot be deleted', async () => {
    const { svc } = build({
      reports: [
        {
          orderItemId: 'i2',
          status: LabReportStatus.APPROVED,
          lastReleasedVersionId: null,
        },
      ],
    });
    const p = await svc.preview(TENANT, ORDER, {
      decisions: [{ orderItemId: 'i2', decision: PriceSyncDecision.DELETE }],
    });
    expect(p.blockers.map((b) => b.code)).toContain(
      'ORDER_PRICE_SYNC_DELETE_NOT_ALLOWED',
    );
  });

  it('blocks while a payment of the order is in a pending or approved settlement', async () => {
    const { svc } = build({ settlements: [{ settlementId: 's1' }] });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.blockers.map((b) => b.code)).toContain(
      'ORDER_PRICE_SYNC_SETTLEMENT_LOCKED',
    );
  });

  it('warns that a Prepaid panel deducts no wallet', async () => {
    const { svc } = build({ clientType: 'PREPAID' });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.payer.type).toBe('PREPAID');
    expect(p.warnings.map((w) => w.code)).toContain('PREPAID_PANEL');
  });

  it('tells the user the patient payment is refundable under a Credit panel', async () => {
    const order = makeOrder();
    order.payments[0]!.paidAmount = 500;
    const { svc } = build({ order });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.payer).toEqual({ type: 'CREDIT', patientPaid: 500 });
    expect(p.warnings.map((w) => w.code)).toContain(
      'PATIENT_PAID_ON_CREDIT_PANEL',
    );
    // The wording must not claim all the money is the patient's: it says what the order holds.
    const warning = p.warnings.find(
      (w) => w.code === 'PATIENT_PAID_ON_CREDIT_PANEL',
    );
    expect(warning?.message).toContain('Payments on this order total 500');
    expect(warning?.message).not.toContain('The patient has paid');
  });

  it('says Sync does not apply to a draft', async () => {
    const { svc } = build({ order: makeOrder({ status: OrderStatus.DRAFT }) });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.applicable).toBe(false);
    expect(p.blockers.map((b) => b.code)).toContain(
      'ORDER_PRICE_SYNC_NOT_APPLICABLE',
    );
  });

  it('keeps a percentage line discount as the same percentage and lets the user clear it', async () => {
    const order = makeOrder();
    order.items[0]!.discount = 100;
    (order.items[0] as { discountMode: unknown }).discountMode =
      DiscountMode.PERCENT;
    (order.items[0] as { discountValue: unknown }).discountValue = 10;
    const { svc } = build({ order });
    const kept = await svc.preview(TENANT, ORDER, {});
    expect(kept.lines[0]).toMatchObject({
      newPrice: 800,
      newDiscount: 80,
      hasManualDiscount: true,
    });
    const cleared = await svc.preview(TENANT, ORDER, {
      clearLineDiscountItemIds: ['i1'],
    });
    expect(cleared.lines[0]!.newDiscount).toBe(0);
  });
});

describe('OrderPriceSyncService.apply', () => {
  it('refuses to apply while an off-list test has no choice', async () => {
    const { svc, prisma } = build();
    await expect(
      svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {}),
    ).rejects.toMatchObject({
      errorCode: 'ORDER_PRICE_SYNC_DECISION_REQUIRED',
    });
    expect(prisma.orderItem.update).not.toHaveBeenCalled();
  });

  it('refuses Delete for a test the lab has accepted (decided on the server, not the screen)', async () => {
    const { svc, prisma } = build({
      sampleLinks: [
        { orderItemId: 'i2', sample: { status: SampleStatus.ACCEPTED } },
      ],
    });
    await expect(
      svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {
        decisions: [{ orderItemId: 'i2', decision: PriceSyncDecision.DELETE }],
      }),
    ).rejects.toMatchObject({
      errorCode: 'ORDER_PRICE_SYNC_DELETE_NOT_ALLOWED',
    });
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
  });

  it('refuses while a settlement holds a payment of the order', async () => {
    const { svc } = build({ settlements: [{ settlementId: 's1' }] });
    await expect(
      svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {
        decisions: [
          { orderItemId: 'i2', decision: PriceSyncDecision.CONTINUE },
        ],
      }),
    ).rejects.toMatchObject({
      errorCode: 'ORDER_PRICE_SYNC_SETTLEMENT_LOCKED',
    });
  });

  it('refuses an order Sync does not apply to', async () => {
    const { svc } = build({
      order: makeOrder({ status: OrderStatus.CANCELLED }),
    });
    await expect(
      svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {}),
    ).rejects.toMatchObject({ errorCode: 'ORDER_PRICE_SYNC_NOT_APPLICABLE' });
  });

  it('re-prices, keeps the off-list test at its old price, recomputes the money and audits once', async () => {
    const { svc, prisma, orderSamples, orderAuditTrail } = build();
    await svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {
      decisions: [{ orderItemId: 'i2', decision: PriceSyncDecision.CONTINUE }],
    });

    // Re-priced line: new price + where it came from + who/when; row is NOT swapped.
    const updates = prisma.orderItem.update.mock.calls as UpdateCall[];
    const i1 = updates.find((c) => c[0].where.id === 'i1')![0];
    expect(i1.data).toMatchObject({
      unitPrice: 800,
      rateListId: 'list-abc',
      priceReviewedListId: 'list-abc',
      pricedBy: 'u1',
    });
    expect(i1.data).not.toHaveProperty('branchLabTestId');

    // Continued line: price untouched, remembers the OLD list, marked as reviewed.
    const i2 = updates.find((c) => c[0].where.id === 'i2')![0];
    expect(i2.data).toMatchObject({
      rateListId: 'list-walkin',
      priceReviewedListId: 'list-abc',
      pricedBy: 'u1',
    });
    expect(i2.data).not.toHaveProperty('unitPrice');

    // The order's lists follow the resolved referral context.
    expect(prisma.order.update).toHaveBeenCalledWith(
      objMatching({
        where: { id: ORDER },
        data: {
          branchLabTestListId: 'list-abc',
          branchLabPanelListId: 'plist-abc',
        },
      }),
    );

    // Money snapshot on the canonical payment row: 800 + 1000.
    expect(prisma.paymentDetails.update).toHaveBeenCalledWith(
      objMatching({
        where: { id: 'pay1' },
        data: objMatching({
          totalAmount: 1800,
          netAmount: 1800,
          payableAmount: 1800,
        }),
      }),
    );

    expect(orderSamples.reconcileForOrderInTx).not.toHaveBeenCalled();
    expect(orderAuditTrail.recordDiffInTx).toHaveBeenCalledTimes(1);
    const auditCalls = orderAuditTrail.recordDiffInTx.mock.calls as [
      unknown,
      { event: string; extraChanges: { newValue: string }[] },
    ][];
    const audit = auditCalls[0]![1];
    expect(audit.event).toBe('PRICES_SYNCED');
    expect(audit.extraChanges[0]!.newValue).toMatch(
      /DHEA - not in ABC list - continued at 1000/,
    );
  });

  it('deletes the chosen test through the same sample clean-up an ordinary removal uses', async () => {
    const { svc, prisma, orderSamples } = build();
    await svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {
      decisions: [{ orderItemId: 'i2', decision: PriceSyncDecision.DELETE }],
    });
    expect(prisma.orderItem.updateMany).toHaveBeenCalledWith(
      objMatching({
        where: objMatching({ id: { in: ['i2'] } }),
      }),
    );
    expect(orderSamples.reconcileForOrderInTx).toHaveBeenCalledWith(
      prisma,
      TENANT,
      'b1',
      'u1',
      ORDER,
      objMatching({ addedItemIds: [], removedItemIds: ['i2'] }),
    );
    expect(prisma.paymentDetails.update).toHaveBeenCalledWith(
      objMatching({
        data: objMatching({ netAmount: 800 }),
      }),
    );
  });

  it('locks the order and its reports before the read it decides on', async () => {
    const { svc, prisma } = build();
    await svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {
      decisions: [{ orderItemId: 'i2', decision: PriceSyncDecision.CONTINUE }],
    });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    const lockOrder = prisma.$queryRaw.mock.invocationCallOrder;
    const reads = prisma.order.findFirst.mock.invocationCallOrder;
    // Two reads: one outside the transaction (lists / settings), then the one under the lock.
    expect(reads).toHaveLength(2);
    expect(lockOrder[0]).toBeLessThan(reads[1]!);
    expect(lockOrder[1]).toBeLessThan(reads[1]!);
  });

  it('re-checks the branch discount rules on the new numbers', async () => {
    const { svc, orderService } = build();
    orderService.assertDiscountAndTdsRules.mockImplementation(() => {
      throw Object.assign(new Error('out of range'), {
        errorCode: 'LINE_ITEM_DISCOUNT_OUT_OF_RANGE',
      });
    });
    await expect(
      svc.apply(TENANT, 'b1', 'u1', actor, ORDER, {
        decisions: [
          { orderItemId: 'i2', decision: PriceSyncDecision.CONTINUE },
        ],
      }),
    ).rejects.toThrow('out of range');
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
   ADVERSARIAL SUITE: ways Sync price could break. Each case names the failure it
   guards against. A failing case here is a real defect, not a flaky test.
────────────────────────────────────────────────────────────────────────────── */

type TestItem = Omit<
  ReturnType<typeof makeOrder>['items'][number],
  'rateListId' | 'priceReviewedListId'
> & {
  rateListId: string | null;
  priceReviewedListId: string | null;
};
const itemOf = (
  id: string,
  source: string,
  over: Partial<TestItem> = {},
): TestItem => ({
  ...makeOrder().items[0]!,
  id,
  branchLabTestId: `t-old-${id}`,
  branchLabTest: {
    listId: 'list-walkin',
    sourceLabTestId: source,
    testName: `Test ${id}`,
    testCode: id.toUpperCase(),
  },
  ...over,
});
const decide = (id: string, decision: PriceSyncDecision) => ({
  orderItemId: id,
  decision,
});
const run = (svc: OrderPriceSyncService, dto = {}) =>
  svc.apply(TENANT, 'b1', 'u1', actor, ORDER, dto);

describe('Sync price - adversarial: row-level security', () => {
  it('resolves the lists and reads the branch settings OUTSIDE the transaction (inside withTenant a service on its own connection sees no rows under enforced RLS)', async () => {
    const { svc, ownConnectionCalls } = build();
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    expect(ownConnectionCalls.length).toBeGreaterThan(0);
    expect(ownConnectionCalls.filter((c) => c.inTx)).toEqual([]);
  });

  it("refuses with a 409 when the order's referral context changed between resolving the lists and taking the lock", async () => {
    const first = makeOrder();
    const second = makeOrder({ referralPanelId: 'p-other' });
    const { svc, prisma } = build({ order: first });
    prisma.order.findFirst
      .mockResolvedValueOnce(first) // pre-read, outside the transaction
      .mockResolvedValue(second); // read again under the lock
    await expect(
      run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] }),
    ).rejects.toMatchObject({ errorCode: 'ORDER_PRICE_SYNC_STALE' });
    expect(prisma.orderItem.update).not.toHaveBeenCalled();
  });
});

describe('Sync price - adversarial: the list it prices against', () => {
  it('never turns every line "off-list" just because no target list could be resolved', async () => {
    const order = makeOrder({
      branchLabTestListId: null,
      branchLabPanelListId: null,
    });
    const { svc } = build({
      order,
      resolved: { testList: null, panelList: null },
    });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.offListCount).toBe(0);
    expect(p.lines.every((l) => l.status !== 'OFF_LIST')).toBe(true);
  });

  it("an order with no branch is not eligible (a branchless row search would match another branch's list rows)", async () => {
    const { svc, prisma } = build({ order: makeOrder({ branchId: null }) });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.applicable).toBe(false);
    expect(prisma.branchLabTest.findMany).not.toHaveBeenCalled();
  });

  it('matches a panel line by its source panel and prices it at the new panel row (never an emergency price)', async () => {
    const order = makeOrder({
      isEmergencyPricing: true,
      items: [
        {
          ...itemOf('p1', 'x'),
          branchLabTestId: null,
          branchLabTest: null,
          branchLabPanelId: 'pn-old',
          branchLabPanel: {
            listId: 'plist-walkin',
            sourceLabPanelId: 'psrc-1',
            panelName: 'Lipid Profile',
            panelCode: 'LP',
          },
        },
      ],
    });
    const { svc, prisma } = build({ order });
    prisma.branchLabPanel.findMany.mockResolvedValue([
      {
        id: 'pn-new',
        listId: 'plist-abc',
        sourceLabPanelId: 'psrc-1',
        listPrice: 5000,
        isActive: true,
        isDefault: true,
      },
    ]);
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.lines[0]).toMatchObject({
      kind: 'PANEL',
      status: 'REPRICED',
      newPrice: 5000,
    });
  });

  it('charges the emergency price on an emergency-priced order, when the new row has one', async () => {
    const order = makeOrder({ isEmergencyPricing: true });
    const { svc } = build({
      order,
      newRows: [
        {
          id: 't-new-1',
          listId: 'list-abc',
          sourceLabTestId: 'src-1',
          listPrice: 800,
          emergencyPrice: 1200,
          isActive: true,
          isDefault: true,
        },
      ],
    });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.lines.find((l) => l.orderItemId === 'i1')!.newPrice).toBe(1200);
  });

  it('does not match an inactive or non-default variant of the test in the new list (it is off-list)', async () => {
    const { svc } = build({
      newRows: [
        {
          id: 'a',
          listId: 'list-abc',
          sourceLabTestId: 'src-1',
          listPrice: 800,
          emergencyPrice: 0,
          isActive: false,
          isDefault: true,
        },
      ],
    });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.lines.find((l) => l.orderItemId === 'i1')!.status).toBe(
      'OFF_LIST',
    );
  });

  it('a line that was kept at its old price and is now back on its original list is not left "not synced" forever', async () => {
    // Sold from list A, kept at A's price when the order moved to B, then the order moved back to A.
    const order = makeOrder({
      items: [
        itemOf('i1', 'src-1', {
          rateListId: 'list-abc',
          priceReviewedListId: 'list-b',
          branchLabTest: {
            listId: 'list-abc',
            sourceLabTestId: 'src-1',
            testName: 'Vitamin D',
            testCode: 'VD',
          },
        }),
      ],
    });
    const { svc, prisma } = build({ order });
    const before = await svc.preview(TENANT, ORDER, {});
    expect(before.pricesSynced).toBe(false);
    await run(svc);
    const updates = prisma.orderItem.update.mock.calls as UpdateCall[];
    const i1 = updates.find((c) => c[0].where.id === 'i1');
    expect(i1?.[0].data).toMatchObject({ priceReviewedListId: 'list-abc' });
    expect(i1?.[0].data).not.toHaveProperty('unitPrice');
  });
});

describe('Sync price - adversarial: choices a client could send', () => {
  it('ignores Delete for a line that IS in the new list (an approved test must never be deleted this way)', async () => {
    const { svc, prisma } = build({
      reports: [
        {
          orderItemId: 'i1',
          status: LabReportStatus.APPROVED,
          lastReleasedVersionId: null,
        },
      ],
    });
    await run(svc, {
      decisions: [
        decide('i1', PriceSyncDecision.DELETE),
        decide('i2', PriceSyncDecision.CONTINUE),
      ],
    });
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
    const i1 = (prisma.orderItem.update.mock.calls as UpdateCall[]).find(
      (c) => c[0].where.id === 'i1',
    );
    expect(i1?.[0].data).toMatchObject({ unitPrice: 800 });
  });

  it('ignores a decision for an item that is not on this order', async () => {
    const { svc, prisma } = build();
    await run(svc, {
      decisions: [
        decide('i2', PriceSyncDecision.CONTINUE),
        decide('not-on-this-order', PriceSyncDecision.DELETE),
      ],
    });
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
  });

  it('the last of two conflicting choices for one test wins', async () => {
    const { svc, prisma } = build();
    await run(svc, {
      decisions: [
        decide('i2', PriceSyncDecision.DELETE),
        decide('i2', PriceSyncDecision.CONTINUE),
      ],
    });
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
  });

  it('never leaves an order with no tests: deleting every line is refused', async () => {
    const { svc, prisma } = build({ newRows: [] }); // nothing is in the new list
    await expect(
      run(svc, {
        decisions: [
          decide('i1', PriceSyncDecision.DELETE),
          decide('i2', PriceSyncDecision.DELETE),
        ],
      }),
    ).rejects.toMatchObject({ errorCode: 'ORDER_PRICE_SYNC_NO_LINES_LEFT' });
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
    const p = await svc.preview(TENANT, ORDER, {
      decisions: [
        decide('i1', PriceSyncDecision.DELETE),
        decide('i2', PriceSyncDecision.DELETE),
      ],
    });
    expect(p.blockers.map((b) => b.code)).toContain(
      'ORDER_PRICE_SYNC_NO_LINES_LEFT',
    );
  });

  it('a live released Provisional copy counts as a result entered: Delete is not offered', async () => {
    const { svc } = build({
      reports: [
        {
          orderItemId: 'i2',
          status: LabReportStatus.SAVED,
          lastReleasedVersionId: 'v1',
        },
      ],
    });
    const p = await svc.preview(TENANT, ORDER, {});
    const i2 = p.lines.find((l) => l.orderItemId === 'i2')!;
    expect(i2.canDelete).toBe(false);
    expect(i2.deleteBlockReason).toBe('RESULT_ENTERED');
  });
});

describe('Sync price - adversarial: clinical data and atomicity', () => {
  it('re-prices an approved test without writing to its report, samples or results', async () => {
    const { svc, prisma } = build({
      reports: [
        {
          orderItemId: 'i1',
          status: LabReportStatus.APPROVED,
          lastReleasedVersionId: null,
        },
      ],
    });
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    // The mock exposes only `findMany` on labReport / orderSampleTest: any write would throw.
    expect(Object.keys(prisma.labReport)).toEqual(['findMany']);
    expect(Object.keys(prisma.orderSampleTest)).toEqual(['findMany']);
  });

  it('writes nothing when a kept discount breaks the branch rule', async () => {
    const { svc, prisma, orderService } = build();
    orderService.assertDiscountAndTdsRules.mockImplementation(() => {
      throw new Error('discount out of range');
    });
    await expect(
      run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] }),
    ).rejects.toThrow('discount out of range');
    expect(prisma.orderItem.update).not.toHaveBeenCalled();
    expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(prisma.paymentDetails.update).not.toHaveBeenCalled();
  });

  it('does not open a transaction for an invoiced order', async () => {
    const { svc, prisma, orderService } = build();
    orderService.assertNotInvoiced.mockRejectedValue(
      Object.assign(new Error('invoiced'), {
        errorCode: 'ORDER_ALREADY_INVOICED',
      }),
    );
    await expect(
      run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] }),
    ).rejects.toThrow('invoiced');
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('fails the whole apply when the audit row cannot be written (the transaction rolls back)', async () => {
    const { svc, orderAuditTrail } = build();
    orderAuditTrail.recordDiffInTx.mockRejectedValue(
      new Error('audit insert failed'),
    );
    await expect(
      run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] }),
    ).rejects.toThrow('audit insert failed');
  });

  it('refuses a B2B Referral Panel session (preview and apply)', async () => {
    const { svc } = build();
    await tenantContext.run(
      { tenantId: TENANT, referralPanelId: 'p-abc' },
      async () => {
        await expect(svc.preview(TENANT, ORDER, {})).rejects.toBeInstanceOf(
          ReferralPanelAccessDeniedException,
        );
        await expect(run(svc)).rejects.toBeInstanceOf(
          ReferralPanelAccessDeniedException,
        );
      },
    );
  });
});

describe('Sync price - adversarial: eligibility of the order', () => {
  it('an appointment that is not checked in is not eligible; a checked-in one is', async () => {
    const draftAppt = makeOrder({
      status: OrderStatus.APPOINTMENT,
      appointment: { status: 'NEW' },
    });
    expect(
      (await build({ order: draftAppt }).svc.preview(TENANT, ORDER, {}))
        .applicable,
    ).toBe(false);
    const checkedIn = makeOrder({
      status: OrderStatus.APPOINTMENT,
      appointment: { status: 'CHECKED_IN' },
    });
    expect(
      (await build({ order: checkedIn }).svc.preview(TENANT, ORDER, {}))
        .applicable,
    ).toBe(true);
  });

  it('a quote, a draft and a cancelled order are not eligible', async () => {
    for (const status of [
      OrderStatus.QUOTE,
      OrderStatus.DRAFT,
      OrderStatus.CANCELLED,
    ]) {
      const p = await build({ order: makeOrder({ status }) }).svc.preview(
        TENANT,
        ORDER,
        {},
      );
      expect(p.applicable).toBe(false);
    }
  });
});

describe('Sync price - adversarial: the money', () => {
  const orderWith = (
    payment: Record<string, unknown>,
    over: Record<string, unknown> = {},
  ) => {
    const o = makeOrder(over);
    Object.assign(o.payments[0]!, payment);
    return o;
  };

  it('keeps a percentage ORDER discount as the same percentage of the new total', async () => {
    const order = orderWith({
      totalAmount: 2000,
      orderDiscount: 200,
      orderDiscountMode: DiscountMode.PERCENT,
      orderDiscountValue: 10,
      netDiscount: 200,
      netAmount: 1800,
      payableAmount: 1800,
    });
    const { svc, prisma } = build({ order });
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    expect(prisma.paymentDetails.update).toHaveBeenCalledWith(
      objMatching({
        data: objMatching({
          totalAmount: 1800,
          orderDiscount: 180,
          netAmount: 1620,
        }),
      }),
    );
  });

  it('clearing the order discount puts the discount back into the net', async () => {
    const order = orderWith({
      totalAmount: 2000,
      orderDiscount: 200,
      orderDiscountMode: DiscountMode.PERCENT,
      orderDiscountValue: 10,
      netDiscount: 200,
      netAmount: 1800,
      payableAmount: 1800,
    });
    const { svc, prisma } = build({ order });
    await run(svc, {
      decisions: [decide('i2', PriceSyncDecision.CONTINUE)],
      clearOrderDiscount: true,
    });
    expect(prisma.paymentDetails.update).toHaveBeenCalledWith(
      objMatching({ data: objMatching({ orderDiscount: 0, netAmount: 1800 }) }),
    );
  });

  it('when the patient has paid more than the new payable, the balance is 0 (never negative) and the surplus is left to the Refund action', async () => {
    const order = orderWith({ paidAmount: 3000 });
    const { svc, prisma } = build({ order });
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    expect(prisma.paymentDetails.update).toHaveBeenCalledWith(
      objMatching({
        data: objMatching({ netAmount: 1800, remainingBalance: 0 }),
      }),
    );
  });

  it('does not touch the money of an order that generated no bill', async () => {
    const { svc, prisma } = build({
      order: makeOrder({ isBillGenerated: false }),
    });
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    expect(prisma.paymentDetails.update).not.toHaveBeenCalled();
  });

  it('copes with an order that has no payment row at all (re-prices the lines, writes no money, does not crash)', async () => {
    const { svc, prisma } = build({ order: makeOrder({ payments: [] }) });
    const p = await svc.preview(TENANT, ORDER, {});
    expect(p.totals.afterSync.net).toBe(1800);
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    expect(prisma.paymentDetails.update).not.toHaveBeenCalled();
    expect(prisma.orderItem.update).toHaveBeenCalled();
  });

  it('a second Apply with the same choices does not re-price anything again (idempotent)', async () => {
    const synced = makeOrder({
      items: [
        itemOf('i1', 'src-1', {
          unitPrice: 800,
          rateListId: 'list-abc',
          priceReviewedListId: 'list-abc',
        }),
        itemOf('i2', 'src-2', {
          rateListId: 'list-walkin',
          priceReviewedListId: 'list-abc',
        }),
      ],
    });
    const { svc, prisma } = build({ order: synced });
    await run(svc, { decisions: [decide('i2', PriceSyncDecision.CONTINUE)] });
    const updates = prisma.orderItem.update.mock.calls as UpdateCall[];
    expect(updates.some((c) => 'unitPrice' in c[0].data)).toBe(false);
    expect(updates.some((c) => c[0].where.id === 'i1')).toBe(false);
  });
});

describe('settlementsHoldingOrderPayments', () => {
  it('counts a pending, approved or settled settlement but not a rejected one, and returns each settlement once', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([
        { settlementId: 's1' },
        { settlementId: 's1' },
        { settlementId: 's2' },
      ]);
    const ids = await settlementsHoldingOrderPayments(
      { settlementSourcePayment: { findMany } } as never,
      TENANT,
      ORDER,
    );
    expect(ids).toEqual(['s1', 's2']);
    const where = (
      findMany.mock.calls[0] as [
        {
          where: { settlement: { status: unknown } } & Record<string, unknown>;
        },
      ]
    )[0].where;
    expect(where.settlement.status).toEqual({ not: 'REJECTED' });
    expect(where).toMatchObject({
      tenantId: TENANT,
      deletedAt: null,
      payment: { orderId: ORDER },
    });
  });
});

describe('settlementsHoldingOrderPayments - party type', () => {
  it('adds the party type to the settlement filter only when one is given', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const client = { settlementSourcePayment: { findMany } } as never;
    await settlementsHoldingOrderPayments(client, TENANT, ORDER);
    await settlementsHoldingOrderPayments(client, TENANT, ORDER, 'REFERRED_BY');
    const settlementOf = (i: number) =>
      (
        findMany.mock.calls[i] as [
          { where: { settlement: Record<string, unknown> } },
        ]
      )[0].where.settlement;
    expect(settlementOf(0)).not.toHaveProperty('partyType');
    expect(settlementOf(1)).toMatchObject({
      partyType: 'REFERRED_BY',
      status: { not: 'REJECTED' },
    });
  });
});

describe('changedReferralFields', () => {
  const current = {
    referralPanelId: 'p1',
    referredByDoctorId: null,
    internalReferralId: 'i1',
    externalReferralId: null,
  };

  it('ignores fields the patch does not mention', () => {
    expect(changedReferralFields({}, current)).toEqual([]);
  });

  it('ignores a field saved with the value it already has (including null on null)', () => {
    expect(
      changedReferralFields(
        { referralPanelId: 'p1', referredByDoctorId: null },
        current,
      ),
    ).toEqual([]);
  });

  it('counts a different id, a removal (null) and a first value as changes, in a fixed order', () => {
    expect(
      changedReferralFields(
        {
          externalReferralId: 'e2',
          internalReferralId: null,
          referredByDoctorId: 'd2',
          referralPanelId: 'p2',
        },
        current,
      ),
    ).toEqual([
      'referralPanelId',
      'referredByDoctorId',
      'internalReferralId',
      'externalReferralId',
    ]);
  });
});

describe('referral field -> settlement party type map', () => {
  it('covers EVERY settlement party type exactly once (a new party type must also get a locked order field)', () => {
    const mapped = Object.values(SETTLEMENT_PARTY_OF_FIELD).sort();
    const all = Object.values(SettlementPartyType).sort();
    expect(mapped).toEqual(all);
    expect(new Set(mapped).size).toBe(mapped.length);
  });

  it('has a label for every field, and the labels are distinct', () => {
    const fields = Object.keys(SETTLEMENT_PARTY_OF_FIELD);
    expect(Object.keys(REFERRAL_FIELD_LABEL).sort()).toEqual(fields.sort());
    expect(new Set(Object.values(REFERRAL_FIELD_LABEL)).size).toBe(
      fields.length,
    );
  });

  it('pairs each field with the party that reads it: panel/B2B, doctor/REFERRED_BY, internal, external', () => {
    expect(SETTLEMENT_PARTY_OF_FIELD).toEqual({
      referralPanelId: 'B2B',
      referredByDoctorId: 'REFERRED_BY',
      internalReferralId: 'INTERNAL_REFERRAL_USER',
      externalReferralId: 'EXTERNAL_REFERRAL_USER',
    });
  });
});

describe('OrderReferralSettlementLockedException', () => {
  it.each(Object.entries(REFERRAL_FIELD_LABEL))(
    '409, its own code, names the %s field and no internal ids in the client message',
    (_field, label) => {
      const e = new OrderReferralSettlementLockedException('order-1', label, [
        'settlement-9',
      ]);
      expect(e.getStatus()).toBe(409);
      expect(e.errorCode).toBe('ORDER_REFERRAL_SETTLEMENT_LOCKED');
      const body = e.getResponse() as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('ORDER_REFERRAL_SETTLEMENT_LOCKED');
      expect(body.error.message).toContain(`its ${label}`);
      expect(body.error.message).toContain('Reject the settlement first');
      // ids stay server-side (context), never in the message sent to the browser
      expect(body.error.message).not.toContain('order-1');
      expect(body.error.message).not.toContain('settlement-9');
      expect(e.context).toMatchObject({
        orderId: 'order-1',
        settlementIds: ['settlement-9'],
      });
    },
  );
});
