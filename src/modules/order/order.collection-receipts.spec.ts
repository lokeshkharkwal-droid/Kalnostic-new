import {
  OrderStatus,
  PaymentEntryType,
  PaymentMode,
  Prisma,
} from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';

/**
 * The Collection report lists RECEIPTS, so its payment-mode and date filters pick
 * receipts — by their own mode and payment date — and the records, cards, by-user
 * and grouped totals must all narrow the same way. Also: its "Date & Time" is the
 * payment's, amounts keep their paise, a cancelled order is never outstanding, and
 * the order search matches a full name and the user-facing Order ID.
 */
describe('OrderService — Collection receipts, Outstanding scope and search', () => {
  const ME = 'p-me';
  const orderFindMany = jest.fn<
    Promise<unknown[]>,
    [{ where: Prisma.OrderWhereInput }]
  >();
  const prisma = {
    order: { findMany: orderFindMany },
    person: { findMany: jest.fn().mockResolvedValue([]) },
    labTest: { findMany: jest.fn().mockResolvedValue([]) },
    labPanel: { findMany: jest.fn().mockResolvedValue([]) },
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

  const query = (over: Partial<ListOrdersDto> = {}) =>
    Object.assign(new ListOrdersDto(), {
      branchId: 'branch-1',
      statuses: [
        OrderStatus.ORDER,
        OrderStatus.APPOINTMENT,
        OrderStatus.CANCELLED,
      ],
      ...over,
    });

  const pay = (id: string, over: Record<string, unknown>) => ({
    id,
    totalAmount: 0,
    orderDiscount: 0,
    orderDiscountMode: null,
    orderDiscountValue: null,
    netAmount: 0,
    tdsDeduction: 0,
    entryType: PaymentEntryType.PAYMENT,
    refundAmount: 0,
    refundCharge: 0,
    reference: null,
    collectedBy: ME,
    ...over,
  });

  /**
   * ₹1000 order (tests of ₹600 + ₹400) created on 1 Dec, 10:30 IST:
   *   ₹200 cash dated 1 Dec, ₹100 UPI recorded without a date at 01:30 IST on
   *   3 Dec (still 2 Dec in UTC), ₹300 bank transfer dated 5 Dec.
   */
  const order = () => ({
    id: 'O1',
    orderCode: 'O1',
    status: OrderStatus.ORDER,
    createdBy: ME,
    updatedBy: ME,
    orderDate: new Date('2026-12-01T00:00:00Z'),
    orderTime: null,
    createdAt: new Date('2026-12-01T05:00:00Z'),
    cancellationCharge: 0,
    referralPanelId: 'panel-1',
    referralPanel: { name: 'Panel One' },
    referredByDoctorId: null,
    internalReferralId: null,
    externalReferralId: null,
    items: [600, 400].map((unitPrice, i) => ({
      id: `i${i}`,
      direct: null,
      unitPrice,
      discount: 0,
      branchLabTestId: `t${i}`,
      branchLabPanelId: null,
      branchLabTest: { testName: `Test ${i}`, testCode: `T${i}` },
      branchLabPanel: null,
    })),
    payments: [
      pay('cash', {
        netAmount: 1000,
        totalAmount: 1000,
        paidAmount: 200,
        paymentMode: PaymentMode.CASH,
        paymentDate: new Date('2026-12-01T00:00:00Z'),
        createdAt: new Date('2026-12-01T05:00:00Z'),
      }),
      pay('upi', {
        paidAmount: 100,
        paymentMode: PaymentMode.UPI,
        paymentDate: null,
        createdAt: new Date('2026-12-02T20:00:00Z'),
      }),
      pay('bank', {
        paidAmount: 300,
        paymentMode: PaymentMode.BANK_TRANSFER,
        paymentDate: new Date('2026-12-05T00:00:00Z'),
        createdAt: new Date('2026-12-05T09:15:00Z'),
      }),
    ],
  });

  type Actor = { personId: string } | undefined;
  const records = (q: ListOrdersDto, actor?: Actor) =>
    service.billingRecords('t1', 'branch-1', 'collection', 'all', q, actor);
  const cards = (
    q: ListOrdersDto,
    dimension: 'all' | 'lab-test' = 'all',
    actor?: Actor,
  ) =>
    service.billingSummary('t1', 'branch-1', 'collection', dimension, q, actor);
  const receipts = async (q: ListOrdersDto) =>
    (await records(q)).data.map((r) => r.paymentId);

  beforeEach(() => {
    orderFindMany
      .mockReset()
      .mockImplementation(() => Promise.resolve([order()]));
  });

  describe('payment mode', () => {
    it('keeps only the receipts in that mode, not the order’s other receipts', async () => {
      const q = query({ paymentMode: PaymentMode.UPI });
      expect(await receipts(q)).toEqual(['upi']);
      expect(await cards(q)).toMatchObject({
        paid: 100,
        upi: 100,
        cash: 0,
        bankTransfer: 0,
      });
    });

    it('selects orders by a receipt in that mode, and leaves the date to the receipts', async () => {
      await cards(
        query({ paymentMode: PaymentMode.UPI, dateFrom: '2026-12-01' }),
      );
      const where = JSON.stringify(orderFindMany.mock.calls[0]![0].where);
      expect(where).toContain('"paymentMode":"UPI"');
      expect(where).not.toContain('orderDate');
    });
  });

  describe('date range = payment date', () => {
    it.each([
      ['the order’s day', '2026-12-01', '2026-12-01', ['cash']],
      ['a later payment’s day', '2026-12-05', '2026-12-05', ['bank']],
      [
        'the tenant-local day an undated receipt was recorded',
        '2026-12-03',
        '2026-12-03',
        ['upi'],
      ],
      ['its UTC day is not used', '2026-12-02', '2026-12-02', []],
      ['from only', '2026-12-03', undefined, ['upi', 'bank']],
      ['to only', undefined, '2026-12-03', ['cash', 'upi']],
    ])('%s', async (_name, dateFrom, dateTo, expected) => {
      expect(await receipts(query({ dateFrom, dateTo }))).toEqual(expected);
    });

    it('the other reports keep filtering by order date', async () => {
      await service.billingSummary(
        't1',
        'branch-1',
        'billing',
        'all',
        query({ dateFrom: '2026-12-01', paymentMode: PaymentMode.UPI }),
      );
      const { where } = orderFindMany.mock.calls[0]![0];
      expect(JSON.stringify(where)).toContain('orderDate');
    });
  });

  describe('every total narrows the same way', () => {
    const q = () =>
      query({ dateFrom: '2026-12-02', paymentMode: PaymentMode.BANK_TRANSFER });

    it('cards = Σ records = by-user = grouped, at order and line level', async () => {
      const rows = (await records(q())).data;
      const sum = await cards(q());
      expect(sum).toMatchObject({
        gross: 500,
        net: 500,
        paid: 300,
        due: 200,
        bankTransfer: 300,
        cash: 0,
        upi: 0,
      });
      expect(rows.map((r) => [r.netAmount, r.paidAmount, r.dueAmount])).toEqual(
        [[500, 300, 200]],
      );
      const [user] = await service.billingSummaryByUser(
        't1',
        'branch-1',
        'collection',
        q(),
      );
      expect(user).toMatchObject({ orderCount: 1, ...sum });
      const [panel] = await service.billingSummaryGrouped(
        't1',
        'branch-1',
        'collection',
        'b2b',
        q(),
      );
      expect(panel).toMatchObject({ id: 'panel-1', orderCount: 1, ...sum });

      const lineCards = await cards(q(), 'lab-test');
      const tests = await service.billingSummaryGrouped(
        't1',
        'branch-1',
        'collection',
        'lab-test',
        q(),
      );
      const total = (k: 'net' | 'paid' | 'bankTransfer') =>
        tests.reduce((s, r) => s + r[k], 0);
      expect(lineCards).toMatchObject({ net: 500, paid: 300, cash: 0, upi: 0 });
      expect([total('net'), total('paid'), total('bankTransfer')]).toEqual([
        500, 300, 300,
      ]);
    });

    it('without a mode or date filter Finance’s totals are the whole orders’', async () => {
      const whole = {
        gross: 1000,
        net: 1000,
        paid: 600,
        due: 400,
        cash: 200,
        upi: 100,
        bankTransfer: 300,
      };
      expect(await cards(query())).toMatchObject(whole);
      expect(await cards(query(), 'lab-test')).toMatchObject({
        net: 1000,
        paid: 600,
      });
      expect(await receipts(query())).toEqual(['cash', 'upi', 'bank']);
    });
  });

  describe('records', () => {
    it('keep their paise, so the rows add up to the cards', async () => {
      const rows = (await records(query())).data;
      expect(rows.map((r) => r.netAmount)).toEqual([333.33, 166.67, 500]);
      expect(rows.reduce((s, r) => s + r.netAmount, 0)).toBeCloseTo(1000, 2);
      expect(rows.map((r) => r.dueAmount)).toEqual([133.33, 66.67, 200]);
    });

    it('"Date & Time" is the payment’s own moment, not the order’s', async () => {
      const rows = (await records(query())).data;
      expect(rows.map((r) => r.dateTimeDisplay)).toEqual([
        '2026-12-01 10:30',
        '2026-12-03 01:30',
        '2026-12-05 14:45',
      ]);
    });
  });

  it('Outstanding never asks for cancelled orders, whatever statuses are sent', async () => {
    await service.billingSummary(
      't1',
      'branch-1',
      'outstanding',
      'all',
      query(),
    );
    const { where } = orderFindMany.mock.calls[0]![0];
    expect(where.AND).toContainEqual({
      status: { not: OrderStatus.CANCELLED },
    });
  });

  describe('search', () => {
    const searchWhere = async (search: string) => {
      await service.billingSummary(
        't1',
        'branch-1',
        'billing',
        'all',
        query({ search }),
      );
      return orderFindMany.mock.calls[0]![0].where.OR!;
    };

    it('matches the user-facing Order ID', async () => {
      expect(await searchWhere('EXT-9')).toContainEqual({
        externalOrderId: { contains: 'EXT-9', mode: 'insensitive' },
      });
    });

    it('takes %, _ and \\ literally, not as wildcards', async () => {
      expect(await searchWhere('5%_\\')).toContainEqual({
        orderCode: { contains: '5\\%\\_\\\\', mode: 'insensitive' },
      });
    });

    it('matches a full name: every word in one of the name parts', async () => {
      const patient = (await searchWhere('Asha  Sharma')).find(
        (c) => c.patient,
      ) as { patient: { is: { OR: Prisma.PatientWhereInput[] } } };
      const word = (w: string) => ({
        OR: ['firstName', 'middleName', 'lastName'].map((k) => ({
          [k]: { contains: w, mode: 'insensitive' },
        })),
      });
      expect(patient.patient.is.OR).toContainEqual({
        AND: [word('Asha'), word('Sharma')],
      });
    });
  });
});
