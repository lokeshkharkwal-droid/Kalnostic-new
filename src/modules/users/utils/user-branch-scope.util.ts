import type { ActiveProfile } from '../../auth/decorators/current-profile.decorator';
import { UserBranchScopeException } from '../exceptions/users.exceptions';

/**
 * The single rule for which users a caller may see and manage on User Management
 * (`users/manage`). It is read from the login token only, never from a parameter:
 *
 * - logged in at a branch (Branch Admin or any other branch role) → that branch
 *   only, even when the Business Admin module is assigned there;
 * - a tenant-level role (Business Admin / Administrator, no branch) → `null`,
 *   meaning the whole tenant;
 * - neither a branch nor a role (every assignment was revoked) → refused.
 *
 * @param profile the active profile from the JWT
 * @returns the only branch the caller may reach, or `null` for the whole tenant
 * @throws UserBranchScopeException if the session has no branch and no role
 */
export function resolveUserBranchScope(profile: ActiveProfile): string | null {
  if (profile.branchId) return profile.branchId;
  if (profile.profileKey) return null;
  throw new UserBranchScopeException();
}

/**
 * Refuse a branch id sent by the client that is outside the caller's scope.
 * @param scopeBranchId result of {@link resolveUserBranchScope}
 * @param branchId the branch id the request names (path, query or body)
 * @throws UserBranchScopeException if a branch-scoped caller names any other branch
 */
export function assertBranchInUserScope(
  scopeBranchId: string | null,
  branchId: string | undefined,
): void {
  if (scopeBranchId !== null && branchId !== scopeBranchId) {
    throw new UserBranchScopeException(scopeBranchId, branchId);
  }
}
