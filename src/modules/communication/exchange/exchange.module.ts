import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ExchangeClient } from './exchange.client';
import { ExchangeRegistrationService } from './exchange-registration.service';
import { ExchangeUsageController } from './exchange-usage.controller';

/**
 * Leaf module that owns ALL transport to the external Exchange server: the
 * shared `ExchangeClient` (notifications + `/clients` registration) and the
 * `ExchangeRegistrationService`. Kept dependency-light (only `PrismaModule`;
 * `ConfigService` is global) so both `CommunicationModule` (message sending) and
 * `TenantModule` (SiteAdmin registration endpoints) can import it without any
 * circular dependency.
 *
 * Also exposes the business-facing `ExchangeUsageController` (`GET /exchange/usage`)
 * — the Business Admin Exchange Usage screen — which reuses
 * `ExchangeRegistrationService` rather than opening a second connection.
 */
@Module({
  imports: [PrismaModule],
  controllers: [ExchangeUsageController],
  providers: [ExchangeClient, ExchangeRegistrationService],
  exports: [ExchangeClient, ExchangeRegistrationService],
})
export class ExchangeModule {}
