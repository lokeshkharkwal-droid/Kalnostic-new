import { IsIn, IsOptional, IsString, Matches } from 'class-validator';

/**
 * Query string for `GET /subscription/api/changeBusinessStatus` (ports
 * EzHealthTrack `ApiController::actionChangeBusinessStatus`). The subscription
 * scheduler calls this to suspend an overdue business (after its grace period) or
 * reactivate a suspended one.
 *
 * `snake_case` names match the legacy contract.
 */
export class ChangeBusinessStatusQueryDto {
  /** The integer business id the subscription service keys the client by. */
  @IsString()
  @Matches(/^\d+$/, { message: 'business_id must be a positive integer' })
  business_id: string;

  /**
   * Grace period in days. Validated `> 0` in the service (mirrors the legacy
   * "suspension grace period is not set" guard); a business is only suspended once
   * its grace window has elapsed.
   */
  @IsOptional()
  @IsString()
  @Matches(/^-?\d+$/, { message: 'grace_period must be an integer' })
  grace_period?: string;

  /** `suspend` to block the business, `active` to reinstate it. */
  @IsIn(['suspend', 'active'])
  action: 'suspend' | 'active';
}
