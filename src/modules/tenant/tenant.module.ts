import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SampleMasterModule } from '../sample-master/sample-master.module';
import { SecurityModule } from '../security/security.module';
import { AuditModule } from '../audit/audit.module';
import { AuthRoleModule } from '../auth-role/auth-role.module';
import { BranchModule } from '../branch/branch.module';
import { LocationModule } from '../location/location.module';
import { ExchangeModule } from '../communication/exchange/exchange.module';
import { SubscriptionModule } from '../subscription/subscription.module';
import { TenantController } from './tenant.controller';
import { TenantLocaleController } from './tenant-locale.controller';
import { TenantAccessionSettingsController } from './tenant-accession-settings.controller';
import { TenantService } from './tenant.service';
import { TenantBusinessReportService } from './tenant-business-report.service';
import { TenantTimeZoneModule } from './tenant-timezone.module';
import { ExchangeTenantIdService } from './exchange-tenant-id.service';

/**
 * Tenant feature module. Exports `TenantService` so the auth module can resolve
 * a tenant by slug during login. Imports (CLAUDE.md rule #3): AuthRoleModule to
 * attach the initial admin's `business_admin` role; LocationModule to validate
 * the tenant's Country→State→City→Area hierarchy; BranchModule to list a
 * tenant's branches for the SiteAdmin summary view.
 */
@Module({
  imports: [
    PrismaModule,
    SecurityModule,
    AuditModule,
    AuthRoleModule,
    BranchModule,
    LocationModule,
    ExchangeModule,
    SubscriptionModule,
    TenantTimeZoneModule,
    SampleMasterModule, // a new tenant starts with the standard Sample Names / Types
  ],
  controllers: [
    TenantController,
    TenantLocaleController,
    TenantAccessionSettingsController,
  ],
  providers: [
    TenantService,
    ExchangeTenantIdService,
    TenantBusinessReportService,
  ],
  exports: [TenantService, ExchangeTenantIdService, TenantTimeZoneModule],
})
export class TenantModule {}
