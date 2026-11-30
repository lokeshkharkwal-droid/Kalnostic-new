import { startOfDayInZone, startOfMonthInZone } from './zoned-date.util';

describe('zoned-date.util', () => {
  describe('startOfMonthInZone', () => {
    it('starts the month at local midnight (India is UTC+5:30)', () => {
      // 15 Nov 2026, 10:00 UTC = 15:30 in India.
      const start = startOfMonthInZone(
        new Date('2026-11-15T10:00:00.000Z'),
        'Asia/Kolkata',
      );
      // 1 Nov 00:00 India = 31 Oct 18:30 UTC.
      expect(start.toISOString()).toBe('2026-10-31T18:30:00.000Z');
    });

    it('uses the lab clock at the month boundary, not the server clock', () => {
      // 30 Nov 2026, 20:00 UTC = 1 Dec 01:30 in India, so it is already December there.
      const start = startOfMonthInZone(
        new Date('2026-11-30T20:00:00.000Z'),
        'Asia/Kolkata',
      );
      expect(start.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    });

    it('is the 1st at 00:00 UTC for a UTC lab', () => {
      const start = startOfMonthInZone(
        new Date('2026-11-15T10:00:00.000Z'),
        'UTC',
      );
      expect(start.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    });

    it('works in a zone behind UTC (New York is UTC-5 in November)', () => {
      const start = startOfMonthInZone(
        new Date('2026-11-15T10:00:00.000Z'),
        'America/New_York',
      );
      expect(start.toISOString()).toBe('2026-11-01T04:00:00.000Z');
    });
  });

  describe('startOfDayInZone', () => {
    it('starts the day at local midnight', () => {
      const start = startOfDayInZone(
        new Date('2026-11-15T10:00:00.000Z'),
        'Asia/Kolkata',
      );
      expect(start.toISOString()).toBe('2026-11-14T18:30:00.000Z');
    });

    it('moves to the next day once the lab clock passes midnight', () => {
      // 14 Nov 19:00 UTC = 15 Nov 00:30 in India.
      const start = startOfDayInZone(
        new Date('2026-11-14T19:00:00.000Z'),
        'Asia/Kolkata',
      );
      expect(start.toISOString()).toBe('2026-11-14T18:30:00.000Z');
    });
  });
});

describe('zoned-date.util edge cases', () => {
  const iso = (d: Date) => d.toISOString();

  describe('zones with unusual offsets', () => {
    it('handles a 45-minute offset (Nepal, UTC+5:45)', () => {
      const now = new Date('2026-11-15T10:00:00.000Z');
      expect(iso(startOfMonthInZone(now, 'Asia/Kathmandu'))).toBe(
        '2026-10-31T18:15:00.000Z',
      );
    });

    it('handles summer time in the southern hemisphere (Auckland, UTC+13 in November)', () => {
      const now = new Date('2026-11-15T10:00:00.000Z');
      expect(iso(startOfMonthInZone(now, 'Pacific/Auckland'))).toBe(
        '2026-10-31T11:00:00.000Z',
      );
    });

    it('handles the furthest-ahead zone (Kiritimati, UTC+14): it is already the next day', () => {
      const now = new Date('2026-11-15T10:00:00.000Z'); // 16 Nov 00:00 there
      expect(iso(startOfDayInZone(now, 'Pacific/Kiritimati'))).toBe(
        '2026-11-15T10:00:00.000Z',
      );
      expect(iso(startOfMonthInZone(now, 'Pacific/Kiritimati'))).toBe(
        '2026-10-31T10:00:00.000Z',
      );
    });
  });

  describe('calendar boundaries', () => {
    it('crosses the year end on the lab clock (India is already 1 Jan)', () => {
      const now = new Date('2026-12-31T20:00:00.000Z'); // 1 Jan 01:30 in India
      expect(iso(startOfMonthInZone(now, 'Asia/Kolkata'))).toBe(
        '2026-12-31T18:30:00.000Z',
      );
      expect(iso(startOfDayInZone(now, 'Asia/Kolkata'))).toBe(
        '2026-12-31T18:30:00.000Z',
      );
    });

    it('stays in the old year for a lab that is behind UTC (Los Angeles is still 31 Dec)', () => {
      const now = new Date('2027-01-01T03:00:00.000Z'); // 31 Dec 19:00 PST
      expect(iso(startOfMonthInZone(now, 'America/Los_Angeles'))).toBe(
        '2026-12-01T08:00:00.000Z',
      );
      expect(iso(startOfDayInZone(now, 'America/Los_Angeles'))).toBe(
        '2026-12-31T08:00:00.000Z',
      );
    });

    it('handles 29 February in a leap year', () => {
      const now = new Date('2028-02-29T12:00:00.000Z');
      expect(iso(startOfMonthInZone(now, 'UTC'))).toBe(
        '2028-02-01T00:00:00.000Z',
      );
      expect(iso(startOfDayInZone(now, 'UTC'))).toBe(
        '2028-02-29T00:00:00.000Z',
      );
    });

    it('a moment exactly at local midnight belongs to the NEW day and month', () => {
      const now = new Date('2026-11-30T18:30:00.000Z'); // 1 Dec 00:00:00 in India
      expect(iso(startOfMonthInZone(now, 'Asia/Kolkata'))).toBe(
        '2026-11-30T18:30:00.000Z',
      );
      expect(iso(startOfDayInZone(now, 'Asia/Kolkata'))).toBe(
        '2026-11-30T18:30:00.000Z',
      );
    });

    it('one millisecond earlier still belongs to the previous month', () => {
      const now = new Date('2026-11-30T18:29:59.999Z'); // 30 Nov 23:59:59.999 in India
      expect(iso(startOfMonthInZone(now, 'Asia/Kolkata'))).toBe(
        '2026-10-31T18:30:00.000Z',
      );
    });
  });

  describe('daylight saving time', () => {
    it('uses winter time for 1 March in New York even though summer time starts a week later', () => {
      const now = new Date('2026-03-15T12:00:00.000Z'); // already EDT
      expect(iso(startOfMonthInZone(now, 'America/New_York'))).toBe(
        '2026-03-01T05:00:00.000Z', // 1 Mar 00:00 EST (UTC-5)
      );
    });

    it('uses summer time for 1 November in New York (it ends later that same day)', () => {
      const now = new Date('2026-11-15T12:00:00.000Z');
      expect(iso(startOfMonthInZone(now, 'America/New_York'))).toBe(
        '2026-11-01T04:00:00.000Z', // 1 Nov 00:00 EDT (UTC-4)
      );
    });

    it('a day that has 25 hours still starts at local midnight (London, end of summer time)', () => {
      const now = new Date('2026-10-25T12:00:00.000Z'); // the clocks went back that night
      expect(iso(startOfDayInZone(now, 'Europe/London'))).toBe(
        '2026-10-24T23:00:00.000Z', // 25 Oct 00:00 BST (UTC+1)
      );
    });
  });

  it('refuses a time zone that does not exist (the Home page only ever passes a validated one)', () => {
    expect(() =>
      startOfMonthInZone(new Date('2026-11-15T10:00:00.000Z'), 'Not/AZone'),
    ).toThrow();
  });
});
