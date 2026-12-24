import { IsRealCalendarDate } from '../../../common/validators/is-real-calendar-date.validator';
import { IsDateString, IsOptional, Matches } from 'class-validator';

/** A branch id (UUID) or the literal `all`. */
export const BRANCH_OR_ALL_PATTERN =
  /^(all|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const BRANCH_OR_ALL_MESSAGE =
  'branchId must be a branch id (UUID) or "all"';

/**
 * Branch selection shared by the Technician worklists: omitted = the caller's own
 * branch (the default); a branch id = that branch only; `all` = every branch the
 * caller is authorised for through branch access + Technician-module access
 * (never the whole tenant). Validated against that authorised set server-side.
 */
export class WorklistBranchQueryDto {
  @IsOptional()
  @Matches(BRANCH_OR_ALL_PATTERN, { message: BRANCH_OR_ALL_MESSAGE })
  branchId?: string;

  /**
   * Order-date range (inclusive, `YYYY-MM-DD`) — the Reporting screen's date
   * filter, applied to the special worklists the same way the main worklist
   * applies it (on the ORDER's `orderDate`). Omitted = no date limit.
   */
  @IsOptional()
  @IsDateString()
  @IsRealCalendarDate()
  dateFrom?: string;

  @IsOptional()
  @IsDateString()
  @IsRealCalendarDate()
  dateTo?: string;
}
