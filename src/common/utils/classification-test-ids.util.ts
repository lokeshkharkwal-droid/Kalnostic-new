import type { PrismaService } from '../../prisma/prisma.service';

/**
 * Ids of the tests (`LabTest.id`, which is what a sample and a lab report keep in `labTestId`) that
 * sit in the chosen category / subcategory. A test's classification lives on the
 * tenant test AND on each branch's copy (and may differ), so both are read: a test
 * counts when either says it belongs. An empty list means no such test.
 *
 * Shared by the Accession lists and the Technician worklist, so the Category / Sub-category
 * filters mean the same thing on every screen.
 * @param prisma the Prisma service (`withTenant` sets the RLS tenant)
 * @param tenantId tenant scope
 * @param categoryId the category asked for (optional)
 * @param subCategoryId the sub-category asked for (optional)
 * @returns the matching `LabTest.id`s (no duplicates)
 */
export async function labTestIdsInClassification(
  prisma: Pick<PrismaService, 'withTenant'>,
  tenantId: string,
  categoryId?: string,
  subCategoryId?: string,
): Promise<string[]> {
  const classification = {
    ...(categoryId ? { categoryId } : {}),
    ...(subCategoryId ? { subCategoryId } : {}),
  };
  return prisma.withTenant(tenantId, async (tx) => {
    const [tenantTests, branchCopies] = await Promise.all([
      tx.labTest.findMany({
        where: { tenantId, deletedAt: null, ...classification },
        select: { id: true },
      }),
      tx.branchLabTest.findMany({
        where: {
          tenantId,
          deletedAt: null,
          sourceLabTestId: { not: null },
          ...classification,
        },
        select: { sourceLabTestId: true },
      }),
    ]);
    return [
      ...new Set([
        ...tenantTests.map((t) => t.id),
        ...branchCopies.map((b) => b.sourceLabTestId as string),
      ]),
    ];
  });
}
