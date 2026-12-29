import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import { BranchLabPanelService } from './branch-lab-panel.service';
import { BranchService } from '../branch/branch.service';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { Audit } from '../../common/decorators/audit.decorator';
import { BulkDeleteDto } from '../../common/dto/bulk-delete.dto';
import { ImportBranchLabPanelsDto } from './dto/import-branch-lab-panels.dto';
import { ImportBranchLabPanelsByFilterDto } from './dto/import-branch-lab-panels-by-filter.dto';
import { BulkImportBranchLabPanelsDto } from './dto/bulk-import-branch-lab-panels.dto';
import { SyncBranchLabPanelsDto } from './dto/sync-branch-lab-panels.dto';
import { ListBranchLabPanelsQueryDto } from './dto/list-branch-lab-panels-query.dto';
import { ListBranchLabPanelsForBranchQueryDto } from './dto/list-branch-lab-panels-for-branch-query.dto';
import { UpdateBranchLabPanelDto } from './dto/update-branch-lab-panel.dto';
import { BulkEditBranchLabPanelsDto } from './dto/bulk-edit-branch-lab-panels.dto';
import { SetBranchLabPanelActiveDto } from './dto/set-branch-lab-panel-active.dto';
import { ActiveBranchRequiredException } from '../branch-lab-test/exceptions/branch-lab-test.exceptions';

/**
 * Branch **Lab Panel List** endpoints (`/branch-lab-panels`). Business-
 * authenticated; the global `JwtAuthGuard` protects all routes. Tenant comes from
 * the JWT (`@CurrentTenant`) and the active branch from the JWT profile
 * (`@CurrentProfile`) — never from the body (CLAUDE.md §4.7). Import/sync routes
 * are declared before `:id` so they aren't matched as ids.
 */
@Controller('branch-lab-panels')
export class BranchLabPanelController {
  constructor(
    private readonly branchLabPanelService: BranchLabPanelService,
    private readonly branchService: BranchService,
  ) {}

  /** Resolve the active branch id from the JWT profile, or fail with a 400. */
  private requireBranch(profile: ActiveProfile): string {
    if (!profile.branchId) {
      throw new ActiveBranchRequiredException();
    }
    return profile.branchId;
  }

  /**
   * Resolve the target branch for a cross-branch write ("Import / Sync All List").
   * An explicit `branchId` is validated against the caller's tenant; omitted = the
   * caller's active branch. See the lab-test controller for the governance note.
   */
  private async resolveTargetBranch(
    profile: ActiveProfile,
    tenantId: string,
    branchId?: string,
  ): Promise<string> {
    if (branchId) {
      await this.branchService.findById(branchId, tenantId);
      return branchId;
    }
    return this.requireBranch(profile);
  }

  /**
   * Persist-import selected Master Data lab panels into the active branch's list.
   */
  @Post('import')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.CREATE,
    description: 'Imported lab panels into branch list',
  })
  import(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: ImportBranchLabPanelsDto,
  ) {
    return this.branchLabPanelService.importFromMasterData(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Persist-import every Master Data lab panel matching the given search/
   * classification filters into the active branch's list ("select all" —
   * no client-supplied id list; the backend resolves the matches itself).
   */
  @Post('import-by-filter')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.CREATE,
    description: 'Imported lab panels into branch list by filter',
  })
  importByFilter(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: ImportBranchLabPanelsByFilterDto,
  ) {
    return this.branchLabPanelService.importFromMasterDataByFilter(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * "Import / Sync All List" → Import: copy the chosen Master Data lab panels into
   * several of one branch's panel lists at once (create-only per list). Branch is
   * explicit (validated) or the caller's active branch. Declared before `:id`.
   */
  @Post('bulk-import')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.CREATE,
    description: 'Bulk-imported lab panels into multiple branch lists',
  })
  async bulkImport(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: BulkImportBranchLabPanelsDto,
  ) {
    const branchId = await this.resolveTargetBranch(
      profile,
      tenantId,
      dto.branchId,
    );
    return this.branchLabPanelService.bulkImportIntoLists(
      tenantId,
      branchId,
      personId,
      dto,
    );
  }

  /**
   * Re-snapshot the branch list from Master Data (all copies, or a subset).
   */
  @Post('sync')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.UPDATE,
    description: 'Synced branch lab panels from master data',
  })
  sync(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: SyncBranchLabPanelsDto,
  ) {
    return this.branchLabPanelService.syncFromMasterData(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Bulk-edit branch lab panels: apply per-row branch-tunable changes to the
   * selected ids. Declared before the `:id` routes so `bulk` isn't matched as
   * an id.
   */
  @Patch('bulk')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.UPDATE,
    description: 'Bulk-edited branch lab panels',
  })
  bulkUpdate(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: BulkEditBranchLabPanelsDto,
  ) {
    return this.branchLabPanelService.bulkUpdate(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Tell the "Delete Selected" popup which of the selected lab panels can be deleted,
   * and why the others can't. Changes nothing.
   */
  @Post('bulk-delete/check')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.BR_LPL_BULK_EDIT)
  checkBulkRemove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Body() dto: BulkDeleteDto,
  ) {
    return this.branchLabPanelService.checkBulkRemove(
      tenantId,
      this.requireBranch(profile),
      dto.ids,
    );
  }

  /**
   * Soft-delete the selected lab panels that nothing else depends on; the response
   * lists the ones left in place with the reasons.
   */
  @Post('bulk-delete')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.BR_LPL_BULK_EDIT)
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.DELETE,
    description: 'Bulk-removed branch lab panels',
    captureBody: true,
  })
  bulkRemove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: BulkDeleteDto,
  ) {
    return this.branchLabPanelService.bulkRemove(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto.ids,
    );
  }

  /**
   * Duplicate a branch lab panel into an independent variant (same group).
   */
  @Post(':id/duplicate')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.CREATE,
    description: 'Duplicated a branch lab panel',
  })
  duplicate(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.branchLabPanelService.duplicate(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
    );
  }

  /**
   * Mark a branch lab panel as its variant group's default (for order creation).
   */
  @Patch(':id/default')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.UPDATE,
    description: 'Set default branch lab panel',
  })
  setDefault(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.branchLabPanelService.setDefault(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
    );
  }

  /**
   * List the active branch's Lab Panel List (paginated + search + status).
   */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: ListBranchLabPanelsQueryDto,
  ) {
    return this.branchLabPanelService.findAll(
      tenantId,
      this.requireBranch(profile),
      query,
    );
  }

  /**
   * List a specific branch's Lab Panel List rows for a caller with no active
   * branch of their own (Business Admin, viewing a branch they picked).
   * `branchId` is verified to belong to the caller's tenant first. Declared
   * before `:id` so it isn't matched as one.
   */
  @Get('by-branch')
  async findAllForBranch(
    @CurrentTenant() tenantId: string,
    @Query() query: ListBranchLabPanelsForBranchQueryDto,
  ) {
    await this.branchService.findById(query.branchId, tenantId);
    const { branchId, ...rest } = query;
    return this.branchLabPanelService.findAll(tenantId, branchId, rest);
  }

  /**
   * Fetch one branch lab panel composed with its member tests.
   */
  @Get(':id')
  findOne(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.branchLabPanelService.findById(
      id,
      tenantId,
      this.requireBranch(profile),
    );
  }

  /**
   * Edit a branch lab panel's branch-tunable fields.
   */
  @Put(':id')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.UPDATE,
    description: 'Updated a branch lab panel',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdateBranchLabPanelDto,
  ) {
    return this.branchLabPanelService.update(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Enable/disable a branch lab panel.
   */
  @Patch(':id/active')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.UPDATE,
    description: 'Toggled a branch lab panel active state',
  })
  setActive(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: SetBranchLabPanelActiveDto,
  ) {
    return this.branchLabPanelService.setActive(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
      dto.isActive,
    );
  }

  /**
   * Soft-delete a branch lab panel (remove it from the branch's list).
   */
  @Delete(':id')
  @Audit({
    module: AuditModule.LAB_PANEL,
    action: AuditAction.DELETE,
    description: 'Removed a branch lab panel',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.branchLabPanelService.remove(
      id,
      tenantId,
      this.requireBranch(profile),
    );
  }
}
