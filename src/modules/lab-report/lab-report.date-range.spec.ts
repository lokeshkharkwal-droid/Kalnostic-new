import { Prisma } from '@prisma/client';
import { LabReportService, applyB2bLabReportScope } from './lab-report.service';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import type { WorklistBranchScope } from './access/worklist-branch-scope';
import { reportDateWhere } from './utils/worklist-report-filters.util';

/** One branch granting every status: the same `branchId: 'b1'` condition as a plain single-branch request. */
const SINGLE_BRANCH: WorklistBranchScope = {
  rules: [{ branchId: 'b1', statuses: 'ALL' }],
};

/**
 * Technician → Reporting date filter. It is the day the report's sample was COLLECTED, falling back to the
 * ORDER date (`orderItem.order.orderDate`, a date-only column) for a report with no collected sample. It is NOT
 * the report's own `createdAt`, which is stamped when the sample is accepted (an order from the 5th accepted on
 * the 7th used to appear under a 6–9 filter).
 *
 * The list, the status-pill counts and the TAT analytics all build their `where` through `buildListWhere`, so
 * the rule lives there (the rule itself is `reportDateWhere`, unit-tested in `worklist-report-filters.util.spec`).
 */
describe('LabReportService — date range filter', () => {
  const deps = Array(11).fill(undefined) as unknown[];
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );

  const build = (filters: Partial<ListLabReportsDto>) =>
    (
      service as unknown as {
        buildListWhere: (
          tenantId: string,
          scope: WorklistBranchScope,
          f: ListLabReportsDto,
          scopeIds: string[],
        ) => Prisma.LabReportWhereInput;
      }
    ).buildListWhere('t1', SINGLE_BRANCH, filters, []);

  const orderOf = (where: Prisma.LabReportWhereInput) => where.orderItem?.order;

  it('applies the collection-date rule to the report (not to the order)', () => {
    const where = build({ dateFrom: '2026-10-06', dateTo: '2026-10-09' });
    expect(where.AND).toContainEqual(
      reportDateWhere('2026-10-06', '2026-10-09'),
    );
    expect(orderOf(where)?.orderDate).toBeUndefined();
  });

  it('does NOT filter on the report’s own createdAt', () => {
    const where = build({ dateFrom: '2026-10-06', dateTo: '2026-10-09' });
    expect(where.createdAt).toBeUndefined();
  });

  it('adds no date condition when no date is chosen', () => {
    const where = build({});
    expect(orderOf(where)).toBeUndefined();
    expect(where.createdAt).toBeUndefined();
    expect(JSON.stringify(where.AND ?? [])).not.toContain('collectedAt');
  });

  it('a blank date (an empty box) is no date', () => {
    const where = build({ dateFrom: '', dateTo: '' });
    expect(JSON.stringify(where.AND ?? [])).not.toContain('collectedAt');
  });

  it('shares one order condition with the other order-level filters', () => {
    const order = orderOf(
      build({
        dateFrom: '2026-10-06',
        dateTo: '2026-10-09',
        referredByDoctorId: 'doc-1',
        patientId: 'pat-1',
      }),
    );
    expect(order).toEqual({
      referredByDoctorId: 'doc-1',
      patientId: 'pat-1',
    });
  });

  it('the B2B referral-panel scope adds to the order condition without dropping the date', () => {
    const where = build({ dateFrom: '2026-10-06', dateTo: '2026-10-09' });
    applyB2bLabReportScope(where, 'panel-1');
    expect(orderOf(where)).toMatchObject({ referralPanelId: 'panel-1' });
    expect(where.AND).toContainEqual(
      reportDateWhere('2026-10-06', '2026-10-09'),
    );
  });

  it('keeps the tenant, branch and live-rows scope', () => {
    expect(
      build({ dateFrom: '2026-10-06', dateTo: '2026-10-06' }),
    ).toMatchObject({
      tenantId: 't1',
      branchId: 'b1',
      deletedAt: null,
    });
  });
});
