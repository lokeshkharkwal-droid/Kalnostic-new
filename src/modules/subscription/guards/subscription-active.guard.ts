import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SubscriptionStatus } from '@prisma/client';
import type { Request } from 'express';
import { PrismaService } from '../../../prisma/prisma.service';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator';
import type { JwtPayload } from '../../auth/types/jwt-payload.type';
import { ALLOW_SUSPENDED_KEY } from '../../../common/decorators/allow-suspended.decorator';
import { BusinessSuspendedException } from '../exceptions/subscription.exceptions';

/** Subscription states that fully block a business from operating. */
const BLOCKED_STATUSES: ReadonlySet<SubscriptionStatus> = new Set([
  SubscriptionStatus.SUSPENDED,
  SubscriptionStatus.CANCELLED,
]);

/**
 * Global guard that blocks a business whose subscription is no longer active —
 * the NestJS port of EzHealthTrack's `Login::checkIsBusinessActive()`
 * (`Controller::beforeAction()` → `BUSINESS_FLAG != 0` ⇒ blocked).
 *
 * It runs after `JwtAuthGuard` (so `req.user` is populated) on every business
 * route and, for a business context, loads the tenant's `subscriptionStatus`:
 *   - `TRIALING` / `ACTIVE` / `GRACE_PERIOD` → allowed (grace is still operational)
 *   - `SUSPENDED` / `CANCELLED` → {@link BusinessSuspendedException} (403)
 *
 * **Bypassed** (mirroring the legacy allowlist) for: `@Public()` routes,
 * `@AllowSuspended()` routes (renewal/subscription/logout), any request without a
 * business `tenant_id` on `req.user` (SiteAdmin, unauthenticated), and
 * patient-context sessions (patients keep access regardless of the business's
 * billing state). All current tenants default to `TRIALING`, so this is inert
 * until a subscription is actually suspended.
 */
@Injectable()
export class SubscriptionActiveGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Allow the request unless the caller's business subscription is blocked.
   * @throws BusinessSuspendedException when the tenant is SUSPENDED / CANCELLED
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];

    // Routes that opt out entirely (public, or explicitly allowed while suspended).
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) {
      return true;
    }
    if (
      this.reflector.getAllAndOverride<boolean>(ALLOW_SUSPENDED_KEY, targets)
    ) {
      return true;
    }

    const user = context
      .switchToHttp()
      .getRequest<Request & { user?: JwtPayload }>().user;

    // No business context (SiteAdmin / unauthenticated) → not our concern.
    if (!user?.tenant_id) return true;
    // Patients keep access regardless of the business's subscription state.
    if (user.is_patient_context || user.is_patient) return true;

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: user.tenant_id },
      select: { subscriptionStatus: true },
    });

    if (tenant && BLOCKED_STATUSES.has(tenant.subscriptionStatus)) {
      throw new BusinessSuspendedException(
        tenant.subscriptionStatus,
        user.tenant_id,
      );
    }
    return true;
  }
}
