import { Prisma } from '@prisma/client';
import { assertAppointmentCancelAllowedInTx } from './appointment-cancel-guard.util';

/**
 * Unit tests of the cancel guard against a hand-made transaction. The database behaviour (real locks, real invoice
 * links, RLS) is proved in test/order-price-sync/appointment-cancel-guard.e2e-spec.ts.
 */
interface FakeOpts {
  order?: { id: string } | null;
  locked?: { status: string; cancellationCharge: number } | null;
  invoiced?: boolean;
  sums?: { paid?: number; refund?: number; refundCharge?: number };
}

interface FindArgs {
  where: Record<string, unknown>;
  select?: Record<string, unknown>;
}

const make = (o: FakeOpts = {}) => {
  const calls: string[] = [];
  const findFirstOrder = jest.fn((args: FindArgs) => {
    // first call looks the order up; the second re-reads it after the lock
    if (args.select?.status) {
      calls.push('read-locked-order');
      return Promise.resolve(
        o.locked === undefined
          ? { status: 'APPOINTMENT', cancellationCharge: 0 }
          : o.locked,
      );
    }
    calls.push('find-order');
    return Promise.resolve(o.order === undefined ? { id: 'o1' } : o.order);
  });
  const tx = {
    order: { findFirst: findFirstOrder },
    $queryRaw: jest.fn(() => {
      calls.push('lock');
      return Promise.resolve([]);
    }),
    invoiceSourceOrder: {
      findFirst: jest.fn(() => {
        calls.push('invoice-check');
        return Promise.resolve(o.invoiced ? { id: 'l1' } : null);
      }),
    },
    paymentDetails: {
      aggregate: jest.fn(() => {
        calls.push('sum-money');
        return Promise.resolve({
          _sum: {
            paidAmount: o.sums?.paid ?? 0,
            refundAmount: o.sums?.refund ?? 0,
            refundCharge: o.sums?.refundCharge ?? 0,
          },
        });
      }),
    },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, calls, raw: tx };
};
const run = (
  tx: Prisma.TransactionClient,
  target: { appointmentId?: string; orderId?: string } = {
    appointmentId: 'a1',
  },
) => assertAppointmentCancelAllowedInTx(tx, 't1', target);
const codeOf = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { errorCode?: string }) => e.errorCode ?? 'NO_CODE',
  );

describe('assertAppointmentCancelAllowedInTx', () => {
  it('passes without touching anything when the appointment has no order', async () => {
    const { tx, calls } = make({ order: null });
    await expect(run(tx)).resolves.toBeUndefined();
    expect(calls).toEqual(['find-order']);
  });

  it('takes the order row lock BEFORE it reads the invoice link or the money', async () => {
    const { tx, calls } = make();
    await run(tx);
    expect(calls).toEqual([
      'find-order',
      'lock',
      'read-locked-order',
      'invoice-check',
      'sum-money',
    ]);
  });

  it('passes for an order that is already CANCELLED (Billings already handled the money) and checks nothing more', async () => {
    const { tx, calls } = make({
      locked: { status: 'CANCELLED', cancellationCharge: 0 },
      sums: { paid: 500 },
    });
    await expect(run(tx)).resolves.toBeUndefined();
    expect(calls).not.toContain('invoice-check');
    expect(calls).not.toContain('sum-money');
  });

  it('passes when the order vanished between the lookup and the lock', async () => {
    const { tx } = make({ locked: null });
    await expect(run(tx)).resolves.toBeUndefined();
  });

  it('refuses an invoiced order as APPOINTMENT_CANCEL_INVOICED and never reads the money', async () => {
    const { tx, calls } = make({ invoiced: true, sums: { paid: 400 } });
    expect(await codeOf(run(tx))).toBe('APPOINTMENT_CANCEL_INVOICED');
    expect(calls).not.toContain('sum-money');
  });

  it('refuses an order that holds money as APPOINTMENT_CANCEL_HOLDS_MONEY and reports the amount held', async () => {
    const { tx } = make({ sums: { paid: 400 } });
    const err = await run(tx).then(
      () => null,
      (e: { errorCode?: string; context?: { held?: number } }) => e,
    );
    expect(err?.errorCode).toBe('APPOINTMENT_CANCEL_HOLDS_MONEY');
    expect(err?.context?.held).toBe(400);
  });

  it.each([
    ['nothing paid', { paid: 0 }],
    ['paid and fully refunded', { paid: 300, refund: 300 }],
    [
      'paid, refunded with a refund charge',
      { paid: 300, refund: 200, refundCharge: 100 },
    ],
    ['refunds larger than paid never go negative', { paid: 100, refund: 300 }],
  ])('passes when %s', async (_label, sums) => {
    const { tx } = make({ sums });
    await expect(run(tx)).resolves.toBeUndefined();
  });

  it('refuses a part-refunded order for the part still held', async () => {
    const { tx } = make({ sums: { paid: 300, refund: 100 } });
    expect(await codeOf(run(tx))).toBe('APPOINTMENT_CANCEL_HOLDS_MONEY');
  });

  it('counts a retained cancellation charge as not held (paid 300, charge 300 = nothing to refund)', async () => {
    const { tx } = make({
      locked: { status: 'APPOINTMENT', cancellationCharge: 300 },
      sums: { paid: 300 },
    });
    await expect(run(tx)).resolves.toBeUndefined();
  });

  it('looks the order up by appointment id, or by order id for the collection screen', async () => {
    const a = make();
    await run(a.tx, { appointmentId: 'a1' });
    expect(a.raw.order.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      appointmentId: 'a1',
    });
    const b = make();
    await run(b.tx, { orderId: 'o9' });
    expect(b.raw.order.findFirst.mock.calls[0]?.[0]?.where).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      id: 'o9',
    });
  });

  it('scopes the invoice link and the money to the tenant and ignores deleted rows', async () => {
    const { tx, raw } = make();
    await run(tx);
    expect(
      (
        raw.invoiceSourceOrder.findFirst.mock.calls as unknown as FindArgs[][]
      )[0]?.[0]?.where,
    ).toMatchObject({
      tenantId: 't1',
      orderId: 'o1',
      deletedAt: null,
      invoice: { deletedAt: null },
    });
    expect(
      (
        raw.paymentDetails.aggregate.mock.calls as unknown as FindArgs[][]
      )[0]?.[0]?.where,
    ).toMatchObject({
      tenantId: 't1',
      orderId: 'o1',
      deletedAt: null,
    });
  });
});
