import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { AuditAction, AuditModule, BranchListSyncKind } from '@prisma/client';
import { BranchListSyncJobService } from './branch-list-sync-job.service';
import { StartBulkListSyncJobDto } from './dto/start-branch-list-sync-job.dto';
import { BranchService } from '../branch/branch.service';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { Audit } from '../../common/decorators/audit.decorator';
import { ActiveBranchRequiredException } from '../branch-lab-test/exceptions/branch-lab-test.exceptions';

/**
 * Cross-branch, multi-list "Import / Sync All List" → **Sync** jobs
 * (`/lab-list-sync`). Starts a background reconcile of several (or all) of one
 * branch's Lab Test / Lab Panel lists in a single job, and exposes a
 * tenant-scoped poll so the modal can watch jobs it started for **any** branch
 * (Business Admin operates across its tenant's branches). The classic one-branch,
 * one-list Branch Admin sync keeps its own `/branch-lab-{tests,panels}/sync/jobs`
 * controllers — those are untouched.
 */
@Controller('lab-list-sync')
export class LabListSyncController {
  constructor(
    private readonly syncJobService: BranchListSyncJobService,
    private readonly branchService: BranchService,
  ) {}

  /**
   * Resolve the target branch: an explicit `branchId` is validated against the
   * caller's tenant (Business Admin cross-branch); omitted = the active branch.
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
    if (!profile.branchId) throw new ActiveBranchRequiredException();
    return profile.branchId;
  }

  /**
   * Start a bulk sync of a branch's lists of one kind; returns 202 with the job.
   * Poll `GET /lab-list-sync/jobs/:jobId` for progress + result. 409
   * `BRANCH_LIST_SYNC_ALREADY_RUNNING` if a sync of that kind is already running
   * for the branch.
   */
  @Post('bulk')
  @HttpCode(HttpStatus.ACCEPTED)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Started bulk sync of branch lists from master data',
  })
  async startBulk(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: StartBulkListSyncJobDto,
  ) {
    const branchId = await this.resolveTargetBranch(
      profile,
      tenantId,
      dto.branchId,
    );
    return this.syncJobService.start(
      tenantId,
      branchId,
      personId,
      dto.kind ?? BranchListSyncKind.LAB_TEST,
      dto.listIds,
    );
  }

  /** One bulk-sync job of this tenant (any branch): live progress, then result/error. */
  @Get('jobs/:jobId')
  get(
    @CurrentTenant() tenantId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.syncJobService.getByTenant(jobId, tenantId);
  }
}
