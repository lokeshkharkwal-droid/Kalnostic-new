import {
  fromBranchLocalInstant,
  toBranchLocalInstant,
} from '../../../common/utils/tat-working-time.util';

/**
 * The real UTC instant at which the calendar day (or month) that contains `now`
 * began on a clock in `timeZone`. The patient portal measures "today" and "this
 * month" on the LAB's clock, not the server's, so a patient and the lab agree.
 */

/**
 * Midnight at the start of today on the lab's clock, as a real instant.
 * @param now the current instant
 * @param timeZone the lab's IANA zone (e.g. "Asia/Kolkata")
 */
export function startOfDayInZone(now: Date, timeZone: string): Date {
  const local = toBranchLocalInstant(now, timeZone);
  return fromBranchLocalInstant(
    new Date(
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()),
    ),
    timeZone,
  );
}

/**
 * Midnight at the start of the 1st of this month on the lab's clock, as a real
 * instant.
 * @param now the current instant
 * @param timeZone the lab's IANA zone (e.g. "Asia/Kolkata")
 */
export function startOfMonthInZone(now: Date, timeZone: string): Date {
  const local = toBranchLocalInstant(now, timeZone);
  return fromBranchLocalInstant(
    new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1)),
    timeZone,
  );
}
