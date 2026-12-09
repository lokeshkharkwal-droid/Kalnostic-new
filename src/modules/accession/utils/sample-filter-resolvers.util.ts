import { LabReportStatus, Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { OrderReportStatus } from '../../../common/utils/derive-report-status.util';
import { labTestIdsInClassification } from '../../../common/utils/classification-test-ids.util';
import { orderIdsWithOrderStatus } from '../../../common/utils/order-overall-status.util';
import type { ResolvedSampleFilters } from './sample-filters.util';
import { reportForSample, type OverviewReportRef } from './order-overview.util';
import { loadSampleReportLinks } from './sample-report-links.util';

/** The filters that need an extra query before the list query (see {@link ResolvedSampleFilters}). */
export interface AsyncSampleFilters {
  categoryId?: string;
  subCategoryId?: string;
  reportStatus?: LabReportStatus;
  orderStatus?: OrderReportStatus;
}

/**
 * The filters a plain relation condition cannot express (see {@link ResolvedSampleFilters}),
 * resolved with one tenant-scoped query each. Shared by the In-House list and the transfer
 * queues so a filter means the same thing on every screen.
 * @param prisma the Prisma service (`withTenant` sets the RLS tenant)
 * @param tenantId tenant scope
 * @param filters the filters asked for (any subset)
 * @param sampleScope which samples the screen can show; limits the reports / orders that are
 *   read (In-House: this branch's samples; a transfer queue: samples with a transfer in it)
 */
export async function resolveAsyncSampleFilters(
  prisma: Pick<PrismaService, 'withTenant'>,
  tenantId: string,
  filters: AsyncSampleFilters,
  sampleScope: Prisma.OrderSampleWhereInput,
): Promise<ResolvedSampleFilters> {
  const resolved: ResolvedSampleFilters = {};
  if (filters.categoryId || filters.subCategoryId) {
    resolved.labTestIds = await labTestIdsInClassification(
      prisma,
      tenantId,
      filters.categoryId,
      filters.subCategoryId,
    );
  }
  if (filters.reportStatus) {
    resolved.reportStatusSampleIds = await sampleIdsWithReportStatus(
      prisma,
      tenantId,
      sampleScope,
      filters.reportStatus,
    );
  }
  if (filters.orderStatus) {
    resolved.orderStatusOrderIds = await orderIdsWithOrderStatus(
      prisma,
      tenantId,
      { orderSamples: { some: sampleScope } },
      filters.orderStatus,
    );
  }
  return resolved;
}

/**
 * Ids of the samples (within `sampleScope`) whose report has `status`. A report belongs to an order
 * line (a whole test) or, for a panel, to one member test of it, and the sample of that member must
 * match ITS OWN report - two columns a relation filter cannot compare - so the matching reports are
 * read first and each candidate sample is matched to them in code (`reportForSample`). A sample that
 * was sent on is matched through the chain of its copies too: the report follows the test to the
 * receiving branch and is re-pointed at that branch's own copy of the test, so the sender's sample
 * alone would no longer find it. A sample with no report yet matches none.
 */
async function sampleIdsWithReportStatus(
  prisma: Pick<PrismaService, 'withTenant'>,
  tenantId: string,
  sampleScope: Prisma.OrderSampleWhereInput,
  status: LabReportStatus,
): Promise<string[]> {
  return prisma.withTenant(tenantId, async (tx) => {
    const ownSample = { is: sampleScope };
    const reports: OverviewReportRef[] = await tx.labReport.findMany({
      where: {
        tenantId,
        deletedAt: null,
        status,
        orderItem: {
          orderSampleTests: {
            some: { deletedAt: null, sample: ownSample },
          },
        },
      },
      select: {
        id: true,
        status: true,
        branchId: true,
        orderItemId: true,
        labTestId: true,
        memberBranchLabTestId: true,
      },
    });
    if (reports.length === 0) return [];

    // the samples in scope that sit on a reported order line
    const candidates = await tx.orderSampleTest.findMany({
      where: {
        tenantId,
        deletedAt: null,
        orderItemId: { in: [...new Set(reports.map((r) => r.orderItemId))] },
        sample: ownSample,
      },
      select: { sampleId: true },
    });
    const candidateIds = [...new Set(candidates.map((c) => c.sampleId))];
    const { linksBySample } = await loadSampleReportLinks(
      tx,
      tenantId,
      candidateIds,
    );
    return candidateIds.filter(
      (id) =>
        reportForSample(linksBySample.get(id) ?? [], reports, null) !== null,
    );
  });
}
