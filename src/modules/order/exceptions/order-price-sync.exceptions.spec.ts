import {
  OrderPriceSyncDecisionRequiredException,
  OrderPriceSyncDeleteNotAllowedException,
  OrderPriceSyncNoLinesLeftException,
  OrderPriceSyncNotApplicableException,
  OrderPriceSyncSettlementLockedException,
  OrderPriceSyncStaleException,
  OrderReferralSettlementLockedException,
} from './order.exceptions';

type Body = { success: boolean; error: { code: string; message: string } };

/** Status, code and client message of every error this feature can send: the browser must get the standard envelope, and no internal ids. */
describe('price-sync / referral-lock exceptions', () => {
  const ORDER = 'order-secret-id';
  const cases: Array<
    [
      string,
      () => InstanceType<
        | typeof OrderPriceSyncStaleException
        | typeof OrderReferralSettlementLockedException
        | typeof OrderPriceSyncNotApplicableException
        | typeof OrderPriceSyncSettlementLockedException
        | typeof OrderPriceSyncDecisionRequiredException
        | typeof OrderPriceSyncDeleteNotAllowedException
        | typeof OrderPriceSyncNoLinesLeftException
      >,
      number,
      string,
    ]
  > = [
    [
      'not applicable',
      () => new OrderPriceSyncNotApplicableException(ORDER, 'DRAFT'),
      409,
      'ORDER_PRICE_SYNC_NOT_APPLICABLE',
    ],
    [
      'settlement locked',
      () => new OrderPriceSyncSettlementLockedException(ORDER, ['stl-secret']),
      409,
      'ORDER_PRICE_SYNC_SETTLEMENT_LOCKED',
    ],
    [
      'decision required',
      () => new OrderPriceSyncDecisionRequiredException(['item-secret']),
      422,
      'ORDER_PRICE_SYNC_DECISION_REQUIRED',
    ],
    [
      'delete not allowed',
      () =>
        new OrderPriceSyncDeleteNotAllowedException(
          'item-secret',
          'Ferritin',
          'SAMPLE_ACCEPTED',
          'Sample accepted.',
        ),
      422,
      'ORDER_PRICE_SYNC_DELETE_NOT_ALLOWED',
    ],
    [
      'stale',
      () => new OrderPriceSyncStaleException(ORDER),
      409,
      'ORDER_PRICE_SYNC_STALE',
    ],
    [
      'no lines left',
      () => new OrderPriceSyncNoLinesLeftException(ORDER),
      422,
      'ORDER_PRICE_SYNC_NO_LINES_LEFT',
    ],
    [
      'referral settlement locked',
      () =>
        new OrderReferralSettlementLockedException(ORDER, 'referral panel', [
          'stl-secret',
        ]),
      409,
      'ORDER_REFERRAL_SETTLEMENT_LOCKED',
    ],
  ];

  it.each(cases)(
    '%s: right status, own code, standard envelope, no internal ids in the message',
    (_name, make, status, code) => {
      const e = make();
      expect(e.getStatus()).toBe(status);
      expect(e.errorCode).toBe(code);
      const body = e.getResponse() as Body;
      expect(body.success).toBe(false);
      expect(body.error.code).toBe(code);
      expect(body.error.message.length).toBeGreaterThan(10);
      for (const secret of [ORDER, 'stl-secret', 'item-secret'])
        expect(body.error.message).not.toContain(secret);
    },
  );

  it('every code is distinct (the frontend tells them apart by code)', () => {
    const codes = cases.map((c) => c[3]);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('delete-not-allowed names the test and says why, so the user knows which line', () => {
    const body = new OrderPriceSyncDeleteNotAllowedException(
      'i',
      'Ferritin',
      'SAMPLE_ACCEPTED',
      'Sample accepted.',
    ).getResponse() as Body;
    expect(body.error.message).toBe('Ferritin: Sample accepted.');
  });
});
