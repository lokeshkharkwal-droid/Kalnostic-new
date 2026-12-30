import {
  worklistRowBranchWhere,
  WorklistBranchScope,
} from './access/worklist-branch-scope';
import { reportDepartmentWhere } from './access/report-department.util';

/** The review lists (critical, out of range, delta, scheduled, re-run) share one filter. */
describe('worklistRowBranchWhere and departments', () => {
  const scope = (departmentIds?: string[]): WorklistBranchScope => ({
    rules: [{ branchId: 'A', statuses: 'ALL' }],
    ...(departmentIds ? { departmentIds } : {}),
  });

  it.each([undefined, []])('adds nothing for departments %p', (ids) => {
    expect(worklistRowBranchWhere(scope(ids))).not.toHaveProperty('AND');
  });

  it('adds the department rule beside the branch rule, keeping both', () => {
    const where = worklistRowBranchWhere(scope(['d1']));
    expect(where.OR).toHaveLength(1);
    expect(where.AND).toEqual([
      { labReport: { is: reportDepartmentWhere(['d1']) } },
    ]);
  });
});
