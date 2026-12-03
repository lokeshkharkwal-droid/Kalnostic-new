import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { SubscriptionApiUnauthorizedException } from '../exceptions/subscription.exceptions';

/**
 * Authenticates the inbound `businessFeatureCount` call from the external
 * Subscription service. The **stock** (unmodified) service's `FeatureClient` posts
 * the shared `key` / `secret` **in the body envelope** (`{ data: { key, secret, …
 * } }`), so this guard resolves the credentials from the **body** (preferred) or
 * from `key` / `secret` **headers**, and checks them against `subscription.key` /
 * `subscription.secret` (the same symmetric creds the outbound
 * {@link SubscriptionClient} signs with).
 *
 * Applied only to `businessFeatureCount` — the two GET callbacks
 * (`generateBusinessFeatureReport` / `changeBusinessStatus`) are intentionally
 * unauthenticated at the app layer, because the stock service sends them with no
 * credentials (EzHealthTrack parity; protect those at the network level).
 *
 * **Fail-closed:** if the credentials are not configured on this instance the
 * guard rejects. The comparison is constant-time to avoid leaking the secret via
 * timing.
 */
@Injectable()
export class SubscriptionApiKeyGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  /**
   * Allow the request only when both shared credentials match the configured
   * values.
   * @throws SubscriptionApiUnauthorizedException when unconfigured or mismatched
   */
  canActivate(context: ExecutionContext): boolean {
    const expectedKey = this.config.get<string>('subscription.key') ?? '';
    const expectedSecret = this.config.get<string>('subscription.secret') ?? '';
    if (!expectedKey || !expectedSecret) {
      throw new SubscriptionApiUnauthorizedException('not_configured');
    }

    const req = context.switchToHttp().getRequest<Request>();
    const { key, secret } = this.credentials(req);

    if (
      !this.safeEqual(key, expectedKey) ||
      !this.safeEqual(secret, expectedSecret)
    ) {
      throw new SubscriptionApiUnauthorizedException('invalid_credentials');
    }
    return true;
  }

  /**
   * Resolve the shared credentials. Headers win when present (so a caller that
   * sends them that way still works); otherwise read them from the POST body the
   * stock `FeatureClient` sends — either nested under `data` or at the top level.
   */
  private credentials(req: Request): { key: string; secret: string } {
    const headerKey = this.header(req, 'key');
    const headerSecret = this.header(req, 'secret');
    if (headerKey && headerSecret) {
      return { key: headerKey, secret: headerSecret };
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const inner = (body.data as Record<string, unknown> | undefined) ?? body;
    return {
      key: typeof inner.key === 'string' ? inner.key : '',
      secret: typeof inner.secret === 'string' ? inner.secret : '',
    };
  }

  /** Read a single request header as a string (ignoring array/undefined forms). */
  private header(req: Request, name: string): string {
    const raw = req.headers[name];
    return typeof raw === 'string' ? raw : '';
  }

  /** Constant-time string equality that never throws on length mismatch. */
  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }
}
