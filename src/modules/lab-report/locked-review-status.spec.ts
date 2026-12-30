import { LabReportLockedException } from './exceptions/lab-report.exceptions';
import { assertReportWritable } from './utils/sent-out-report.util';

/** The rule behind every "progress a review entry" call: a locked test takes no status change (D-02). */
describe('assertReportWritable with refuseLocked', () => {
  const db = (isLocked: boolean) =>
    ({
      labReport: {
        findFirst: jest
          .fn()
          // first read: is the order cancelled; second: the report itself
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            status: 'RESULT_DONE',
            isLocked,
            branchId: null,
            orderItemId: 'oi1',
            memberBranchLabTestId: null,
            labTestId: 't1',
            orderItem: { deletedAt: null },
          }),
      },
    }) as unknown as Parameters<typeof assertReportWritable>[0];

  it('refuses a locked report', async () => {
    await expect(
      assertReportWritable(db(true), 't', 'r', { refuseLocked: true }),
    ).rejects.toBeInstanceOf(LabReportLockedException);
  });

  it('allows an unlocked one', async () => {
    await expect(
      assertReportWritable(db(false), 't', 'r', { refuseLocked: true }),
    ).resolves.toBeUndefined();
  });

  it('leaves callers that did not ask for the lock rule unchanged', async () => {
    await expect(
      assertReportWritable(db(true), 't', 'r'),
    ).resolves.toBeUndefined();
  });
});
