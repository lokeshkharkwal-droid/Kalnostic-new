import {
  ReferralOrderCreditLimitException,
  ReferralReportCreditLimitException,
} from './referral-credit.exceptions';

/** The client-facing text: KaltrosException keeps it in the response body (`error.message`). */
const messageOf = (e: { getResponse(): unknown }): string =>
  (e.getResponse() as { error: { message: string } }).error.message;

/**
 * A tester could not create or update a Medicover order ("credit limit reached") although every invoice was paid: the limit also
 * counts unpaid orders that are not on an invoice yet. The message now says that, and how to clear it.
 */
describe('ReferralOrderCreditLimitException', () => {
  const e = new ReferralOrderCreditLimitException(
    'default-postpaid',
    1650,
    1000,
  );

  it('keeps its code, status and context', () => {
    expect(e.errorCode).toBe('REFERRAL_CREDIT_LIMIT_REACHED');
    expect(e.getStatus()).toBe(422);
    expect(e.context).toEqual({
      settingName: 'default-postpaid',
      outstanding: 1650,
      creditLimit: 1000,
    });
  });

  it('shows the outstanding and the limit', () => {
    expect(messageOf(e)).toContain('(1650)');
    expect(messageOf(e)).toContain('(1000)');
  });

  it('explains what counts towards the limit and how to clear it', () => {
    expect(messageOf(e)).toContain('not yet on a fully paid invoice');
    expect(messageOf(e)).toContain(
      'create an invoice for those orders in Finance',
    );
    expect(messageOf(e)).toContain('raise the credit limit');
  });
});

describe('ReferralReportCreditLimitException (unchanged)', () => {
  it('keeps its code and status', () => {
    const e = new ReferralReportCreditLimitException('s', 5, 3);
    expect(e.errorCode).toBe('REFERRAL_REPORT_CREDIT_LIMIT_BLOCKED');
    expect(e.getStatus()).toBe(403);
  });
});
