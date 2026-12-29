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
import { BranchLabTestService } from './branch-lab-test.service';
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
import { ImportBranchLabTestsDto } from './dto/import-branch-lab-tests.dto';
import { ImportBranchLabTestsByFilterDto } from './dto/import-branch-lab-tests-by-filter.dto';
import { BulkImportBranchLabTestsDto } from './dto/bulk-import-branch-lab-tests.dto';
import { SyncBranchLabTestsDto } from './dto/sync-branch-lab-tests.dto';
import { ListBranchLabTestsQueryDto } from './dto/list-branch-lab-tests-query.dto';
import { ListBranchLabTestsForBranchQueryDto } from './dto/list-branch-lab-tests-for-branch-query.dto';
import { UpdateBranchLabTestDto } from './dto/update-branch-lab-test.dto';
import { BulkEditBranchLabTestsDto } from './dto/bulk-edit-branch-lab-tests.dto';
import { SetBranchLabTestActiveDto } from './dto/set-branch-lab-test-active.dto';
import { ActiveBranchRequiredException } from './exceptions/branch-lab-test.exceptions';

/**
 * Branch **Lab Test List** endpoints (`/branch-lab-tests`). Business-authenticated;
 * the global `JwtAuthGuard` protects all routes. Tenant comes from the JWT
 * (`@CurrentTenant`) and the active branch from the JWT profile
 * (`@CurrentProfile`) — never from the request body (CLAUDE.md §4.7). Import/sync
 * routes are declared before `:id` so they aren't matched as ids.
 */
@Controller('branch-lab-tests')
export class BranchLabTestController {
  constructor(
    private readonly branchLabTestService: BranchLabTestService,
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
   * An explicit `branchId` (Business Admin, operating across its tenant's
   * branches) is validated to belong to the caller's tenant via `BranchService`
   * (throws otherwise) — the governance-correct "explicit id, tenant-checked"
   * path (CLAUDE.md §4.7). Omitted = the caller's active branch (Branch Admin).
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
   * Persist-import selected Master Data lab tests into the active branch's list.
   */
  @Post('import')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Imported lab tests into branch list',
  })
  import(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: ImportBranchLabTestsDto,
  ) {
    return this.branchLabTestService.importFromMasterData(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Persist-import every Master Data lab test matching the given search/
   * classification filters into the active branch's list ("select all" —
   * no client-supplied id list; the backend resolves the matches itself).
   */
  @Post('import-by-filter')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Imported lab tests into branch list by filter',
  })
  importByFilter(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: ImportBranchLabTestsByFilterDto,
  ) {
    return this.branchLabTestService.importFromMasterDataByFilter(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * "Import / Sync All List" → Import: copy the chosen Master Data lab tests into
   * several of one branch's pricing lists at once (create-only per list). The
   * branch is explicit (`dto.branchId`, validated — Business Admin cross-branch)
   * or the caller's active branch. Declared before `:id` so `bulk-import` isn't
   * matched as an id.
   */
  @Post('bulk-import')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Bulk-imported lab tests into multiple branch lists',
  })
  async bulkImport(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: BulkImportBranchLabTestsDto,
  ) {
    const branchId = await this.resolveTargetBranch(
      profile,
      tenantId,
      dto.branchId,
    );
    return this.branchLabTestService.bulkImportIntoLists(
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
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Synced branch lab tests from master data',
  })
  sync(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: SyncBranchLabTestsDto,
  ) {
    return this.branchLabTestService.syncFromMasterData(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Bulk-edit branch lab tests: apply per-row branch-tunable changes to the
   * selected ids. Declared before the `:id` routes so `bulk` isn't matched as
   * an id.
   */
  @Patch('bulk')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Bulk-edited branch lab tests',
  })
  bulkUpdate(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: BulkEditBranchLabTestsDto,
  ) {
    return this.branchLabTestService.bulkUpdate(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Tell the "Delete Selected" popup which of the selected lab tests can be deleted,
   * and why the others can't. Changes nothing.
   */
  @Post('bulk-delete/check')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.BR_LTL_BULK_EDIT)
  checkBulkRemove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Body() dto: BulkDeleteDto,
  ) {
    return this.branchLabTestService.checkBulkRemove(
      tenantId,
      this.requireBranch(profile),
      dto.ids,
    );
  }

  /**
   * Soft-delete the selected lab tests that nothing else depends on; the response
   * lists the ones left in place with the reasons.
   */
  @Post('bulk-delete')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSION_KEYS.BR_LTL_BULK_EDIT)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.DELETE,
    description: 'Bulk-removed branch lab tests',
    captureBody: true,
  })
  bulkRemove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: BulkDeleteDto,
  ) {
    return this.branchLabTestService.bulkRemove(
      tenantId,
      this.requireBranch(profile),
      personId,
      dto.ids,
    );
  }

  /**
   * Duplicate a branch lab test into an independent variant (same group).
   */
  @Post(':id/duplicate')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Duplicated a branch lab test',
  })
  duplicate(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.branchLabTestService.duplicate(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
    );
  }

  /**
   * Mark a branch lab test as its variant group's default (for order creation).
   */
  @Patch(':id/default')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Set default branch lab test',
  })
  setDefault(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.branchLabTestService.setDefault(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
    );
  }

  /**
   * List the active branch's Lab Test List (paginated + search + status).
   */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: ListBranchLabTestsQueryDto,
  ) {
    return this.branchLabTestService.findAll(
      tenantId,
      this.requireBranch(profile),
      query,
    );
  }

  /**
   * List a specific branch's Lab Test List rows for a caller with no active
   * branch of their own (Business Admin, viewing a branch they picked).
   * `branchId` is verified to belong to the caller's tenant first. Declared
   * before `:id` so it isn't matched as one.
   */
  @Get('by-branch')
  async findAllForBranch(
    @CurrentTenant() tenantId: string,
    @Query() query: ListBranchLabTestsForBranchQueryDto,
  ) {
    await this.branchService.findById(query.branchId, tenantId);
    const { branchId, ...rest } = query;
    return this.branchLabTestService.findAll(tenantId, branchId, rest);
  }

  /**
   * Fetch one branch lab test (with its clinical snapshot).
   */
  @Get(':id')
  findOne(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.branchLabTestService.findById(
      id,
      tenantId,
      this.requireBranch(profile),
    );
  }

  /**
   * Edit a branch lab test's branch-tunable fields.
   */
  @Put(':id')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Updated a branch lab test',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdateBranchLabTestDto,
  ) {
    return this.branchLabTestService.update(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
      dto,
    );
  }

  /**
   * Enable/disable a branch lab test.
   */
  @Patch(':id/active')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Toggled a branch lab test active state',
  })
  setActive(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: SetBranchLabTestActiveDto,
  ) {
    return this.branchLabTestService.setActive(
      id,
      tenantId,
      this.requireBranch(profile),
      personId,
      dto.isActive,
    );
  }

  /**
   * Soft-delete a branch lab test (remove it from the branch's list).
   */
  @Delete(':id')
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.DELETE,
    description: 'Removed a branch lab test',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.branchLabTestService.remove(
      id,
      tenantId,
      this.requireBranch(profile),
    );
  }
}
