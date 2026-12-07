import { LabReportStatus } from '@prisma/client';
import { OrderService } from './order.service';

/**
 * Which order lines the edit form must lock: a line whose report is already
 * released (Result Done, Provisional, Approved, Published, Error Reported) cannot
 * be removed. Same rule as the update guard, exposed on the get-one response.
 */
describe('OrderService - removeBlockedItemIds (edit form lock)', () => {
  const prisma = { labReport: { findMany: jest.fn() } };
  const deps = Array(14).fill(undefined) as unknown[];
  deps[0] = prisma;
  const service = new OrderService(
    ...(deps as ConstructorParameters<typeof OrderService>),
  );
  const blocked = (ids: string[]) =>
    (
      service as unknown as {
        removeBlockedItemIds: (t: string, ids: string[]) => Promise<string[]>;
      }
    ).removeBlockedItemIds('t1', ids);
  const report = (
    orderItemId: string,
    status: LabReportStatus,
    lastReleasedVersionId: string | null = null,
  ) => ({ orderItemId, status, lastReleasedVersionId });

  beforeEach(() => {
    prisma.labReport.findMany.mockReset().mockResolvedValue([]);
  });

  it('queries nothing for an order with no lines', async () => {
    expect(await blocked([])).toEqual([]);
    expect(prisma.labReport.findMany).not.toHaveBeenCalled();
  });

  it('locks only the lines whose report is released', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.RESULT_DONE),
      report('i2', LabReportStatus.PENDING),
      report('i3', LabReportStatus.APPROVED),
      report('i4', LabReportStatus.PROVISIONAL),
      report('i5', LabReportStatus.PUBLISHED),
      report('i6', LabReportStatus.ERROR_REPORTED),
      report('i7', LabReportStatus.SAVED),
      report('i8', LabReportStatus.RESULT_REJECTED),
    ]);
    expect(
      await blocked(['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'i9']),
    ).toEqual(['i1', 'i3', 'i4', 'i5', 'i6']);
  });

  it('a line with no report yet stays removable', async () => {
    expect(await blocked(['i1'])).toEqual([]);
  });

  it('a live provisional copy locks the line even when the working copy went back to Saved', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.SAVED, 'ver-1'),
    ]);
    expect(await blocked(['i1'])).toEqual(['i1']);
  });

  it('one released member of a panel line locks the whole line', async () => {
    prisma.labReport.findMany.mockResolvedValue([
      report('i1', LabReportStatus.PENDING),
      report('i1', LabReportStatus.PROVISIONAL),
    ]);
    expect(await blocked(['i1'])).toEqual(['i1']);
  });

  it('reads reports of this tenant only, not deleted', async () => {
    await blocked(['i1']);
    const arg = (
      prisma.labReport.findMany.mock.calls[0] as [
        { where: Record<string, unknown> },
      ]
    )[0];
    expect(arg.where).toMatchObject({
      tenantId: 't1',
      deletedAt: null,
      orderItemId: { in: ['i1'] },
    });
  });
});
