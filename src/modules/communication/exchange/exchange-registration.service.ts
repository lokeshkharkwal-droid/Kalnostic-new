import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotFoundException } from '../../../common/exceptions/kaltros.exception';
import { ExchangeClient, ExchangePeer } from './exchange.client';
import {
  ExchangeRegistrationFailedException,
  ExchangeTenantIdMissingException,
} from './exceptions/exchange-registration.exceptions';

/** Outcome of registering a single tenant. */
export interface ExchangeRegistrationResult {
  tenantId: string;
  exchangeTenantId: number | null;
  /** `registered` = a fresh registration; `already_registered` = idempotent no-op. */
  status: 'registered' | 'already_registered';
  exchangeClientId: string | null;
}

/** Aggregate outcome of a bulk registration run. */
export interface ExchangeBulkRegistrationResult {
  registered: number;
  failed: number;
  failures: Array<{ tenantId: string; error: string }>;
}

/**
 * Per-period communication usage counts as the Exchange reports them (the source
 * of truth for the subscription `sms` / `email` / `whatsapp` / `whatsapp_marketing`
 * feature metrics). All default to 0 when the Exchange is unavailable.
 */
export interface ExchangeUsageCounts {
  sms: number;
  email: number;
  whatsapp: number;
  whatsappMarketing: number;
}

/**
 * One month's notification usage as the Exchange reports it on
 * `GET /clientsbilling/show` (loosely typed upstream — the legacy
 * `businessExchange` screen read `month` / `year` / `*_count` straight off each
 * row). Extra keys the gateway may add are preserved.
 */
export interface ExchangeUsageMonth {
  month?: number | string;
  year?: number | string;
  sms_count?: number | string | null;
  email_count?: number | string | null;
  whatsapp_count?: number | string | null;
  [key: string]: unknown;
}

/**
 * The business-facing Exchange usage view (the Kalnostics equivalent of the
 * legacy `businessExchange` page): the tenant's Exchange client record plus its
 * month-wise notification usage. `business` is `null` and `usages` empty when the
 * tenant has no Exchange id yet or the Exchange is unreachable.
 */
export interface ExchangeBusinessUsage {
  business: Record<string, unknown> | null;
  usages: ExchangeUsageMonth[];
}

/** The `Tenant` fields the registration flow needs. */
const TENANT_SELECT = {
  id: true,
  name: true,
  email: true,
  phone: true,
  shortName: true,
  exchangeTenantId: true,
  exchangeRegisteredAt: true,
  exchangeClientId: true,
} as const;

/**
 * Registers tenants as clients on the external Exchange server (the `POST /clients`
 * step the legacy `businessExchange` screen performed) so the Exchange can
 * attribute per-tenant message counts to `peer_tenant_id`. Reuses each tenant's
 * existing `exchangeTenantId` (never fabricates an id) and records registration
 * state locally so the action is idempotent. Reads `Tenant` directly via Prisma;
 * `Tenant` is platform-level (no RLS).
 */
@Injectable()
export class ExchangeRegistrationService {
  private readonly logger = new Logger(ExchangeRegistrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly exchange: ExchangeClient,
  ) {}

  /**
   * Register one tenant with the Exchange. Idempotent: a tenant that is already
   * registered (`exchangeRegisteredAt` set) is a no-op. Never changes
   * `exchangeTenantId`/`legacyTenantId`.
   * @param tenantId the tenant's UUID
   * @throws NotFoundException if the tenant does not exist
   * @throws ExchangeTenantIdMissingException if the tenant has no `exchangeTenantId`
   * @throws ExchangeRegistrationFailedException if the Exchange rejects the call
   */
  async registerTenant(tenantId: string): Promise<ExchangeRegistrationResult> {
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: TENANT_SELECT,
    });
    if (!tenant) {
      throw new NotFoundException('tenant', tenantId);
    }
    if (tenant.exchangeRegisteredAt) {
      return {
        tenantId,
        exchangeTenantId: tenant.exchangeTenantId,
        status: 'already_registered',
        exchangeClientId: tenant.exchangeClientId,
      };
    }
    if (tenant.exchangeTenantId == null) {
      throw new ExchangeTenantIdMissingException(tenantId);
    }

    const peer: ExchangePeer = {
      tenantId: String(tenant.exchangeTenantId),
      tenantInfo: tenant.name,
    };
    const response = await this.exchange.registerClient(peer, {
      name: tenant.name,
      code: tenant.shortName ?? '',
      customerEmail: tenant.email,
      customerPhone: tenant.phone,
      businessId: tenant.exchangeTenantId,
    });
    if (!this.exchange.isClientOk(response)) {
      throw new ExchangeRegistrationFailedException(tenantId, {
        exchangeTenantId: tenant.exchangeTenantId,
        response: response ?? null,
      });
    }

    const original = response?.data?.original;
    const rawClientId = original?.id;
    const exchangeClientId =
      typeof rawClientId === 'string' || typeof rawClientId === 'number'
        ? String(rawClientId)
        : null;
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        exchangeRegisteredAt: new Date(),
        exchangeClientId,
        exchangeRegistrationMeta: (original ??
          Prisma.JsonNull) as Prisma.InputJsonValue,
      },
    });

    return {
      tenantId,
      exchangeTenantId: tenant.exchangeTenantId,
      status: 'registered',
      exchangeClientId,
    };
  }

  /**
   * Register every tenant that has an `exchangeTenantId` but is not yet
   * registered. Sequential; per-tenant failures are logged and counted (they do
   * not abort the batch). Idempotent — already-registered tenants are excluded
   * by the query.
   */
  async registerAllUnregistered(): Promise<ExchangeBulkRegistrationResult> {
    const pending = await this.prisma.tenant.findMany({
      where: {
        exchangeTenantId: { not: null },
        exchangeRegisteredAt: null,
        deletedAt: null,
      },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    const result: ExchangeBulkRegistrationResult = {
      registered: 0,
      failed: 0,
      failures: [],
    };
    for (const t of pending) {
      try {
        const r = await this.registerTenant(t.id);
        if (r.status === 'registered') result.registered += 1;
      } catch (err: unknown) {
        const error = err instanceof Error ? err.message : String(err);
        this.logger.error(`Exchange registration failed for ${t.id}: ${error}`);
        result.failed += 1;
        result.failures.push({ tenantId: t.id, error });
      }
    }
    return result;
  }

  /**
   * Fetch a tenant's current Exchange client record (`GET /clients/show`).
   * @param tenantId the tenant's UUID
   * @throws NotFoundException / ExchangeTenantIdMissingException as for registration
   */
  async getStatus(tenantId: string): Promise<Record<string, unknown> | null> {
    const { exchangeTenantId, peer } = await this.resolvePeer(tenantId);
    const response = await this.exchange.getClientStatus(
      peer,
      exchangeTenantId,
    );
    return response?.data?.original ?? null;
  }

  /**
   * Fetch a tenant's Exchange usage/billing counts (`GET /clientsbilling/show`).
   * @param tenantId the tenant's UUID
   * @throws NotFoundException / ExchangeTenantIdMissingException as for registration
   */
  async getUsage(tenantId: string): Promise<unknown> {
    const { exchangeTenantId, peer } = await this.resolvePeer(tenantId);
    const response = await this.exchange.getClientBilling(
      peer,
      exchangeTenantId,
    );
    return response?.data ?? null;
  }

  /**
   * The business-facing Exchange usage view — the Kalnostics equivalent of the
   * legacy EzHealthTrack `businessExchange` screen: the tenant's Exchange client
   * record (`GET /clients/show`) plus its month-wise notification usage
   * (`GET /clientsbilling/show`). Reuses the same two calls the registration and
   * usage flows already make, so the Business Admin page needs no separate
   * connection to the Exchange.
   *
   * Degrades gracefully: a tenant with no `exchangeTenantId` (never registered),
   * or an unconfigured/unreachable Exchange, yields `{ business: null, usages: [] }`
   * rather than throwing — the screen then renders its empty / "not registered"
   * state instead of erroring.
   * @param tenantId the caller's tenant (from the JWT)
   */
  async getBusinessUsage(tenantId: string): Promise<ExchangeBusinessUsage> {
    let resolved: { exchangeTenantId: number; peer: ExchangePeer };
    try {
      resolved = await this.resolvePeer(tenantId);
    } catch {
      return { business: null, usages: [] };
    }
    const { exchangeTenantId, peer } = resolved;
    const [statusResp, billingResp] = await Promise.all([
      this.exchange.getClientStatus(peer, exchangeTenantId),
      this.exchange.getClientBilling(peer, exchangeTenantId),
    ]);
    const business =
      (statusResp?.data?.original as Record<string, unknown> | undefined) ??
      null;
    return { business, usages: this.normaliseUsages(billingResp?.data) };
  }

  /**
   * Coerce the `/clientsbilling/show` payload into the month-wise usage array.
   * The gateway returns the rows either directly on `data` (legacy) or nested
   * under `data.original`; anything else yields an empty list.
   * @param data the response's `data` field
   */
  private normaliseUsages(data: unknown): ExchangeUsageMonth[] {
    if (Array.isArray(data)) return data as ExchangeUsageMonth[];
    const original = (data as { original?: unknown } | null | undefined)
      ?.original;
    return Array.isArray(original) ? (original as ExchangeUsageMonth[]) : [];
  }

  /**
   * Fetch a tenant's **communication usage for a billing period** from the
   * Exchange — the single source of truth for SMS / Email / WhatsApp /
   * WhatsApp-marketing counts (the Kalnostics equivalent of the legacy
   * `Exchange::getExchangeUsages($business_id, $from, $to)`). Resolves the peer,
   * formats the bounds as the gateway's `YYYY-MM-DD HH:mm:ss`, calls
   * `GET /clientsbilling/show` with the period, and reads the `sms` / `email` /
   * `whatsapp` / `whatsapp_marketing` keys off the response.
   *
   * Degrades gracefully to all-zero (mirroring EzHealthTrack, where a failed
   * Exchange call yields `false` and every `isset()` lookup falls back to 0): a
   * missing `exchangeTenantId`, an unconfigured/unreachable Exchange, or an
   * unexpected response shape all return zeros rather than throwing, so the
   * subscription usage report never fails on a messaging-gateway hiccup.
   * @param tenantId the tenant's UUID
   * @param from inclusive period start
   * @param to inclusive period end
   */
  async getUsageForPeriod(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<ExchangeUsageCounts> {
    let exchangeTenantId: number;
    let peer: ExchangePeer;
    try {
      ({ exchangeTenantId, peer } = await this.resolvePeer(tenantId));
    } catch {
      // No exchangeTenantId (never registered) → no usage attributable. Zero,
      // don't throw — keeps the subscription usage report resilient.
      return { sms: 0, email: 0, whatsapp: 0, whatsappMarketing: 0 };
    }

    const response = await this.exchange.getClientBillingForPeriod(
      peer,
      exchangeTenantId,
      this.formatGatewayDateTime(from),
      this.formatGatewayDateTime(to),
    );
    // The usage counts live on `data` (legacy reads `$response['data'][...]`);
    // some gateway builds nest the payload under `data.original`.
    const raw = response?.data;
    const bag: Record<string, unknown> = raw?.original ?? raw ?? {};
    return {
      sms: this.toCount(bag.sms),
      email: this.toCount(bag.email),
      whatsapp: this.toCount(bag.whatsapp),
      whatsappMarketing: this.toCount(bag.whatsapp_marketing),
    };
  }

  /** Coerce a gateway usage value (number or numeric string) to a non-negative integer. */
  private toCount(value: unknown): number {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }

  /** Format a Date as the Exchange gateway's `YYYY-MM-DD HH:mm:ss` (legacy contract). */
  private formatGatewayDateTime(d: Date): string {
    const pad = (n: number): string => String(n).padStart(2, '0');
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  }

  /**
   * Load a tenant and build the Exchange peer context from its `exchangeTenantId`.
   * Public so the messaging reports scope their Exchange queries to the caller's
   * own tenant the same way registration does.
   * @param tenantId the tenant's UUID
   * @throws NotFoundException when the tenant does not exist
   * @throws ExchangeTenantIdMissingException when it has no `exchangeTenantId`
   */
  async resolvePeer(
    tenantId: string,
  ): Promise<{ exchangeTenantId: number; peer: ExchangePeer }> {
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: { id: true, name: true, exchangeTenantId: true },
    });
    if (!tenant) {
      throw new NotFoundException('tenant', tenantId);
    }
    if (tenant.exchangeTenantId == null) {
      throw new ExchangeTenantIdMissingException(tenantId);
    }
    return {
      exchangeTenantId: tenant.exchangeTenantId,
      peer: {
        tenantId: String(tenant.exchangeTenantId),
        tenantInfo: tenant.name,
      },
    };
  }
}
