import { Prisma } from '@prisma/client';
import {
  describeOrderAudit,
  diffOrderSnapshots,
  discountText,
  OrderAuditRow,
  OrderAuditSnapshot,
  summarizeChanges,
  toOrderAuditSnapshot,
} from './order-audit-diff';

/** A minimal order row as `ORDER_AUDIT_SELECT` loads it. */
function row(over: Partial<OrderAuditRow> = {}): OrderAuditRow {
  return {
    id: 'o1',
    orderCode: 'ORD-00012',
    status: 'ORDER',
    externalOrderId: null,
    orderDate: new Date('2026-12-17T00:00:00.000Z'),
    orderTime: '10:30',
    orderType: 'WALK_IN',
    billingType: 'CASH_CLIENT',
    billingDetails: null,
    isUrgentBill: false,
    isEmergencyPricing: false,
    isPregnant: false,
    isBillGenerated: true,
    orderNotes: null,
    appointmentAt: null,
    quotationStatus: null,
    quotationValidTill: null,
    b2bClient: null,
    branchLabTestListId: null,
    branchLabPanelListId: null,
    grossAmount: 1700,
    discountAmount: 0,
    netAmount: 1700,
    paidAmount: 1700,
    balanceAmount: 0,
    refundedAmount: 0,
    cancellationCharge: new Prisma.Decimal(0),
    paymentStatus: 'PAID',
    refundStatus: 'NONE',
    referredByDoctor: null,
    referralPanel: null,
    internalReferral: null,
    externalReferral: null,
    items: [
      item('i1', 'Lipid Profile', 'LP', 600),
      item('i2', 'Kidney Function Test (KFT)', 'KFT', 1100),
    ],
    diagnostics: {
      deletedAt: null,
      prescriptionUrl: null,
      sampleSource: 'IN_HOUSE',
      sampleCollectionCharges: 0,
      logisticsSuppliedBy: null,
      isFasting: false,
      isHomeVisit: false,
      collectionAddress: null,
      visitCharges: 0,
      collectionAt: null,
      diagnosticPanel: null,
      phlebotomist: null,
    },
    opd: null,
    radiology: null,
    ...over,
  };
}

function item(
  id: string,
  testName: string,
  testCode: string,
  unitPrice: number,
): OrderAuditRow['items'][number] {
  return {
    id,
    direct: null,
    unitPrice,
    discount: new Prisma.Decimal(0),
    discountMode: null,
    discountValue: null,
    selectedMemberBranchLabTestIds: [],
    branchLabTest: { testName, testCode },
    branchLabPanel: null,
    outsourceCenter: null,
  };
}

function panel(
  id: string,
  panelName: string,
  panelCode: string,
  unitPrice: number,
  members: string[] = [],
): OrderAuditRow['items'][number] {
  return {
    ...item(id, '', '', unitPrice),
    branchLabTest: null,
    branchLabPanel: { panelName, panelCode },
    selectedMemberBranchLabTestIds: members,
  };
}

const snap = (over: Partial<OrderAuditRow> = {}): OrderAuditSnapshot =>
  toOrderAuditSnapshot(row(over), {
    memberTestNames: new Map([
      ['t1', 'Haemoglobin'],
      ['t2', 'Platelets'],
    ]),
  });

describe('order audit diff', () => {
  it('records nothing when nothing tracked changed (blank / null / ₹0 are equal)', () => {
    const before = snap({ orderNotes: null });
    const after = snap({ orderNotes: '   ' });
    expect(diffOrderSnapshots(before, after)).toEqual([]);
  });

  it('records a referral change with the names, old → new', () => {
    const before = snap({
      referredByDoctor: {
        firstName: 'Arun',
        middleName: null,
        lastName: 'Singh',
      },
    });
    const after = snap({
      referredByDoctor: {
        firstName: 'Meera',
        middleName: null,
        lastName: 'Kapoor',
      },
      referralPanel: { name: 'Apollo Panel' },
    });
    expect(diffOrderSnapshots(before, after)).toEqual([
      {
        section: 'Referral Details',
        field: 'referredBy',
        label: 'Referred By',
        type: 'text',
        change: 'CHANGED',
        oldValue: 'Arun Singh',
        newValue: 'Meera Kapoor',
      },
      {
        section: 'Referral Details',
        field: 'referralPanel',
        label: 'Referral Panel',
        type: 'text',
        change: 'ADDED',
        oldValue: null,
        newValue: 'Apollo Panel',
      },
    ]);
  });

  it('records order details: enums as labels, booleans as CHANGED, dates as YYYY-MM-DD', () => {
    const changes = diffOrderSnapshots(
      snap(),
      snap({
        billingType: 'INSURANCE',
        billingDetails: { insProvider: 'Star Health' },
        isUrgentBill: true,
        orderDate: new Date('2026-12-18T00:00:00.000Z'),
        orderNotes: 'Fasting sample',
      }),
    );
    const byField = Object.fromEntries(changes.map((c) => [c.field, c]));
    expect(byField.billingType).toMatchObject({
      oldValue: 'Cash Client',
      newValue: 'Insurance',
    });
    expect(byField['billingDetails.insProvider']).toMatchObject({
      label: 'Insurance Provider',
      change: 'ADDED',
      newValue: 'Star Health',
    });
    expect(byField.isUrgentBill).toMatchObject({
      type: 'boolean',
      change: 'CHANGED',
      oldValue: false,
      newValue: true,
    });
    expect(byField.orderDate).toMatchObject({
      oldValue: '2026-12-17',
      newValue: '2026-12-18',
    });
    expect(byField.orderNotes).toMatchObject({
      change: 'ADDED',
      newValue: 'Fasting sample',
    });
  });

  it('matches lines by id: added / removed tests and panels, kept lines never re-added', () => {
    const before = snap({
      items: [
        item('i1', 'Lipid Profile', 'LP', 600),
        panel('p1', 'Shivanshu2', 'SH2', 3100),
      ],
    });
    const after = snap({
      items: [
        item('i1', 'Lipid Profile', 'LP', 600),
        item('i3', 'Urine', 'UR', 400),
        panel('p2', 'Shivanshu 1', 'SH1', 2100),
      ],
    });
    const lines = diffOrderSnapshots(before, after).filter((c) =>
      c.field.startsWith('item:'),
    );
    expect(lines).toEqual([
      expect.objectContaining({
        field: 'item:i3',
        label: 'Lab Test',
        change: 'ADDED',
        oldValue: null,
        newValue: 'Urine (UR) — ₹400.00',
      }),
      expect.objectContaining({
        field: 'item:p2',
        label: 'Lab Panel',
        change: 'ADDED',
        newValue: 'Shivanshu 1 (SH1) — ₹2,100.00',
      }),
      expect.objectContaining({
        field: 'item:p1',
        label: 'Lab Panel',
        change: 'REMOVED',
        oldValue: 'Shivanshu2 (SH2) — ₹3,100.00',
        newValue: null,
      }),
    ]);
  });

  it('records edits of a kept line: price, discount and panel members', () => {
    const before = snap({
      items: [panel('p1', 'Shivanshu2', 'SH2', 3100, ['t1'])],
    });
    const edited = panel('p1', 'Shivanshu2', 'SH2', 2900, ['t1', 't2']);
    edited.discount = new Prisma.Decimal(290);
    edited.discountMode = 'PERCENT';
    edited.discountValue = 10;
    const changes = diffOrderSnapshots(before, snap({ items: [edited] }));
    expect(changes.map((c) => [c.label, c.oldValue, c.newValue])).toEqual([
      ['Shivanshu2 › Price', 3100, 2900],
      ['Shivanshu2 › Discount', null, '10% (₹290.00)'],
      ['Shivanshu2 › Panel Tests', 'Haemoglobin', 'Haemoglobin, Platelets'],
    ]);
  });

  it('records diagnostics and the billing rollups', () => {
    const changes = diffOrderSnapshots(
      snap(),
      snap({
        grossAmount: 2100,
        netAmount: 2100,
        balanceAmount: 400,
        paymentStatus: 'PARTIALLY_PAID',
        diagnostics: {
          ...row().diagnostics!,
          isHomeVisit: true,
          collectionAt: new Date('2026-12-18T05:00:00.000Z'),
          phlebotomist: { firstName: 'Ravi', middleName: null, lastName: 'K' },
        },
      }),
    );
    expect(
      changes.map((c) => `${c.section}|${c.label}|${String(c.newValue)}`),
    ).toEqual([
      'Diagnostics|Home Visit|true',
      'Diagnostics|Phlebotomist|Ravi K',
      'Diagnostics|Collection Date & Time|2026-12-18T05:00:00.000Z',
      'Billing|Gross Amount|2100',
      'Billing|Net Amount|2100',
      'Billing|Due Amount|400',
      'Billing|Payment Status|Partially Paid',
    ]);
  });

  it('a new order (no before) lists only filled-in fields and every line as ADDED', () => {
    const changes = diffOrderSnapshots(null, snap());
    expect(
      changes.every((c) => c.change === 'ADDED' && c.oldValue === null),
    ).toBe(true);
    const labels = changes.map((c) => c.label);
    expect(labels).toContain('Order Status');
    expect(labels).toContain('Net Amount');
    expect(labels).not.toContain('Urgent Bill'); // false → left out
    expect(labels).not.toContain('Discount'); // ₹0 → left out
    expect(changes.filter((c) => c.field.startsWith('item:'))).toHaveLength(2);
  });

  it('words the description and the plain-text summaries', () => {
    const before = snap({ items: [item('i1', 'Lipid Profile', 'LP', 600)] });
    const after = snap({
      items: [item('i2', 'Urine', 'UR', 400), item('i3', 'KFT', 'KFT', 550)],
      orderNotes: 'x',
      netAmount: 950,
    });
    const changes = diffOrderSnapshots(before, after);
    expect(describeOrderAudit('ORDER_UPDATED', 'ORD-00012', changes)).toBe(
      'Updated order ORD-00012: Order Notes, +2 Lab Tests, −1 Lab Test',
    );
    expect(describeOrderAudit('ORDER_UPDATED', 'ORD-00012', [])).toBe(
      'Updated order ORD-00012 (no tracked changes)',
    );
    expect(
      describeOrderAudit(
        'ORDER_CREATED',
        'ORD-00012',
        diffOrderSnapshots(null, after),
      ),
    ).toBe('Created order ORD-00012 (2 Lab Tests)');
    const summary = summarizeChanges(changes);
    expect(summary.previousValue).toContain('Order Notes: —');
    expect(summary.newValue).toContain('Net Amount: ₹950.00');
    expect(summarizeChanges([])).toEqual({
      previousValue: null,
      newValue: null,
    });
  });

  it('discount text', () => {
    expect(discountText(0, null, null)).toBeNull();
    expect(discountText(50, 'AMOUNT', 50)).toBe('₹50.00');
    expect(discountText(60, 'PERCENT', 10)).toBe('10% (₹60.00)');
  });
});
