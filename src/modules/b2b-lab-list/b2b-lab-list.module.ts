import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ReferralListModule } from '../referral-list/referral-list.module';
import { BranchLabTestModule } from '../branch-lab-test/branch-lab-test.module';
import { BranchLabPanelModule } from '../branch-lab-panel/branch-lab-panel.module';
import { B2bLabListController } from './b2b-lab-list.controller';
import { B2bLabListService } from './b2b-lab-list.service';

/**
 * Finance › Lab List for B2B Referring Panel users: read-only access to the Lab
 * Test / Lab Panel List assigned to the caller's referral panel. Reads the
 * assignment through `ReferralListModule` and the rows through the branch lab
 * test/panel services (rule #3 — injected, never imported directly).
 */
@Module({
  imports: [
    PrismaModule,
    ReferralListModule,
    BranchLabTestModule,
    BranchLabPanelModule,
  ],
  controllers: [B2bLabListController],
  providers: [B2bLabListService],
})
export class B2bLabListModule {}
