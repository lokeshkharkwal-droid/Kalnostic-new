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
