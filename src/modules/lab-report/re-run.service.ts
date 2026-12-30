import {
  worklistRowBranchWhere,
  worklistRowDateWhere,
  type WorklistBranchScope,
} from './access/worklist-branch-scope';
import { Injectable } from '@nestjs/common';
import { ReRunStatus, type ReRunRequest } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { assertReportWritable } from './utils/sent-out-report.util';
import { LabReportService } from './lab-report.service';
import { RaiseReRunDto } from './dto/re-run.dto';
import { UpdateReRunStatusDto } from './dto/update-worklist-status.dto';
import {
  WORKLIST_REPORT_INCLUDE,
  attachWorklistBranchNames,
  attachWorklistSampleStatuses,
  resolveActorNames,
  toWorklistReportContext,
} from './entities/worklist.entity';
import {
  ActiveBranchRequiredException,
  LabReportNotFoundException,
  WorklistEntryNotFoundException,
} from './exceptions/lab-report.exceptions';

/**
 * Re-Run worklist (LABORATORY.docx §5.5, §8.1). Raising a re-run both resets
 * the LabReport (Result Done / Result Rejected / Error Reported -> Pending, results
 * cleared, via `LabReportService.resetForRerun`) and creates this tracking row, so the
 * report-side reset and the worklist-tracking-to-completion stay independent
 * concerns, matching the spec's "Re-Run Status reflects the current report
 * status ... independently". Uses `ReRunStatus`
 * (Pending/In Progress/Completed/Cancelled) — §8.1 never describes a "New" state
 * here, unlike Critical Alerts/Out of Range.
 */
@Injectable()
export class ReRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly labReportService: LabReportService,
  ) {}

  private requireBranch(branchId: string | null): string {
    if (!branchId) throw new ActiveBranchRequiredException();
    return branchId;
  }

  async raise(
    labReportId: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: RaiseReRunDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: {
        id: labReportId,
        tenantId,
        branchId: activeBranchId,
        deletedAt: null,
      },
    });
    if (!report) throw new LabReportNotFoundException(labReportId);
    await assertReportWritable(this.prisma, tenantId, labReportId);

    // One transaction: if the request cannot be saved, the results are not cleared either.
    let created!: ReRunRequest;
    await this.labReportService.resetForRerun(
      labReportId,
      tenantId,
      activeBranchId,
      actorId,
      async (tx) => {
        created = await tx.reRunRequest.create({
          data: {
            tenantId,
            branchId: activeBranchId,
            labReportId,
            status: ReRunStatus.PENDING,
            requestedBy: actorId,
            requestNotes: dto.notes,
          },
        });
        await this.labReportService.recordRerunRequestedInTx(
          tx,
          tenantId,
          labReportId,
          actorId,
          dto.notes,
        );
      },
    );

    return created;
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
    const rows = await this.prisma.reRunRequest.findMany({
      where: {
        tenantId,
        ...worklistRowBranchWhere(scope),
        ...worklistRowDateWhere(dates, scope.timeZone),
        deletedAt: null,
      },
      include: WORKLIST_REPORT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    let reports = rows.map((r) => toWorklistReportContext(r.labReport));
    reports = await attachWorklistBranchNames(this.prisma, tenantId, reports);
    reports = await attachWorklistSampleStatuses(
      this.prisma,
      tenantId,
      reports,
    );
    const requestedByName = await resolveActorNames(
      this.prisma,
      rows.map((r) => r.requestedBy),
    );

    return rows.map(({ labReport: _labReport, ...reRun }, i) => ({
      ...reRun,
      requestedByName:
        requestedByName.get(reRun.requestedBy) ?? reRun.requestedBy,
      report: reports[i],
    }));
  }

  async updateStatus(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: UpdateReRunStatusDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const entry = await this.prisma.reRunRequest.findFirst({
      where: {
        id,
        tenantId,
        deletedAt: null,
        // Tied to the REPORT's branch, not the branch stamped on this row when it
        // was raised: the row keeps that branch after the report is re-homed.
        labReport: { is: { branchId: activeBranchId, deletedAt: null } },
      },
    });
    if (!entry) throw new WorklistEntryNotFoundException('re_run_request', id);
    await assertReportWritable(this.prisma, tenantId, entry.labReportId, {
      refuseLocked: true,
    });

    const updated = await this.prisma.reRunRequest.update({
      where: { id },
      data: {
        status: dto.status,
        requestNotes: dto.notes ?? entry.requestNotes,
      },
    });

    await this.labReportService.recordWorklistHistory(
      tenantId,
      entry.labReportId,
      `re_run_status_${entry.status}_to_${dto.status}`.toLowerCase(),
      actorId,
      dto.notes,
    );

    return updated;
  }
}
