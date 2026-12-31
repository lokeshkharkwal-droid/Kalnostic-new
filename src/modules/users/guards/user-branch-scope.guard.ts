import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { tenantContext } from '../../../prisma/tenant-context';
import type { JwtPayload } from '../../auth/types/jwt-payload.type';
import { UserBranchScopeException } from '../exceptions/users.exceptions';
import { UsersService } from '../users.service';
import {
  assertBranchInUserScope,
  resolveUserBranchScope,
} from '../utils/user-branch-scope.util';

/**
 * Limits every `users/manage/:id…` route to users of the caller's own branch
 * (see {@link resolveUserBranchScope}); tenant-level logins are not limited.
 *
 * Applied to the whole controller, so a route added later is covered as soon as it
 * takes an `:id` (the target person) or a `:branchId`. Routes without them pass
 * through: the list scopes itself, and `me/permissions` is the caller's own data.
 * Branch ids in a query or body are checked by the handlers, after validation.
 */
@Injectable()
export class UserBranchScopeGuard implements CanActivate {
  constructor(
    private readonly usersService: UsersService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user, params } = context.switchToHttp().getRequest<{
      user?: JwtPayload;
      params?: Record<string, string | undefined>;
    }>();
    const personId = params?.id;
    const branchId = params?.branchId;
    if (!user || (!personId && !branchId)) return true;

    const scope = resolveUserBranchScope({
      profileKey: user.active_profile_key,
      branchId: user.active_branch_id,
    });
    if (scope === null) return true;

    if (branchId) assertBranchInUserScope(scope, branchId);
    if (personId && !(await this.isAtBranch(user.tenant_id, personId, scope))) {
      throw new UserBranchScopeException(scope, personId);
    }
    return true;
  }

  /** Guards run before the tenant interceptor: open the RLS context if absent. */
  private isAtBranch(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<boolean> {
    const check = () =>
      this.usersService.isUserAtBranch(tenantId, personId, branchId);
    return tenantContext.getStore()?.tenantId
      ? check()
      : this.prisma.runWithTenant(tenantId, check);
  }
}
