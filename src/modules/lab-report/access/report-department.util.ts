import { Prisma } from '@prisma/client';

/**
 * The reports a user with these departments may see and act on. A report whose department is unassigned is
 * open to everyone, and a user mapped to no department is unrestricted. A report another branch is performing
 * takes its department from the performing branch's catalogue entry.
 *
 * @param scopeIds the caller's department ids (empty = unrestricted)
 */
export function reportDepartmentWhere(
  scopeIds: string[],
): Prisma.LabReportWhereInput {
  if (scopeIds.length === 0) return {};
  const allowed = [{ departmentId: null }, { departmentId: { in: scopeIds } }];
  return {
    OR: [
      { performingBranchLabTestId: null, OR: allowed },
      {
        performingBranchLabTestId: { not: null },
        performingEntry: { is: { OR: allowed } },
      },
    ],
  };
}
