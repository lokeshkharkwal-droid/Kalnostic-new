import { fromBranchLocalInstant } from './tat-working-time.util';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Prisma-compatible bounds for a DateTime column. */
export interface DateRangeBounds {
  gte?: Date;
  lt?: Date;
  lte?: Date;
}

/**
 * Turn a list screen's date-range filter into bounds for a **timestamp** column
 * (one that carries a time of day, e.g. `createdAt`, `sendDate`).
 *
 * The date picker sends plain days (`2026-10-06`). Read as an instant that is
 * 00:00 UTC, so using it as an inclusive upper bound drops the whole end day —
 * a single-day range matched nothing. A day-only `dateTo` therefore means "up to
 * the end of that day" (exclusive start of the next day). A value that already
 * carries a time is a precise instant and is kept as a plain inclusive bound.
 *
 * Do NOT use this for `@db.Date` columns such as `orders.order_date`: they have
 * no time part, so `lte dateTo` is already inclusive there.
 *
 * Returns `undefined` when neither bound is set.
 */
export function timestampRange(
  dateFrom?: string,
  dateTo?: string,
): DateRangeBounds | undefined {
  if (!dateFrom && !dateTo) return undefined;
  const bounds: DateRangeBounds = {};
  if (dateFrom) bounds.gte = new Date(dateFrom);
  if (dateTo) {
    if (DATE_ONLY.test(dateTo)) {
      const nextDay = new Date(`${dateTo}T00:00:00.000Z`);
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      bounds.lt = nextDay;
    } else {
      bounds.lte = new Date(dateTo);
    }
  }
  return bounds;
}

/**
 * Like {@link timestampRange}, but a plain day (`2026-12-08`) means that day on the LAB's clock in `timeZone`
 * (an IANA zone such as `Asia/Kolkata`), not the UTC day: 08/12 00:00 to 09/12 00:00 local. A collection at
 * 00:30 IST therefore belongs to its own day instead of the day before. A value that already carries a time
 * is a precise instant and is kept as it is. A null / empty zone behaves exactly like {@link timestampRange}.
 *
 * @param dateFrom first day (`YYYY-MM-DD`) or an instant
 * @param dateTo last day (`YYYY-MM-DD`, inclusive) or an instant
 * @param timeZone the lab's IANA time zone
 */
export function timestampRangeInZone(
  dateFrom: string | undefined,
  dateTo: string | undefined,
  timeZone: string | null | undefined,
): DateRangeBounds | undefined {
  if (!timeZone) return timestampRange(dateFrom, dateTo);
  if (!dateFrom && !dateTo) return undefined;
  const localMidnight = (day: string, plusDays: number): Date => {
    const wall = new Date(`${day}T00:00:00.000Z`);
    wall.setUTCDate(wall.getUTCDate() + plusDays);
    return fromBranchLocalInstant(wall, timeZone);
  };
  const bounds: DateRangeBounds = {};
  if (dateFrom) {
    bounds.gte = DATE_ONLY.test(dateFrom)
      ? localMidnight(dateFrom, 0)
      : new Date(dateFrom);
  }
  if (dateTo) {
    if (DATE_ONLY.test(dateTo)) bounds.lt = localMidnight(dateTo, 1);
    else bounds.lte = new Date(dateTo);
  }
  return bounds;
}

/**
 * Turn a list screen's date-range filter into inclusive bounds for a
 * **date-only** column (`@db.Date`, e.g. `orders.order_date`) — the counterpart
 * of {@link timestampRange}.
 *
 * A date-only column has no time of day, so both ends are plain inclusive days.
 * Only the calendar day as written is used (`2026-10-06` or the day part of
 * `2026-10-06T…`), never converted through a time zone, so the day the user
 * picked is the day that is compared.
 *
 * Returns `undefined` when neither bound is set.
 */
export function dateOnlyRange(
  dateFrom?: string,
  dateTo?: string,
): Pick<DateRangeBounds, 'gte' | 'lte'> | undefined {
  if (!dateFrom && !dateTo) return undefined;
  const day = (value: string) =>
    new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  const bounds: Pick<DateRangeBounds, 'gte' | 'lte'> = {};
  if (dateFrom) bounds.gte = day(dateFrom);
  if (dateTo) bounds.lte = day(dateTo);
  return bounds;
}
