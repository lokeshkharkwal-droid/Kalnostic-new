import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  deriveReportStatus,
  type OrderReportStatus,
} from './derive-report-status.util';

/**
 * Ids of the orders (among those matching `orderScope`) whose overall report status
 * is `status` - the Order Console's "Order Status". The rule is `deriveReportStatus`
 * itself, run over each candidate order, instead of a second hand-written copy that
 * could drift (it needs each panel's real member count, which no relation filter
 * can express). Bill-only items never enter the lab workflow, so - as in the Order
 * Console - they are left out of the derivation.
 *
 * Shared by the Accession lists and the Technician worklist.
 * @param prisma the Prisma service (`withTenant` sets the RLS tenant)
 * @param tenantId tenant scope
 * @param orderScope which orders the screen can show (added to the tenant / not-deleted
 *   conditions); keep it as narrow as the screen allows, because every candidate is derived
 * @param status the overall status asked for
 * @returns the matching order ids (empty = no order has that status)
 */
export async function orderIdsWithOrderStatus(
  prisma: Pick<PrismaService, 'withTenant'>,
  tenantId: string,
  orderScope: Prisma.OrderWhereInput,
  status: OrderReportStatus,
): Promise<string[]> {
  return (await splitOrdersByOrderStatus(prisma, tenantId, orderScope, status))
    .matching;
}

/**
 * Same examination as {@link orderIdsWithOrderStatus}, but returns both halves of the candidates: the orders
 * that have `status` and the ones that do not. A caller that must put the ids into one database list (limit
 * 32,767 values) can then send whichever half is smaller.
 * @param prisma the Prisma service (`withTenant` sets the RLS tenant)
 * @param tenantId tenant scope
 * @param orderScope which orders the screen can show
 * @param status the overall status asked for
 */
export async function splitOrdersByOrderStatus(
  prisma: Pick<PrismaService, 'withTenant'>,
  tenantId: string,
  orderScope: Prisma.OrderWhereInput,
  status: OrderReportStatus,
): Promise<{ matching: string[]; other: string[] }> {
  return prisma.withTenant(tenantId, async (tx) => {
    const candidates = await tx.order.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...orderScope,
      },
      select: {
        id: true,
        items: {
          where: { deletedAt: null },
          select: {
            branchLabTest: { select: { isBillOnlyTest: true } },
            branchLabPanel: { select: { id: true, isBillOnlyTest: true } },
            labReports: {
              where: { deletedAt: null },
              select: {
                status: true,
                memberBranchLabTestId: true,
                lastReleasedVersionId: true,
              },
            },
          },
        },
      },
    });
    const workflowItems = (c: (typeof candidates)[number]) =>
      c.items.filter(
        (it) =>
          !it.branchLabTest?.isBillOnlyTest &&
          !it.branchLabPanel?.isBillOnlyTest,
      );
    const panelIds = [
      ...new Set(
        candidates
          .flatMap((c) => workflowItems(c).map((it) => it.branchLabPanel?.id))
          .filter((id): id is string => id != null),
      ),
    ];
    const panelMemberCounts = new Map<string, number>();
    if (panelIds.length > 0) {
      const members = await tx.branchLabPanelTest.findMany({
        where: { branchLabPanelId: { in: panelIds }, deletedAt: null },
        select: { branchLabPanelId: true },
      });
      for (const m of members) {
        panelMemberCounts.set(
          m.branchLabPanelId,
          (panelMemberCounts.get(m.branchLabPanelId) ?? 0) + 1,
        );
      }
    }
    const matching: string[] = [];
    const other: string[] = [];
    for (const c of candidates) {
      const derived = deriveReportStatus(workflowItems(c), panelMemberCounts);
      (derived === status ? matching : other).push(c.id);
    }
    return { matching, other };
  });
}
