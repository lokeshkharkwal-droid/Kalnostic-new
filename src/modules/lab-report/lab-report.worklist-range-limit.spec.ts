import { LabReportService } from './lab-report.service';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import type { WorklistBranchScope } from './access/worklist-branch-scope';
import type { MemberEntryMatches } from './utils/member-test-match.util';
import { splitOrdersByOrderStatus } from '../../common/utils/order-overall-status.util';

jest.mock('../../common/utils/order-overall-status.util', () => ({
  splitOrdersByOrderStatus: jest.fn(),
}));

const SCOPE: WorklistBranchScope = {
  rules: [{ branchId: 'b1', statuses: 'ALL' }],
};
/** The service's own limit on one "is one of" list. */
const LIMIT = 30000;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `o${i}`);

/** Technician -> Reporting: the Order Status filter over a range with very many orders. */
describe('LabReportService — worklist Order Status range limit', () => {
  const deps = Array(11).fill(undefined) as unknown[];
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  (service as unknown as { prisma: unknown }).prisma = {};
  const resolve = (matching: number, other: number) => {
    (splitOrdersByOrderStatus as jest.Mock).mockResolvedValue({
      matching: ids(matching),
      other: ids(other),
    });
    return (
      service as unknown as {
        resolveMemberEntryMatches: (
          tenantId: string,
          scope: WorklistBranchScope,
          f: ListLabReportsDto,
        ) => Promise<MemberEntryMatches>;
      }
    ).resolveMemberEntryMatches('t1', SCOPE, { orderStatus: 'APPROVED' });
  };

  it('uses the matching orders while they fit, up to exactly the limit', async () => {
    const m = await resolve(LIMIT, LIMIT + 1);
    expect(m.orderStatusOrderIds).toHaveLength(LIMIT);
    expect(m.orderStatusExcludedOrderIds).toBeUndefined();
  });

  it('turns the list round when only the other orders fit', async () => {
    const m = await resolve(LIMIT + 1, LIMIT);
    expect(m.orderStatusExcludedOrderIds).toHaveLength(LIMIT);
    expect(m.orderStatusOrderIds).toBeUndefined();
  });

  it('refuses the range only when both halves are over the limit', async () => {
    await expect(resolve(LIMIT + 1, LIMIT + 1)).rejects.toMatchObject({
      status: 400,
      response: {
        error: { code: 'WORKLIST_ORDER_STATUS_RANGE_TOO_WIDE' },
      },
    });
  });
});
