import { Prisma } from '@prisma/client';
import {
  computeEffectivePaid,
  derivePaymentStatus,
} from '../../order/entities/order.entity';
import { recomputeBillStatusInTx } from '../../order/utils/bill-status';

/**
 * Recompute an order's stored `paymentStatus` and `billStatus` from its payment
 * ledger, inside the caller's tenant transaction. This is the single rule every write
 * to an order's payment rows must end with: the ordinary payment create / edit / delete
 * / revert in `PaymentDetailsService` and the invoice receipt allocation in
 * `InvoiceAllocationService` both call it, so they can never disagree.
 *
 * `paymentStatus` = `derivePaymentStatus(net, effectivePaid)`, where net is the sum of the
 * rows' `netAmount` and effectivePaid is the money kept after cancellation charge and
 * refunds. `billStatus` is then refreshed by {@link recomputeBillStatusInTx}.
 * @param tx active tenant-scoped transaction client (from `withTenant`)
 * @param tenantId tenant scope
 * @param orderId the order whose ledger just changed
 */
export async function recomputePaymentStatusInTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  orderId: string,
): Promise<void> {
  const [agg, order] = await Promise.all([
    tx.paymentDetails.aggregate({
      where: { orderId, tenantId, deletedAt: null },
      _sum: {
        netAmount: true,
        paidAmount: true,
        refundAmount: true,
        refundCharge: true,
      },
    }),
    tx.order.findFirst({
      where: { id: orderId, tenantId },
      select: { cancellationCharge: true },
    }),
  ]);
  const net = agg._sum.netAmount?.toNumber() ?? 0;
  const effectivePaid = computeEffectivePaid(
    agg._sum.paidAmount?.toNumber() ?? 0,
    order?.cancellationCharge.toNumber() ?? 0,
    agg._sum.refundAmount?.toNumber() ?? 0,
    agg._sum.refundCharge?.toNumber() ?? 0,
  );
  await tx.order.update({
    where: { id: orderId },
    data: { paymentStatus: derivePaymentStatus(net, effectivePaid) },
  });
  // Keep the Billings list Status (badge + filter) in step with the ledger.
  await recomputeBillStatusInTx(tx, tenantId, orderId);
}
