import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { MasterDataModule } from '../master-data/master-data.module';
import { DepartmentModule } from '../department/department.module';
import { LabTestModule } from '../lab-test/lab-test.module';
import { LegacyImportController } from './legacy-import.controller';
import { LegacyImportService } from './legacy-import.service';

/**
 * Legacy-import feature module — the SiteAdmin "Import from Legacy Data" flow
 * (EzHealthTrack → Kalnostics). Imports the catalogue services it reuses
 * (`MasterDataService`, `DepartmentService`, `LabTestService`) via DI (rule #3).
 * `ConfigService` is global. Exports the service so the CLI
 * (`scripts/migrate-ezht-lab-meta.ts`) can reuse the same migration.
 */
@Module({
  imports: [PrismaModule, MasterDataModule, DepartmentModule, LabTestModule],
  controllers: [LegacyImportController],
  providers: [LegacyImportService],
  exports: [LegacyImportService],
})
export class LegacyImportModule {}
