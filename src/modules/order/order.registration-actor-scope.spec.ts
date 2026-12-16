import {
  OrderStatus,
  PaymentEntryType,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';
import type { BillingRecordRow } from './entities/order.entity';

/**
 * Registration › Reports pass an actor (the caller) to the shared Finance report
 * methods. Each report keeps only the records the caller is responsible for —
 * the same person its "… By" column shows: Billing / Outstanding = order
 * creator, Collection = payment collector (per receipt), Refund = latest
 * refunder, Cancel = canceller. Finance (no actor) must be unchanged.
 */
describe('OrderService — Registration report actor scope', () => {
  const ME = 'p-me';
  const OTHER = 'p-other';

  const orderFindMany = jest.fn<
    Promise<unknown[]>,
    [{ where: Prisma.OrderWhereInput }]
  >();
  const prisma = {
    order: { findMany: orderFindMany },
    person: {
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            id,
            firstName: id === ME ? 'Mona' : 'Otto',
            middleName: null,
            lastName: id === ME ? 'Me' : 'Other',
          })),
        ),
      ),
    },
    branch: { findFirst: jest.fn().mockResolvedValue({ name: 'Test1' }) },
    invoiceSourceOrder: { findMany: jest.fn().mockResolvedValue([]) },
    settlementSourcePayment: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const deps = Array(17).fill(undefined) as unknown[];
  deps[0] = prisma;
  deps[11] = {
    getLocale: jest.fn().mockResolvedValue({ timezone: 'Asia/Kolkata' }),
  };
  const service = new OrderService(
    ...(deps as ConstructorParameters<typeof OrderService>),
  );

  const query = () =>
    Object.assign(new ListOrdersDto(), {
      branchId: 'branch-1',
      statuses: [
        OrderStatus.ORDER,
        OrderStatus.APPOINTMENT,
        OrderStatus.CANCELLED,
      ],
    });

  let seq = 0;
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 5, minute));
  /** A ledger row with only what the report math reads. */
  const pay = (over: Record<string, unknown>) => ({
    id: `pay-${++seq}`,
    totalAmount: 0,
    orderDiscount: 0,
    orderDiscountMode: null,
    orderDiscountValue: null,
    netAmount: 0,
    paidAmount: 0,
    tdsDeduction: 0,
    paymentMode: PaymentMode.CASH,
    entryType: PaymentEntryType.PAYMENT,
    refundAmount: 0,
    refundCharge: 0,
    reference: null,
    paymentDate: null,
    createdAt: at(seq),
    collectedBy: null,
    ...over,
  });
  /** A ₹1000 order (one ₹1000 line) whose first ledger row carries the net. */
  const order = (id: string, over: Record<string, unknown> = {}) => {
    const payments =
      (over.payments as Record<string, unknown>[] | undefined) ?? [];
    if (payments[0])
      payments[0] = { ...payments[0], totalAmount: 1000, netAmount: 1000 };
    return {
      id,
      orderCode: id,
      status: OrderStatus.ORDER,
      createdBy: ME,
      updatedBy: ME,
      orderDate: new Date('2026-12-01T00:00:00Z'),
      orderTime: null,
      createdAt: new Date('2026-12-01T05:00:00Z'),
      cancellationCharge: 0,
      referralPanelId: null,
      referredByDoctorId: null,
      internalReferralId: null,
      externalReferralId: null,
      items: [
        {
          id: `${id}-i1`,
          direct: 'Test',
          unitPrice: 1000,
          discount: 0,
          branchLabTestId: null,
          branchLabPanelId: null,
          branchLabTest: null,
          branchLabPanel: null,
        },
      ],
      ...over,
      payments,
    };
  };

  const lastWhere = () => orderFindMany.mock.calls.at(-1)![0].where;
  const ids = (res: { data: BillingRecordRow[] }) => res.data.map((r) => r.id);

  beforeEach(() => {
    seq = 0;
    orderFindMany.mockReset().mockResolvedValue([]);
  });

  describe('DB scope', () => {
    const actorClause = async (
      report: 'billing' | 'outstanding' | 'cancel' | 'refund' | 'collection',
    ) => {
      await service.billingSummary(
        'tenant-1',
        'branch-1',
        report,
        'userwise',
        query(),
        { personId: ME },
      );
      const where = lastWhere();
      expect(where.AND).toBeInstanceOf(Array);
      return (where.AND as Prisma.OrderWhereInput[])[1];
    };

    it('Billing / Outstanding: orders the caller created', async () => {
      expect(await actorClause('billing')).toEqual({ createdBy: ME });
      expect(await actorClause('outstanding')).toEqual({ createdBy: ME });
    });

    it('Cancel: orders the caller cancelled (last editor)', async () => {
      expect(await actorClause('cancel')).toEqual({ updatedBy: ME });
    });

    it('Refund: a refund the caller recorded, or an order they last edited', async () => {
      expect(await actorClause('refund')).toEqual({
        OR: [
          {
            payments: {
              some: {
                deletedAt: null,
                entryType: PaymentEntryType.REFUND,
                collectedBy: ME,
              },
            },
          },
          { updatedBy: ME },
        ],
      });
    });

    it('Collection: a receipt the caller collected, or an uncollected-by receipt on their order', async () => {
      const receipt = {
        deletedAt: null,
        entryType: PaymentEntryType.PAYMENT,
        paidAmount: { gt: 0 },
      };
      expect(await actorClause('collection')).toEqual({
        OR: [
          { payments: { some: { ...receipt, collectedBy: ME } } },
          {
            createdBy: ME,
            payments: { some: { ...receipt, collectedBy: null } },
          },
        ],
      });
    });

    it('keeps the active branch and never adds an actor clause for Finance', async () => {
      await service.billingSummary(
        'tenant-1',
        'branch-1',
        'billing',
        'userwise',
        query(),
      );
      const where = lastWhere();
      expect(where.branchId).toBe('branch-1');
      expect(JSON.stringify(where)).not.toContain(ME);
    });
  });

  describe('Refund: the latest refunder', () => {
    const fixtures = () => [
      order('R1', {
        payments: [
          pay({ paidAmount: 500 }),
          pay({
            entryType: PaymentEntryType.REFUND,
            refundAmount: 200,
            collectedBy: ME,
          }),
        ],
      }),
      // Refunded by me first, then by someone else → theirs.
      order('R2', {
        payments: [
          pay({ paidAmount: 500 }),
          pay({
            entryType: PaymentEntryType.REFUND,
            refundAmount: 100,
            collectedBy: ME,
          }),
          pay({
            entryType: PaymentEntryType.REFUND,
            refundAmount: 100,
            collectedBy: OTHER,
          }),
        ],
      }),
      // No refunder recorded → the last editor (me).
      order('R3', {
        updatedBy: ME,
        payments: [
          pay({ paidAmount: 500 }),
          pay({ entryType: PaymentEntryType.REFUND, refundAmount: 50 }),
        ],
      }),
      // No refunder recorded, someone else edited last.
      order('R4', {
        updatedBy: OTHER,
        payments: [
          pay({ paidAmount: 500 }),
          pay({ entryType: PaymentEntryType.REFUND, refundAmount: 50 }),
        ],
      }),
      // Returned out of time order: mine is the LATER refund even though it comes first.
      order('R5', {
        updatedBy: OTHER,
        payments: [
          pay({ paidAmount: 500 }),
          {
            ...pay({
              entryType: PaymentEntryType.REFUND,
              refundAmount: 70,
              collectedBy: ME,
            }),
            createdAt: at(50),
          },
          {
            ...pay({
              entryType: PaymentEntryType.REFUND,
              refundAmount: 30,
              collectedBy: OTHER,
            }),
            createdAt: at(40),
          },
        ],
      }),
    ];

    it('lists only the orders whose latest refunder is the caller', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const res = await service.billingRecords(
        'tenant-1',
        'branch-1',
        'refund',
        'userwise',
        query(),
        { personId: ME },
      );
      expect(ids(res)).toEqual(['R1', 'R3', 'R5']);
      expect(res.data.every((r) => r.responsibleUserId === ME)).toBe(true);
      expect(res.data.map((r) => r.refundAmount)).toEqual([200, 50, 100]);
    });

    it('the Finance column names the same refunder', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const res = await service.billingRecords(
        'tenant-1',
        'branch-1',
        'refund',
        'userwise',
        query(),
      );
      expect(
        Object.fromEntries(res.data.map((r) => [r.id, r.responsibleUserId])),
      ).toEqual({
        R1: ME,
        R2: OTHER,
        R3: ME,
        R4: OTHER,
        R5: ME,
      });
    });

    it('cards and the by-user row total the same orders', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const sum = await service.billingSummary(
        'tenant-1',
        'branch-1',
        'refund',
        'userwise',
        query(),
        { personId: ME },
      );
      orderFindMany.mockResolvedValue(fixtures());
      const byUser = await service.billingSummaryByUser(
        'tenant-1',
        'branch-1',
        'refund',
        query(),
        { personId: ME },
      );
      expect(sum.refundAmount).toBe(350);
      expect(sum.paid).toBe(1500);
      expect(byUser).toEqual([
        { userId: ME, userName: 'Mona Me', orderCount: 3, ...sum },
      ]);
    });
  });

  describe('Collection: the caller’s own receipts', () => {
    // C1: ₹1000 order, ₹600 cash by me + ₹400 UPI by someone else.
    // C2: ₹1000 order I created, ₹1000 receipt with no recorded collector.
    // C3: same, but someone else created it.
    // C4: paid only from the wallet by me (not a collection).
    const fixtures = () => [
      order('C1', {
        createdBy: OTHER,
        payments: [
          pay({
            paidAmount: 600,
            paymentMode: PaymentMode.CASH,
            collectedBy: ME,
          }),
          pay({
            paidAmount: 400,
            paymentMode: PaymentMode.UPI,
            collectedBy: OTHER,
          }),
        ],
      }),
      order('C2', {
        payments: [pay({ paidAmount: 1000, paymentMode: PaymentMode.CARD })],
      }),
      order('C3', {
        createdBy: OTHER,
        payments: [pay({ paidAmount: 1000, paymentMode: PaymentMode.UPI })],
      }),
      order('C4', {
        payments: [
          pay({
            paidAmount: 1000,
            paymentMode: PaymentMode.WALLET,
            collectedBy: ME,
          }),
        ],
      }),
    ];

    it('records: one row per receipt the caller collected, prorated like Finance', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const res = await service.billingRecords(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
        { personId: ME },
      );
      expect(ids(res)).toEqual(['C1', 'C2']);
      expect(res.total).toBe(2);
      const [c1, c2] = res.data;
      expect(c1).toMatchObject({
        paidAmount: 600,
        cash: 600,
        upi: 0,
        grossAmount: 600,
        netAmount: 600,
        paymentCollectedById: ME,
        responsibleUserId: ME,
      });
      expect(c2).toMatchObject({
        paidAmount: 1000,
        debitCard: 1000,
        grossAmount: 1000,
        responsibleUserId: ME,
      });
    });

    it('cards: the caller’s share of each order (= Σ of their rows)', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const sum = await service.billingSummary(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
        { personId: ME },
      );
      expect(sum).toMatchObject({
        gross: 1600,
        net: 1600,
        paid: 1600,
        due: 0,
        cash: 600,
        upi: 0,
        debitCard: 1000,
      });
    });

    it('by-user: one row, the caller, equal to the cards', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const sum = await service.billingSummary(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
        { personId: ME },
      );
      orderFindMany.mockResolvedValue(fixtures());
      const rows = await service.billingSummaryByUser(
        'tenant-1',
        'branch-1',
        'collection',
        query(),
        { personId: ME },
      );
      expect(rows).toEqual([
        { userId: ME, userName: 'Mona Me', orderCount: 2, ...sum },
      ]);
    });

    it('an order collected only by the caller totals exactly as in Finance', async () => {
      const mine = () => [
        order('M1', {
          payments: [
            pay({
              paidAmount: 300,
              paymentMode: PaymentMode.CASH,
              collectedBy: ME,
            }),
            pay({
              paidAmount: 450,
              paymentMode: PaymentMode.UPI,
              collectedBy: ME,
            }),
          ],
        }),
      ];
      orderFindMany.mockResolvedValue(mine());
      const scoped = await service.billingSummary(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
        { personId: ME },
      );
      orderFindMany.mockResolvedValue(mine());
      const finance = await service.billingSummary(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
      );
      expect(scoped).toEqual(finance);
      expect(scoped).toMatchObject({
        paid: 750,
        due: 250,
        cash: 300,
        upi: 450,
      });
    });

    it('Finance (no actor) still counts every receipt', async () => {
      orderFindMany.mockResolvedValue(fixtures());
      const res = await service.billingRecords(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
      );
      expect(res.total).toBe(4); // C1 ×2, C2, C3 (C4 is wallet-only)
      orderFindMany.mockResolvedValue(fixtures());
      const sum = await service.billingSummary(
        'tenant-1',
        'branch-1',
        'collection',
        'userwise',
        query(),
      );
      expect(sum.paid).toBe(3000);
    });

    describe('a share the system wrote from an invoice receipt (its TDS part is not cash)', () => {
      // ₹1000 order. Someone else took ₹400 cash. My receipt is the order's share of an invoice receipt: ₹600 settled,
      // of which ₹60 is TDS (never received) and ₹540 is the cash that came in by bank transfer.
      const shared = () =>
        order('T1', {
          createdBy: OTHER,
          payments: [
            pay({
              paidAmount: 400,
              paymentMode: PaymentMode.CASH,
              collectedBy: OTHER,
            }),
            pay({
              paidAmount: 600,
              tdsDeduction: 60,
              invoicePaymentId: 'inv-pay-1',
              paymentMode: PaymentMode.BANK_TRANSFER,
              collectedBy: ME,
            }),
          ],
        });

      it('cards: my paid and my bank-transfer amount are the CASH of my share (₹540), not ₹600', async () => {
        orderFindMany.mockResolvedValue([shared()]);
        const sum = await service.billingSummary(
          'tenant-1',
          'branch-1',
          'collection',
          'userwise',
          query(),
          { personId: ME },
        );
        expect(sum).toMatchObject({ paid: 540, bankTransfer: 540, cash: 0 });
      });

      it('cards = Σ of my rows: the one row I collected also lists the ₹540', async () => {
        orderFindMany.mockResolvedValue([shared()]);
        const rows = await service.billingRecords(
          'tenant-1',
          'branch-1',
          'collection',
          'userwise',
          query(),
          { personId: ME },
        );
        expect(rows.total).toBe(1);
        expect(rows.data[0]!.paidAmount).toBe(540);
        expect(rows.data[0]!.bankTransfer).toBe(540);
      });

      it('when I collected everything on the order, my totals are the order totals (cash only, TDS kept out)', async () => {
        const only = shared();
        only.payments = [only.payments[1]!];
        orderFindMany.mockResolvedValue([only]);
        const sum = await service.billingSummary(
          'tenant-1',
          'branch-1',
          'collection',
          'userwise',
          query(),
          { personId: ME },
        );
        expect(sum).toMatchObject({ paid: 540, bankTransfer: 540, tds: 60 });
      });
    });
  });

  describe('Billing / Cancel', () => {
    it('Billing by-user: the caller’s single row, or none', async () => {
      orderFindMany.mockResolvedValue([
        order('B1', { payments: [pay({ paidAmount: 1000 })] }),
      ]);
      const rows = await service.billingSummaryByUser(
        'tenant-1',
        'branch-1',
        'billing',
        query(),
        { personId: ME },
      );
      expect(rows).toEqual([
        expect.objectContaining({
          userId: ME,
          userName: 'Mona Me',
          orderCount: 1,
          net: 1000,
          paid: 1000,
        }),
      ]);
      orderFindMany.mockResolvedValue([]);
      expect(
        await service.billingSummaryByUser(
          'tenant-1',
          'branch-1',
          'billing',
          query(),
          { personId: ME },
        ),
      ).toEqual([]);
    });

    it('Cancel records name the caller as canceller', async () => {
      orderFindMany.mockResolvedValue([
        order('X1', {
          status: OrderStatus.CANCELLED,
          createdBy: OTHER,
          updatedBy: ME,
          cancellationCharge: 100,
          payments: [pay({ paidAmount: 1000 })],
        }),
      ]);
      const res = await service.billingRecords(
        'tenant-1',
        'branch-1',
        'cancel',
        'userwise',
        query(),
        { personId: ME },
      );
      expect(res.data[0]).toMatchObject({
        id: 'X1',
        responsibleUserId: ME,
        responsibleUser: 'Mona Me',
        orderCreatedByName: 'Otto Other',
        cancelAmount: 100,
      });
    });
  });

  it('registrationReportScope: the caller’s name and their branch (tenant-scoped)', async () => {
    await expect(
      service.registrationReportScope('tenant-1', ME, 'branch-1'),
    ).resolves.toEqual({
      userId: ME,
      userName: 'Mona Me',
      branchId: 'branch-1',
      branchName: 'Test1',
    });
    expect(prisma.branch.findFirst).toHaveBeenCalledWith({
      where: { id: 'branch-1', tenantId: 'tenant-1', deletedAt: null },
      select: { name: true },
    });
  });
});
