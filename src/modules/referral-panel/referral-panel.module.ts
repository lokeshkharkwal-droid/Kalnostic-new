import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BranchModule } from '../branch/branch.module';
import { ReferralEditLogModule } from '../referral-edit-log/referral-edit-log.module';
import { ReferralListModule } from '../referral-list/referral-list.module';
import { ReferralPanelSettingsModule } from '../referral-panel-settings/referral-panel-settings.module';
import { ReferralUsageModule } from '../referral-usage/referral-usage.module';
import { UsersModule } from '../users/users.module';
import { SecurityModule } from '../security/security.module';
import { ReferralPanelController } from './referral-panel.controller';
import { ReferralPanelOptionsController } from './referral-panel-options.controller';
import { ReferralPanelService } from './referral-panel.service';
import { ReferralPanelUserService } from './referral-panel-user.service';

/**
 * Referral-panel feature module. Tenant-scoped, tenant-level (CLAUDE.md §4.6).
 * Assigned lab-test/panel references are validated against the `LabTest`/`LabPanel`
 * models directly via `PrismaService`. Imports `ReferralPanelSettingsModule` to
 * validate a referenced `referralPanelSettingsId` against the tenant via the
 * exported service (CLAUDE.md rule #3). Exports `ReferralPanelService` for future
 * modules (e.g. order/commission settlement).
 */
@Module({
  imports: [
    PrismaModule,
    BranchModule,
    ReferralEditLogModule,
    ReferralListModule,
    ReferralPanelSettingsModule,
    ReferralUsageModule,
    UsersModule,
    SecurityModule,
  ],
  controllers: [ReferralPanelOptionsController, ReferralPanelController],
  providers: [ReferralPanelService, ReferralPanelUserService],
  exports: [ReferralPanelService],
})
export class ReferralPanelModule {}
