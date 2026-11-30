import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ReferralEditLogService } from './referral-edit-log.service';

/**
 * Edit History Log of the referral registries (panel / doctor / external /
 * internal). No controller of its own — each referral module exposes
 * `GET /<referrals>/:id/edit-history` behind its own update permission and
 * records edits through the exported service inside its update transaction.
 */
@Module({
  imports: [PrismaModule],
  providers: [ReferralEditLogService],
  exports: [ReferralEditLogService],
})
export class ReferralEditLogModule {}
