import { OrderStatus } from '@prisma/client';
import { OrderService } from './order.service';

/**
 * Update Order, referral changes: what `update()` does before it writes anything.
 * - A payment of the order held by a settlement (not a rejected one) blocks a change of the
 *   referral field that settlement was made for (the payout would go to the party saved on
 *   the settlement): panel <-> B2B, referred-by doctor <-> REFERRED_BY, internal <->
 *   INTERNAL_REFERRAL_USER, external <-> EXTERNAL_REFERRAL_USER. Other fields stay free.
 * - Only a CHANGE of a field is checked: re-saving the same value, or a patch that does
 *   not mention it, never runs the settlement query.
 * - `null` is a real value ("remove it"), not "omitted".
 */
describe('OrderService.update - referral change guards', () => {
  const service = new OrderService(
    ...(Array(13).fill(undefined) as ConstructorParameters<
      typeof OrderService
    >),
  );
  const settlementFindMany = jest.fn();
  const orderFindFirst = jest.fn();

  /** Thrown by the first read AFTER the guard: proves control got past it. */
  class PastGuard extends Error {}

  const call = (dto: Record<string, unknown>) =>
    service.update('order-1', 'tenant-1', 'actor-1', dto);

  beforeEach(() => {
    settlementFindMany.mockReset().mockResolvedValue([]);
    orderFindFirst.mockReset().mockRejectedValue(new PastGuard());
    Object.assign(service as unknown as Record<string, unknown>, {
      findById: jest.fn().mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.ORDER,
        referralPanelId: 'panel-old',
        referredByDoctorId: 'doc-old',
        internalReferralId: 'int-old',
        externalReferralId: 'ext-old',
      }),
      assertNotInvoiced: jest.fn().mockResolvedValue(undefined),
      assertItems: jest.fn().mockResolvedValue(undefined),
      assertReferrals: jest.fn().mockResolvedValue(undefined),
      assertAppointmentSection: jest.fn(),
      prisma: {
        settlementSourcePayment: { findMany: settlementFindMany },
        order: { findFirst: orderFindFirst },
      },
    });
  });

  it('refuses a change to another panel while a settlement holds a payment of the order', async () => {
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ referralPanelId: 'panel-new' })).rejects.toMatchObject({
      errorCode: 'ORDER_REFERRAL_SETTLEMENT_LOCKED',
    });
    expect(orderFindFirst).not.toHaveBeenCalled();
  });

  it('refuses removing the panel (null) while a settlement holds a payment', async () => {
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ referralPanelId: null })).rejects.toMatchObject({
      errorCode: 'ORDER_REFERRAL_SETTLEMENT_LOCKED',
    });
  });

  it('refuses setting a panel on a walk-in order while a settlement holds a payment', async () => {
    (service as unknown as { findById: jest.Mock }).findById.mockResolvedValue({
      id: 'order-1',
      status: OrderStatus.ORDER,
      referralPanelId: null,
    });
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ referralPanelId: 'panel-new' })).rejects.toMatchObject({
      errorCode: 'ORDER_REFERRAL_SETTLEMENT_LOCKED',
    });
  });

  it('lets a panel change through when no settlement holds the order (or only a rejected one did)', async () => {
    await expect(call({ referralPanelId: 'panel-new' })).rejects.toBeInstanceOf(
      PastGuard,
    );
    expect(settlementFindMany).toHaveBeenCalledTimes(1);
  });

  it('does not even look at settlements when the same panel is saved again', async () => {
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ referralPanelId: 'panel-old' })).rejects.toBeInstanceOf(
      PastGuard,
    );
    expect(settlementFindMany).not.toHaveBeenCalled();
  });

  it('does not look at settlements when the patch does not mention the panel', async () => {
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ orderNotes: 'x' })).rejects.toBeInstanceOf(PastGuard);
    expect(settlementFindMany).not.toHaveBeenCalled();
  });

  it('removing the panel from an order that has none is not a change', async () => {
    (service as unknown as { findById: jest.Mock }).findById.mockResolvedValue({
      id: 'order-1',
      status: OrderStatus.ORDER,
      referralPanelId: null,
    });
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ referralPanelId: null })).rejects.toBeInstanceOf(
      PastGuard,
    );
    expect(settlementFindMany).not.toHaveBeenCalled();
  });

  /** The `partyType` the settlement query was filtered by, per call. */
  const partyTypesAsked = () =>
    (
      settlementFindMany.mock.calls as [
        { where: { settlement: { partyType?: string } } },
      ][]
    ).map((c) => c[0].where.settlement.partyType);

  it.each([
    ['referralPanelId', 'panel-new', 'B2B', 'referral panel'],
    ['referredByDoctorId', 'doc-new', 'REFERRED_BY', 'referred-by doctor'],
    [
      'internalReferralId',
      'int-new',
      'INTERNAL_REFERRAL_USER',
      'internal referral',
    ],
    [
      'externalReferralId',
      'ext-new',
      'EXTERNAL_REFERRAL_USER',
      'external referral',
    ],
  ])(
    'a settlement holding a payment locks %s: the query is for the matching party type only (%s)',
    async (field, value, partyType, label) => {
      settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
      const err = (await call({ [field]: value }).catch((e: unknown) => e)) as {
        errorCode: string;
        getResponse: () => { error: { message: string } };
      };
      expect(err.errorCode).toBe('ORDER_REFERRAL_SETTLEMENT_LOCKED');
      // The client message names the field being changed.
      expect(err.getResponse().error.message).toContain(label);
      expect(partyTypesAsked()).toEqual([partyType]);
      expect(orderFindFirst).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['referredByDoctorId', 'doc-new'],
    ['internalReferralId', 'int-new'],
    ['externalReferralId', 'ext-new'],
  ])('clearing %s (null) is a change and is locked too', async (field) => {
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(call({ [field]: null })).rejects.toMatchObject({
      errorCode: 'ORDER_REFERRAL_SETTLEMENT_LOCKED',
    });
  });

  it('a doctor settlement does not stop a panel change (the settlement query finds nothing for that party type)', async () => {
    // The database filter `partyType = B2B` returns nothing when only a REFERRED_BY settlement exists.
    settlementFindMany.mockResolvedValue([]);
    await expect(call({ referralPanelId: 'panel-new' })).rejects.toBeInstanceOf(
      PastGuard,
    );
    expect(partyTypesAsked()).toEqual(['B2B']);
  });

  it('changing two fields checks both party types, and the first locked one refuses', async () => {
    settlementFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ settlementId: 's9' }]);
    await expect(
      call({ referralPanelId: 'panel-new', referredByDoctorId: 'doc-new' }),
    ).rejects.toMatchObject({ errorCode: 'ORDER_REFERRAL_SETTLEMENT_LOCKED' });
    expect(partyTypesAsked()).toEqual(['B2B', 'REFERRED_BY']);
  });

  it('re-saving unchanged doctor / internal / external values never looks at settlements', async () => {
    settlementFindMany.mockResolvedValue([{ settlementId: 's1' }]);
    await expect(
      call({
        referredByDoctorId: 'doc-old',
        internalReferralId: 'int-old',
        externalReferralId: 'ext-old',
      }),
    ).rejects.toBeInstanceOf(PastGuard);
    expect(settlementFindMany).not.toHaveBeenCalled();
  });
});
