import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { MasterDataModule } from '../master-data/master-data.module';
import { RadiologyPanelModule } from '../radiology-panel/radiology-panel.module';
import { BranchRadiologyPanelListModule } from '../branch-radiology-panel-list/branch-radiology-panel-list.module';
import { BranchModule } from '../branch/branch.module';
import { BranchRadiologyPanelController } from './branch-radiology-panel.controller';
import { BranchRadiologyPanelOptionsController } from './branch-radiology-panel-options.controller';
import { BranchRadiologyPanelService } from './branch-radiology-panel.service';

/**
 * Branch Radiology Panel List feature module. Materializes independent snapshots
 * of a branch's Master Data radiology panels, rebuilding each panel's member tests
 * against the branch's own `BranchRadiologyTest` copies (matched by
 * `sourceRadiologyTestId`; members with no branch copy are skipped). Reads
 * `RadiologyPanel`/`RadiologyPanelTest` master rows directly via Prisma. Imports
 * `MasterDataModule` (resolve the branch's 1:1 master data), `RadiologyPanelModule`
 * (register the Radiology Panel List refresher into the Business Admin → Branch
 * Master Data propagation — see `BranchRadiologyPanelService.onModuleInit`),
 * `BranchRadiologyPanelListModule` (resolve/create the default Walk-in panel list)
 * and `BranchModule` (validate a caller-supplied `branchId`) via DI (rule #3). The
 * dependency is one-way (`RadiologyPanelModule` does not import this), so no cycle.
 */
@Module({
  imports: [
    PrismaModule,
    MasterDataModule,
    RadiologyPanelModule,
    BranchRadiologyPanelListModule,
    BranchModule,
  ],
  controllers: [
    BranchRadiologyPanelOptionsController,
    BranchRadiologyPanelController,
  ],
  providers: [BranchRadiologyPanelService],
  exports: [BranchRadiologyPanelService],
})
export class BranchRadiologyPanelModule {}
