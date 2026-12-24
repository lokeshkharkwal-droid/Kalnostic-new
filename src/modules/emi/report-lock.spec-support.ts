/**
 * Test support for the EMI specs: the analyzer fill now locks the order's reports and re-reads their status first (W7), so every
 * fake transaction needs the lock query, a report re-read and a history write. This adds them in place, without touching what the
 * spec already set up: the re-read answers from the SAME order the fake already returns (so each report's status/lock flag is
 * whatever the spec put there), unless a test sets `tx.labReport.findMany` itself afterwards.
 */
type Mock = jest.Mock;
interface FakeOrder {
  items: Array<{
    labReports: Array<{ id: string; status: string; isLocked: boolean }>;
  }>;
}
interface FakeTx {
  order: { findFirst: Mock };
  labReport: Record<string, Mock>;
  labReportResultValue: Record<string, Mock>;
  [key: string]: unknown;
}

/**
 * Add the lock / re-read / history fakes to a fake transaction (idempotent).
 * @param tx the spec's fake transaction client
 * @returns the same object
 */
export function withReportLockFakes<T>(tx: T): T {
  const t = tx as unknown as FakeTx;
  t.$queryRaw ??= jest.fn().mockResolvedValue([]);
  t.labReport.findMany ??= jest.fn(async () => {
    const order = (await t.order.findFirst()) as FakeOrder | null;
    return (order?.items ?? []).flatMap((i) =>
      i.labReports.map((r) => ({
        id: r.id,
        status: r.status,
        isLocked: r.isLocked,
      })),
    );
  });
  t.labReportResultValue.findMany ??= jest.fn().mockResolvedValue([]);
  t.labReportHistory ??= { create: jest.fn().mockResolvedValue({}) };
  return tx;
}
