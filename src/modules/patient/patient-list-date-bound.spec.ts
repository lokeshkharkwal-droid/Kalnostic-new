import { localDayBound } from './patient.service';

describe('localDayBound (patient list Reg. Date Range)', () => {
  it('reads a bare day as business-local 00:00 for the lower bound', () => {
    // 2026-12-20 00:00 IST = 2026-12-19 18:30 UTC
    expect(
      localDayBound('2026-12-20', 'start', 'Asia/Kolkata').toISOString(),
    ).toBe('2026-12-19T18:30:00.000Z');
  });

  it('reads a bare day as business-local 23:59:59.999 for the upper bound (inclusive)', () => {
    // 2026-12-20 23:59:59.999 IST = 2026-12-20 18:29:59.999 UTC
    expect(
      localDayBound('2026-12-20', 'end', 'Asia/Kolkata').toISOString(),
    ).toBe('2026-12-20T18:29:59.999Z');
  });

  it('keeps a same-day range non-empty: start < end', () => {
    const from = localDayBound('2026-12-20', 'start', 'Asia/Kolkata');
    const to = localDayBound('2026-12-20', 'end', 'Asia/Kolkata');
    expect(to.getTime() - from.getTime()).toBe(24 * 3600 * 1000 - 1);
  });

  it('passes a full ISO instant through unchanged', () => {
    expect(
      localDayBound(
        '2026-12-20T10:00:00.000Z',
        'end',
        'Asia/Kolkata',
      ).toISOString(),
    ).toBe('2026-12-20T10:00:00.000Z');
  });
});
