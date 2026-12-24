import { TestNotDeletableAfterReportException } from './order.exceptions';

/** The client-facing text: KaltrosException keeps it in the response body (`error.message`). */
const messageOf = (e: { getResponse(): unknown }): string =>
  (e.getResponse() as { error: { message: string } }).error.message;

describe('TestNotDeletableAfterReportException', () => {
  it('keeps its code and status (the screen reacts to the code) and logs the reason', () => {
    const e = new TestNotDeletableAfterReportException(
      'i1',
      'CBC',
      'SAMPLE_ACCEPTED',
    );
    expect(e.errorCode).toBe('TEST_NOT_DELETABLE_AFTER_REPORT');
    expect(e.getStatus()).toBe(422);
    expect(e.context).toEqual({
      orderItemId: 'i1',
      testName: 'CBC',
      reason: 'SAMPLE_ACCEPTED',
    });
  });

  it.each([
    ['SAMPLE_ACCEPTED', 'its sample has already been accepted'],
    ['RESULT_ENTERED', 'a result has already been entered'],
    ['REPORT_APPROVED', 'already approved or published'],
  ] as const)('%s gets its own wording', (reason, text) => {
    const m = messageOf(
      new TestNotDeletableAfterReportException('i1', 'CBC', reason),
    );
    expect(m).toContain('The test "CBC" cannot be removed because');
    expect(m).toContain(text);
  });

  it('falls back to the old wording when no reason is given, and names an unnamed line', () => {
    const m = messageOf(new TestNotDeletableAfterReportException('i1', null));
    expect(m).toContain('The test "selected test"');
    expect(m).toContain('its report is already filled or generated');
  });
});
