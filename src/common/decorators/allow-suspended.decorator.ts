import { SetMetadata } from '@nestjs/common';

/** Metadata key read by `SubscriptionActiveGuard`. */
export const ALLOW_SUSPENDED_KEY = 'allowSuspended';

/**
 * Opts a business route out of the subscription-active check so it stays
 * reachable even when the tenant's subscription is `SUSPENDED` / `CANCELLED`.
 *
 * Use it sparingly — only for the handful of routes a blocked business must
 * still reach to recover: its own subscription/billing screen (view + renew),
 * and core auth self-service (logout, switch-profile, `me`). Ports the
 * EzHealthTrack `AuditTrails::isAllowedControllerActionToBusinessStatusCheck`
 * allowlist.
 */
export const AllowSuspended = () => SetMetadata(ALLOW_SUSPENDED_KEY, true);
