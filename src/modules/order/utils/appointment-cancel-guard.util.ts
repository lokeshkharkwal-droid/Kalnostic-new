import { OrderStatus, Prisma } from '@prisma/client';
import { computeEffectivePaid } from '../entities/order.entity';
import {
  AppointmentCancelHoldsMoneyException,
  AppointmentCancelInvoicedException,
} from '../exceptions/order.exceptions';

/** Which appointment order to check: by the appointment's id, or by the order's id. */
export interface AppointmentCancelTarget {
  /** The appointment being cancelled (the Appointments status route). */
  appointmentId?: string;
  /** The order of the appointment being cancelled (the home-visit collection screen). */
  orderId?: string;
}

/**
 * The one rule behind "may this appointment be cancelled without a refund step?". Cancelling an appointment from the
 * Appointments status route or from the home-visit collection screen changes only the appointment: the order stays, the
 * money stays on it, no refund is booked, and the cancelled appointment then drops out of the Outstanding report and the
 * dashboard, so nobody would ever see that money again. Billings → Cancel Order cancels the order AND the appointment and
 * books the refund, so an appointment that holds money (or sits on an invoice) must be cancelled there.
 *
 * Must run INSIDE the caller's transaction. It takes the order row lock FIRST (`FOR UPDATE`, the same first lock as
 * `OrderService.cancel`, so the two paths queue behind each other instead of deadlocking), and only then reads the money
 * and the invoice link, so a payment or an invoice committed a moment earlier is always seen.
 *
 * Passes (does nothing) when:
 * - the appointment has no order (nothing to protect), or
 * - the order is already CANCELLED (Billings cancel already handled the money; a repeat cancel is harmless), or
 * - the order is on no active invoice and the money still held is zero. Held money is the effective paid amount: paid,
 *   less the cancellation charge, less refunds and refund charges (so an order paid and then fully refunded passes).
 *
 * @param tx the caller's tenant transaction
 * @param tenantId tenant scope
 * @param target the appointment (or its order) being cancelled
 * @throws AppointmentCancelInvoicedException (409) when the order is on an active invoice (checked first: an invoiced
 *   order is immutable whatever it holds)
 * @throws AppointmentCancelHoldsMoneyException (409) when the order still holds money
 */
export async function assertAppointmentCancelAllowedInTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  target: AppointmentCancelTarget,
): Promise<void> {
  const order = await tx.order.findFirst({
    where: {
      tenantId,
      deletedAt: null,
      ...(target.appointmentId
        ? { appointmentId: target.appointmentId }
        : { id: target.orderId ?? '' }),
    },
    select: { id: true },
  });
  if (!order) return;

  // Lock first, read after: a payment or invoice that committed before this lock is counted below.
  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id} AND tenant_id = ${tenantId} FOR UPDATE`;
  const locked = await tx.order.findFirst({
    where: { id: order.id, tenantId, deletedAt: null },
    select: { status: true, cancellationCharge: true },
  });
  if (!locked || locked.status === OrderStatus.CANCELLED) return;

  // Same definition of "on an invoice" as OrderService.assertNotInvoiced (cancelling an invoice soft-deletes the link).
  const invoiced = await tx.invoiceSourceOrder.findFirst({
    where: {
      tenantId,
      orderId: order.id,
      deletedAt: null,
      invoice: { deletedAt: null },
    },
    select: { id: true },
  });
  if (invoiced) throw new AppointmentCancelInvoicedException(order.id);

  const sums = await tx.paymentDetails.aggregate({
    where: { orderId: order.id, tenantId, deletedAt: null },
    _sum: { paidAmount: true, refundAmount: true, refundCharge: true },
  });
  const held = computeEffectivePaid(
    Number(sums._sum.paidAmount ?? 0),
    Number(locked.cancellationCharge ?? 0),
    Number(sums._sum.refundAmount ?? 0),
    Number(sums._sum.refundCharge ?? 0),
  );
  if (held > 0) throw new AppointmentCancelHoldsMoneyException(order.id, held);
}
