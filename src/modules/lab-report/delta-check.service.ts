import {
  worklistRowBranchWhere,
  worklistRowDateWhere,
  type WorklistBranchScope,
} from './access/worklist-branch-scope';
import { Injectable } from '@nestjs/common';
import { AlertReviewStatus, WorklistTrigger } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { assertReportWritable } from './utils/sent-out-report.util';
import { LabReportService } from './lab-report.service';
import { RaiseWorklistEntryDto } from './dto/raise-worklist-entry.dto';
import { UpdateAlertReviewStatusDto } from './dto/update-worklist-status.dto';
import {
  DELTA_CHECK_INCLUDE,
  attachWorklistBranchNames,
  attachWorklistSampleStatuses,
  toWorklistReportContext,
} from './entities/worklist.entity';
import {
  ActiveBranchRequiredException,
  LabReportNotFoundException,
  WorklistEntryNotFoundException,
} from './exceptions/lab-report.exceptions';
import { LabReportLockedException } from './exceptions/lab-report.exceptions';

/**
 * Delta Check worklist (LABORATORY.docx §5.2, §8.4). Shares the
 * `AlertReviewStatus` vocabulary with Critical Alerts and Out of Range
 * (New -> Acknowledged -> Under Review -> Initiate Rerun -> In Progress ->
 * Rerun Completed -> Accept & Release -> Resolved), distinct from the Re-Run
 * (`ReRunStatus`) and Schedule Test (`ScheduledTestStatus`) worklists. `raise`
 * covers the manual trigger; automatic
 * detection (abnormal vs. the patient's previous result) is out of scope for
 * this pass — `findPreviousResultValue` is provided as the lookup a future
 * automatic-trigger job would call.
 */
@Injectable()
export class DeltaCheckService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly labReportService: LabReportService,
  ) {}

  private requireBranch(branchId: string | null): string {
    if (!branchId) throw new ActiveBranchRequiredException();
    return branchId;
  }

  /**
   * Find the patient's most recent prior LabReportResultValue for the same
   * result parameter (excluding the current report), for delta comparison.
   */
  private async findPreviousResultValue(
    tenantId: string,
    patientId: string,
    resultParamId: string,
    excludeLabReportId: string,
  ) {
    return this.prisma.labReportResultValue.findFirst({
      where: {
        tenantId,
        resultParamId,
        deletedAt: null,
        labReportId: { not: excludeLabReportId },
        labReport: {
          orderItem: { order: { patientId } },
        },
      },
      orderBy: { enteredAt: 'desc' },
    });
  }

  async raise(
    labReportId: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: RaiseWorklistEntryDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: {
        id: labReportId,
        tenantId,
        branchId: activeBranchId,
        deletedAt: null,
      },
      include: { orderItem: { include: { order: true } } },
    });
    if (!report) throw new LabReportNotFoundException(labReportId);
    // A locked test cannot be edited or progressed until it is unlocked.
    if (report.isLocked) throw new LabReportLockedException(labReportId);
    await assertReportWritable(this.prisma, tenantId, labReportId);

    let previousResultValueId: string | undefined;
    if (dto.resultParamId) {
      const previous = await this.findPreviousResultValue(
        tenantId,
        report.orderItem.order.patientId,
        dto.resultParamId,
        labReportId,
      );
      previousResultValueId = previous?.id;
    }

    return this.prisma
      .withTenant(tenantId, async (tx) => {
        const delta = await tx.deltaCheck.create({
          data: {
            tenantId,
            branchId: activeBranchId,
            labReportId,
            status: AlertReviewStatus.NEW,
            trigger: WorklistTrigger.MANUAL,
            resultParamId: dto.resultParamId,
            previousResultValueId,
            createdBy: actorId,
          },
        });
        await tx.labReportNote.create({
          data: {
            tenantId,
            labReportId,
            category: 'DELTA',
            body: dto.notes,
            createdBy: actorId,
          },
        });
        return delta;
      })
      .then(async (delta) => {
        await this.labReportService.recordWorklistHistory(
          tenantId,
          labReportId,
          'delta_check_raised',
          actorId,
          dto.notes,
        );
        return delta;
      });
  }

  /**
   * The worklist's entries for the branches in `scope` (the caller's own branch by
   * default; several branches for "All Branches" — see
   * `TechnicianBranchAccessService.resolveScope`).
   */
  /**
   * @param dates optional order-date range (the Reporting screen's date filter)
   */
  async findAll(
    tenantId: string,
    scope: WorklistBranchScope,
    dates?: { dateFrom?: string; dateTo?: string },
  ) {
    const rows = await this.prisma.deltaCheck.findMany({
      where: {
        tenantId,
        ...worklistRowBranchWhere(scope),
        ...worklistRowDateWhere(dates, scope.timeZone),
        deletedAt: null,
      },
      include: DELTA_CHECK_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    let reports = rows.map((r) => toWorklistReportContext(r.labReport));
    reports = await attachWorklistBranchNames(this.prisma, tenantId, reports);
    reports = await attachWorklistSampleStatuses(
      this.prisma,
      tenantId,
      reports,
    );

    return rows.map(({ labReport: _labReport, ...delta }, i) => ({
      ...delta,
      report: reports[i],
    }));
  }

  async updateStatus(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: UpdateAlertReviewStatusDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const entry = await this.prisma.deltaCheck.findFirst({
      where: {
        id,
        tenantId,
        deletedAt: null,
        // Tied to the REPORT's branch, not the branch stamped on this row when it
        // was raised: the row keeps that branch after the report is re-homed.
        labReport: { is: { branchId: activeBranchId, deletedAt: null } },
      },
    });
    if (!entry) throw new WorklistEntryNotFoundException('delta_check', id);
    await assertReportWritable(this.prisma, tenantId, entry.labReportId, {
      refuseLocked: true,
    });

    const updated = await this.prisma.withTenant(tenantId, async (tx) => {
      const updatedEntry = await tx.deltaCheck.update({
        where: { id },
        data: { status: dto.status },
      });
      if (dto.notes) {
        await tx.labReportNote.create({
          data: {
            tenantId,
            labReportId: entry.labReportId,
            category: 'DELTA',
            body: dto.notes,
            createdBy: entry.createdBy ?? 'system',
          },
        });
      }
      return updatedEntry;
    });

    await this.labReportService.recordWorklistHistory(
      tenantId,
      entry.labReportId,
      `delta_check_status_${entry.status}_to_${dto.status}`.toLowerCase(),
      actorId,
      dto.notes,
    );

    return updated;
  }
}
