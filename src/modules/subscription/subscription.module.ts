import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { ExchangeModule } from '../communication/exchange/exchange.module';
import { SubscriptionClient } from './subscription.client';
import { SubscriptionService } from './subscription.service';
import { SubscriptionController } from './subscription.controller';
import { SubscriptionUsageService } from './subscription-usage.service';
import { SubscriptionUsageController } from './subscription-usage.controller';
import { SubscriptionApiKeyGuard } from './guards/subscription-api-key.guard';
import { SubscriptionReportSnapshotService } from './subscription-report-snapshot.service';

/**
 * Subscription module — the single seam Kalnostics uses to talk to the external
 * subscription microservice. Two directions:
 *  - **Outbound** (`SubscriptionController` / `SubscriptionService` / `SubscriptionClient`):
 *    proxies the business-admin Subscription Plan screen (register / plans /
 *    change-plan / bills). Kalnostics stores no subscription data.
 *  - **Inbound** (`SubscriptionUsageController` / `SubscriptionUsageService`): the
 *    usage-reporting API the subscription scheduler calls per business to pull
 *    daily/monthly tenant usage metrics (ported from EzHealthTrack), guarded by
 *    the shared `key`/`secret` (`SubscriptionApiKeyGuard`). Each
 *    `generateBusinessFeatureReport` call persists its result via
 *    `SubscriptionReportSnapshotService` (the `business_subscription_report` store)
 *    — the store's only writer; there is no independent Kalnostics cron.
 *
 * Imports `ExchangeModule` because communication usage (SMS / Email / WhatsApp /
 * WhatsApp-marketing) is sourced from the external Exchange server, exactly as in
 * EzHealthTrack, via `ExchangeRegistrationService.getUsageForPeriod`.
 *
 * Safe `SUBSCRIPTION_NOT_CONFIGURED` error (outbound) / 401 (inbound) when the
 * `SUBSCRIPTION_API_*` config is unset.
 */
@Module({
  imports: [ConfigModule, PrismaModule, ExchangeModule],
  controllers: [SubscriptionController, SubscriptionUsageController],
  providers: [
    SubscriptionClient,
    SubscriptionService,
    SubscriptionUsageService,
    SubscriptionApiKeyGuard,
    SubscriptionReportSnapshotService,
  ],
  exports: [
    SubscriptionService,
    SubscriptionUsageService,
    SubscriptionReportSnapshotService,
  ],
})
export class SubscriptionModule {}
