import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { LabMetaCodeController } from './lab-meta-code.controller';
import { LabMetaCodeService } from './lab-meta-code.service';

/**
 * Lab-test metadata dictionary module. Exposes a read-only API over the
 * platform-level `LabMetaCode` reference table (Master Data editor dropdown
 * options). Seed-only writes live in `scripts/seed-lab-meta-codes.ts`, so no
 * write service/controller is provided here.
 */
@Module({
  imports: [PrismaModule],
  controllers: [LabMetaCodeController],
  providers: [LabMetaCodeService],
  exports: [LabMetaCodeService],
})
export class LabMetaCodeModule {}
