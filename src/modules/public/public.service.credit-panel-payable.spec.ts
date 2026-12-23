import { PublicService } from './public.service';

/**
 * The patient's public bill page offers "Pay" only when something is outstanding, online payment is available, and the order
 * is not billed to a Credit panel (the panel pays through its invoice, so the patient is not asked to pay it).
 */
const svc = Object.create(PublicService.prototype) as unknown as {
  toView: (...a: unknown[]) => { actions: { isPayable: boolean } };
  deriveOrderStatus: (o: unknown) => unknown;
  branchAddress: (b: unknown) => unknown;
  patientAge: (...a: unknown[]) => unknown;
};
Object.assign(svc, {
  deriveOrderStatus: () => 'ORDER',
  branchAddress: () => '',
  patientAge: () => null,
});

const order = (over: Record<string, unknown>) => ({
  orderCode: 'ORD-1',
  externalOrderId: null,
  orderDate: new Date('2026-01-01'),
  orderTime: null,
  status: 'ORDER',
  patient: {
    firstName: 'Ravi',
    middleName: null,
    lastName: null,
    age: 30,
    ageType: 'YEARS',
    gender: null,
    umId: null,
  },
  referredByDoctor: null,
  internalReferral: null,
  externalReferral: null,
  referralPanel: null,
  referralPanelId: null,
  items: [],
  payments: [],
  grossAmount: 3850,
  discountAmount: 0,
  netAmount: 3850,
  paidAmount: 500,
  ...over,
});
const view = (o: unknown, online = true) =>
  svc.toView(
    o,
    { name: 'Main' },
    null,
    { billPrintablePaymentStatuses: [] },
    {
      timezone: 'Asia/Kolkata',
      currency: 'INR',
      dateFormat: 'DD/MM/YYYY',
      timeFormat: 'HH:mm',
    },
    online,
    { panelMembers: new Map(), testNames: new Map() },
  );

describe('public bill: isPayable', () => {
  it('is true for a walk-in order with a balance when online payment is on', () => {
    expect(view(order({})).actions.isPayable).toBe(true);
  });

  it('is false for a Credit-panel order, even with a balance', () => {
    expect(
      view(
        order({
          referralPanelId: 'p1',
          referralPanel: { name: 'ABC', clientType: 'POSTPAID' },
        }),
      ).actions.isPayable,
    ).toBe(false);
  });

  it.each(['CASH', 'PREPAID'])(
    'stays true for a %s panel order',
    (clientType) => {
      expect(
        view(
          order({
            referralPanelId: 'p1',
            referralPanel: { name: 'ABC', clientType },
          }),
        ).actions.isPayable,
      ).toBe(true);
    },
  );

  it('is false when nothing is outstanding', () => {
    expect(view(order({ paidAmount: 3850 })).actions.isPayable).toBe(false);
  });

  it('is false when online payment is not available', () => {
    expect(view(order({}), false).actions.isPayable).toBe(false);
  });
});
