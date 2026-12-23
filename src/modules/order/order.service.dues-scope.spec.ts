/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { OrderStatus } from '@prisma/client';
import { OrderService } from './order.service';
import { PreviousDuesOverpaymentException } from './exceptions/order.exceptions';

// The bill-status rollup reads many tables; it has its own specs.
jest.mock('./utils/bill-status', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    './utils/bill-status',
  );
  return {
    ...actual,
    recomputeBillStatusInTx: jest.fn().mockResolvedValue(undefined),
  };
});

/** The patient-dues scope every dues function must apply (a panel's order and an invoiced order never count). */
const SCOPE = {
  referralPanelId: null,
  invoiceLinks: { none: { deletedAt: null, invoice: { deletedAt: null } } },
};

const payRow = (net: number, paid: number) => ({
  netAmount: net,
  paidAmount: paid,
});

/**
 * Previous dues = only the orders the PATIENT is answerable for. The three places that use the rule (the dues total behind the
 * gate, the dues screen figure, and the booking of cleared dues) must ask the database the same question, and must never pay
 * a panel's order or an invoiced order.
 */
describe('previous dues: a panel order and an invoiced order are not the patient dues', () => {
  const service = new OrderService(
    ...(Array(13).fill(undefined) as ConstructorParameters<
      typeof OrderService
    >),
  );
  const outstanding = (...a: unknown[]) =>
    (
      service as unknown as {
        getPatientOutstanding: (...x: unknown[]) => Promise<number>;
      }
    ).getPatientOutstanding(...a);

  describe('getPatientOutstanding (the gate and the clearing cap)', () => {
    const findMany = jest.fn();
    beforeEach(() => {
      findMany.mockReset();
      Object.assign(service as unknown as Record<string, unknown>, {
        prisma: { order: { findMany } },
      });
    });

    it('asks only for orders with no panel and no active invoice link', async () => {
      findMany.mockResolvedValue([]);
      await outstanding('t1', 'pat1');
      expect(findMany.mock.calls[0]?.[0]).toMatchObject({
        where: {
          tenantId: 't1',
          patientId: 'pat1',
          deletedAt: null,
          status: OrderStatus.ORDER,
          ...SCOPE,
        },
      });
    });

    it('keeps the branch and the excluded order next to the scope (they do not replace it)', async () => {
      findMany.mockResolvedValue([]);
      await outstanding('t1', 'pat1', 'edited', 'b1');
      const where = (
        findMany.mock.calls[0]?.[0] as { where: Record<string, unknown> }
      ).where;
      expect(where).toMatchObject({
        ...SCOPE,
        branchId: 'b1',
        id: { not: 'edited' },
      });
    });

    it('totals the balance of the orders the database returns, each floored at 0', async () => {
      findMany.mockResolvedValue([
        { payments: [payRow(1000, 400)] }, // owes 600
        { payments: [payRow(500, 900)] }, // overpaid: never offsets another order
        { payments: [payRow(300, 0), payRow(0, 100)] }, // snapshot row + a later payment: owes 200
      ]);
      expect(await outstanding('t1', 'pat1')).toBe(800);
    });

    it('counts a refunded payment as owed again (the order was refunded, so the money is unpaid)', async () => {
      findMany.mockResolvedValue([
        {
          payments: [
            payRow(1000, 500),
            { netAmount: 0, paidAmount: 0, refundAmount: 500, refundCharge: 0 },
          ],
        },
      ]);
      expect(await outstanding('t1', 'pat1')).toBe(1000);
    });

    it('asks the database for the refund fields it needs', async () => {
      findMany.mockResolvedValue([]);
      await outstanding('t1', 'pat1');
      const select = (
        findMany.mock.calls[0]?.[0] as {
          select: { payments: { select: Record<string, boolean> } };
        }
      ).select;
      expect(select.payments.select).toMatchObject({
        netAmount: true,
        paidAmount: true,
        refundAmount: true,
        refundCharge: true,
      });
    });

    it('is 0 when every old order is a panel order or invoiced (the database returns none)', async () => {
      findMany.mockResolvedValue([]);
      expect(await outstanding('t1', 'pat1')).toBe(0);
    });
  });

  describe('getPatientDues (the figure on the Create Order screen)', () => {
    const findMany = jest.fn();
    const branchFindMany = jest.fn().mockResolvedValue([]);
    beforeEach(() => {
      findMany.mockReset();
      Object.assign(service as unknown as Record<string, unknown>, {
        prisma: {
          order: { findMany },
          branch: { findMany: branchFindMany },
        },
        assertPatient: jest.fn().mockResolvedValue(undefined),
      });
    });

    it('asks for the same orders as the gate: no panel, no active invoice link', async () => {
      findMany.mockResolvedValue([]);
      await service.getPatientDues('t1', 'pat1', 'b1', false);
      expect(findMany.mock.calls[0]?.[0]).toMatchObject({
        where: {
          tenantId: 't1',
          patientId: 'pat1',
          deletedAt: null,
          status: OrderStatus.ORDER,
          ...SCOPE,
        },
      });
    });

    it('keeps the edited order out as well, without dropping the scope', async () => {
      findMany.mockResolvedValue([]);
      await service.getPatientDues('t1', 'pat1', 'b1', false, 'edited');
      expect(findMany.mock.calls[0]?.[0]).toMatchObject({
        where: { ...SCOPE, id: { not: 'edited' } },
      });
    });

    it('counts a refunded payment as owed again on the dues screen too', async () => {
      findMany.mockResolvedValue([
        {
          branchId: 'b1',
          orderDate: new Date('2026-01-01'),
          createdAt: new Date('2026-01-01'),
          payments: [
            payRow(1000, 500),
            { netAmount: 0, paidAmount: 0, refundAmount: 500, refundCharge: 0 },
          ],
        },
      ]);
      const r = await service.getPatientDues('t1', 'pat1', 'b1', false);
      expect(r.outstanding).toBe(1000);
    });

    it('reports only the dues of the orders it was given', async () => {
      findMany.mockResolvedValue([
        {
          branchId: 'b1',
          orderDate: new Date('2026-01-01'),
          createdAt: new Date('2026-01-01'),
          payments: [payRow(700, 200)],
        },
      ]);
      const r = await service.getPatientDues('t1', 'pat1', 'b1', false);
      expect(r.outstanding).toBe(500);
    });
  });

  describe('settlePreviousDuesInTx (the booking of cleared dues)', () => {
    const settle = (tx: unknown, amount: number) =>
      (
        service as unknown as {
          settlePreviousDuesInTx: (...x: unknown[]) => Promise<void>;
        }
      ).settlePreviousDuesInTx(
        tx,
        't1',
        'pat1',
        amount,
        'new1',
        'ORD-NEW',
        'CASH',
        new Date(),
        'p1',
        'b1',
      );
    /** One old order that owes exactly 100, so clearing 100 finds something to pay. */
    const OWES_100 = [{ id: 'o1', branchId: 'b1', payments: [payRow(100, 0)] }];
    const build = (orders: unknown[]) => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        order: {
          findMany: jest.fn().mockResolvedValue(orders),
          update: jest.fn().mockResolvedValue({}),
        },
        paymentDetails: { create: jest.fn().mockResolvedValue({}) },
      };
      return tx;
    };

    it('locks only orders that are not a panel order and not invoiced', async () => {
      const tx = build(OWES_100);
      await settle(tx, 100);
      const call = tx.$queryRaw.mock.calls[0] as unknown[];
      const sqlText = (call[0] as string[]).join('?');
      expect(sqlText).toContain('FOR UPDATE OF o');
      expect(sqlText).toContain("o.status::text = 'ORDER'");
      // the scope fragment is an embedded SQL value, with the tenant bound as a parameter
      const fragment = call.find(
        (v) =>
          typeof v === 'object' &&
          v !== null &&
          'sql' in (v as Record<string, unknown>),
      ) as { sql: string; values: unknown[] } | undefined;
      expect(fragment?.sql).toContain('o.referral_panel_id IS NULL');
      expect(fragment?.sql).toContain('invoice_source_orders');
      expect(fragment?.values).toEqual(['t1']);
    });

    it('reads only the same orders when it pays them down', async () => {
      const tx = build(OWES_100);
      await settle(tx, 100);
      expect(tx.order.findMany.mock.calls[0]?.[0]).toMatchObject({
        where: {
          tenantId: 't1',
          patientId: 'pat1',
          branchId: 'b1',
          status: OrderStatus.ORDER,
          ...SCOPE,
        },
      });
    });

    it('pays the oldest orders it is given first and writes a payment only on them', async () => {
      const tx = build([
        { id: 'old', branchId: 'b1', payments: [payRow(400, 0)] },
        { id: 'newer', branchId: 'b1', payments: [payRow(600, 0)] },
      ]);
      await settle(tx, 700);
      const rows = tx.paymentDetails.create.mock.calls.map(
        (c) => (c[0] as { data: Record<string, unknown> }).data,
      );
      expect(rows.map((r) => [r.orderId, r.paidAmount])).toEqual([
        ['old', 400],
        ['newer', 300],
      ]);
      expect(rows.every((r) => r.hasClearedPreviousDues === true)).toBe(true);
    });

    it('a refunded payment is owed again: the booking pays the full refunded amount', async () => {
      const tx = build([
        {
          id: 'refunded',
          branchId: 'b1',
          payments: [
            payRow(1000, 500),
            { netAmount: 0, paidAmount: 0, refundAmount: 500, refundCharge: 0 },
          ],
        },
      ]);
      await settle(tx, 1000);
      const data = (
        tx.paymentDetails.create.mock.calls[0]?.[0] as {
          data: Record<string, unknown>;
        }
      ).data;
      expect(data.paidAmount).toBe(1000);
      expect(data.remainingBalance).toBe(0);
      expect(
        (
          tx.order.update.mock.calls[0]?.[0] as {
            data: Record<string, unknown>;
          }
        ).data.paymentStatus,
      ).toBe('PAID');
    });

    it('locks by the same refund-aware balance', async () => {
      const tx = build(OWES_100);
      await settle(tx, 100);
      const sqlText = (
        (tx.$queryRaw.mock.calls[0] as unknown[])[0] as string[]
      ).join('?');
      expect(sqlText).toContain('SUM(p.refund_amount)');
      expect(sqlText).toContain('SUM(p.refund_charge)');
    });

    it('refuses, and writes nothing, when the database returns no order for the patient (all panel or invoiced): the amount found nothing to pay', async () => {
      const tx = build([]);
      await expect(settle(tx, 500)).rejects.toBeInstanceOf(
        PreviousDuesOverpaymentException,
      );
      expect(tx.paymentDetails.create).not.toHaveBeenCalled();
      expect(tx.order.update).not.toHaveBeenCalled();
    });

    it('refuses an amount that is only partly payable (another save cleared the rest first), so the caller rolls the whole save back', async () => {
      // 100 is still owed, 300 is being cleared: 200 would be dropped silently before the fix.
      const tx = build(OWES_100);
      await expect(settle(tx, 300)).rejects.toMatchObject({
        errorCode: 'PREVIOUS_DUES_OVERPAYMENT',
        context: { outstanding: 100, cleared: 300 },
      });
    });

    it('a rounding crumb on top of what is owed is not refused', async () => {
      const tx = build(OWES_100);
      await expect(settle(tx, 100.004)).resolves.toBeUndefined();
      expect(tx.paymentDetails.create).toHaveBeenCalledTimes(1);
    });

    it('clearing exactly what is owed across several orders is accepted', async () => {
      const tx = build([
        { id: 'a', branchId: 'b1', payments: [payRow(400, 0)] },
        { id: 'b', branchId: 'b1', payments: [payRow(600, 0)] },
      ]);
      await expect(settle(tx, 1000)).resolves.toBeUndefined();
      expect(tx.paymentDetails.create).toHaveBeenCalledTimes(2);
    });

    it('does nothing at all for an amount of 0', async () => {
      const tx = build([]);
      await settle(tx, 0);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.order.findMany).not.toHaveBeenCalled();
    });
  });
});
