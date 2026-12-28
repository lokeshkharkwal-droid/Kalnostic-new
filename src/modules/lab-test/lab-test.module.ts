import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { MasterDataModule } from '../master-data/master-data.module';
import { LabTestSettingsModule } from '../lab-test-settings/lab-test-settings.module';
import { DepartmentModule } from '../department/department.module';
import { CategoryModule } from '../category/category.module';
import { SampleMasterModule } from '../sample-master/sample-master.module';
import { SubCategoryModule } from '../sub-category/sub-category.module';
import { LabTestController } from './lab-test.controller';
import { LabTestOptionsController } from './lab-test-options.controller';
import { SiteAdminLabTestController } from './siteadmin-lab-test.controller';
import { LabTestService } from './lab-test.service';

/**
 * Lab Test feature module. Tenant-scoped + branch-level lab-test configuration
 * (the test plus its samples, result parameters, and reference ranges/values),
 * living inside a master data. Imports `MasterDataModule` to validate the parent
 * master data via `MasterDataService` (rule #3 — DI, not a direct file import);
 * one-way dependency, so no cycle. Imports `LabTestSettingsModule` so Excel
 * import can resolve-or-auto-create Image/PDF/Group Layout Settings by name.
 * Imports `DepartmentModule` / `CategoryModule` / `SubCategoryModule` so adopting
 * a SITE_ADMIN template lab test can adopt its SITE_ADMIN department / category /
 * sub-category into the tenant (their `cloneTemplateWithinTx`); none of them
 * depends on this module, so no cycle. Imports `SampleMasterModule` so every Sample
 * Name / Type is checked against the tenant's lists (Accession Settings).
 */
@Module({
  imports: [
    PrismaModule,
    MasterDataModule,
    LabTestSettingsModule,
    DepartmentModule,
    CategoryModule,
    SubCategoryModule,
    SampleMasterModule,
  ],
  controllers: [
    LabTestController,
    LabTestOptionsController,
    SiteAdminLabTestController,
  ],
  providers: [LabTestService],
  exports: [LabTestService],
})
export class LabTestModule {}
