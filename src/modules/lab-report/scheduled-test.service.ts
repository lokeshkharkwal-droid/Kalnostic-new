import {
  worklistRowBranchWhere,
  worklistRowDateWhere,
  type WorklistBranchScope,
} from './access/worklist-branch-scope';
import { Injectable } from '@nestjs/common';
import { ScheduledTestStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { assertReportWritable } from './utils/sent-out-report.util';
import { LabReportDirectoryService } from './lab-report-directory.service';
import { LabReportService } from './lab-report.service';
import { ScheduleTestDto } from './dto/schedule-test.dto';
import { UpdateScheduledTestStatusDto } from './dto/update-worklist-status.dto';
import {
  SCHEDULED_TEST_INCLUDE,
  attachWorklistBranchNames,
  attachWorklistSampleStatuses,
  toAssignedTo,
  toWorklistReportContext,
} from './entities/worklist.entity';
import {
  ActiveBranchRequiredException,
  LabReportNotFoundException,
  WorklistEntryNotFoundException,
} from './exceptions/lab-report.exceptions';
import { LabReportLockedException } from './exceptions/lab-report.exceptions';

/**
 * Schedule Test worklist (LABORATORY.docx §5.6, §8.5). Per CR-03, there is no
 * standalone "+ Add Schedule" creation path — rows are created only via the
 * per-test Schedule action (`schedule`), and the same fields serve Reschedule
 * (`reschedule`) from the worklist itself. Uses `ScheduledTestStatus`
 * (Scheduled/In Progress/Rescheduled/Completed).
 */
@Injectable()
export class ScheduledTestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: LabReportDirectoryService,
    private readonly labReportService: LabReportService,
  ) {}

  private requireBranch(branchId: string | null): string {
    if (!branchId) throw new ActiveBranchRequiredException();
    return branchId;
  }

  async schedule(
    labReportId: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: ScheduleTestDto,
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
    // A locked test cannot be edited or progressed until it is unlocked.
    if (report.isLocked) throw new LabReportLockedException(labReportId);
    await assertReportWritable(this.prisma, tenantId, labReportId);

    if (dto.assignedToId) {
      await this.directory.assertActiveTechnician(
        tenantId,
        activeBranchId,
        dto.assignedToId,
      );
    }

    return this.prisma
      .withTenant(tenantId, async (tx) => {
        const scheduled = await tx.scheduledTest.create({
          data: {
            tenantId,
            branchId: activeBranchId,
            labReportId,
            status: ScheduledTestStatus.SCHEDULED,
            scheduledAt: new Date(dto.scheduledAt),
            dispatchAt: dto.dispatchAt ? new Date(dto.dispatchAt) : undefined,
            assignedToId: dto.assignedToId,
            createdBy: actorId,
          },
          include: SCHEDULED_TEST_INCLUDE,
        });
        if (dto.notes) {
          await tx.labReportNote.create({
            data: {
              tenantId,
              labReportId,
              category: 'SCHEDULE',
              body: dto.notes,
              createdBy: actorId,
            },
          });
        }
        const { labReport, assignedTo, ...rest } = scheduled;
        return {
          ...rest,
          report: toWorklistReportContext(labReport),
          assignedTo: toAssignedTo(assignedTo),
        };
      })
      .then(async (result) => {
        await this.labReportService.recordWorklistHistory(
          tenantId,
          labReportId,
          'scheduled_test_created',
          actorId,
          dto.notes,
        );
        return result;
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
    const rows = await this.prisma.scheduledTest.findMany({
      where: {
        tenantId,
        ...worklistRowBranchWhere(scope),
        ...worklistRowDateWhere(dates, scope.timeZone),
        deletedAt: null,
      },
      include: SCHEDULED_TEST_INCLUDE,
      orderBy: { scheduledAt: 'asc' },
    });
    let reports = rows.map((r) => toWorklistReportContext(r.labReport));
    reports = await attachWorklistBranchNames(this.prisma, tenantId, reports);
    reports = await attachWorklistSampleStatuses(
      this.prisma,
      tenantId,
      reports,
    );

    return rows.map(({ labReport: _labReport, assignedTo, ...rest }, i) => ({
      ...rest,
      report: reports[i],
      assignedTo: toAssignedTo(assignedTo),
    }));
  }

  /** Reschedule — same fields as `schedule`, applied to an existing row. */
  async reschedule(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: ScheduleTestDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const entry = await this.prisma.scheduledTest.findFirst({
      where: {
        id,
        tenantId,
        deletedAt: null,
        // Tied to the REPORT's branch, not the branch stamped on this row when it
        // was raised: the row keeps that branch after the report is re-homed.
        labReport: { is: { branchId: activeBranchId, deletedAt: null } },
      },
    });
    if (!entry) throw new WorklistEntryNotFoundException('scheduled_test', id);
    await assertReportWritable(this.prisma, tenantId, entry.labReportId, {
      refuseLocked: true,
    });

    if (dto.assignedToId) {
      await this.directory.assertActiveTechnician(
        tenantId,
        activeBranchId,
        dto.assignedToId,
      );
    }

    const result = await this.prisma.withTenant(tenantId, async (tx) => {
      const updated = await tx.scheduledTest.update({
        where: { id },
        data: {
          scheduledAt: new Date(dto.scheduledAt),
          dispatchAt: dto.dispatchAt ? new Date(dto.dispatchAt) : undefined,
          assignedToId: dto.assignedToId,
        },
        include: SCHEDULED_TEST_INCLUDE,
      });
      if (dto.notes) {
        await tx.labReportNote.create({
          data: {
            tenantId,
            labReportId: entry.labReportId,
            category: 'SCHEDULE',
            body: dto.notes,
            createdBy: actorId,
          },
        });
      }
      const { labReport, assignedTo, ...rest } = updated;
      return {
        ...rest,
        report: toWorklistReportContext(labReport),
        assignedTo: toAssignedTo(assignedTo),
      };
    });

    await this.labReportService.recordWorklistHistory(
      tenantId,
      entry.labReportId,
      'scheduled_test_rescheduled',
      actorId,
      dto.notes,
    );

    return result;
  }

  async updateStatus(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: UpdateScheduledTestStatusDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const entry = await this.prisma.scheduledTest.findFirst({
      where: {
        id,
        tenantId,
        deletedAt: null,
        // Tied to the REPORT's branch, not the branch stamped on this row when it
        // was raised: the row keeps that branch after the report is re-homed.
        labReport: { is: { branchId: activeBranchId, deletedAt: null } },
      },
    });
    if (!entry) throw new WorklistEntryNotFoundException('scheduled_test', id);
    await assertReportWritable(this.prisma, tenantId, entry.labReportId, {
      refuseLocked: true,
    });

    const updated = await this.prisma.withTenant(tenantId, async (tx) => {
      const updatedEntry = await tx.scheduledTest.update({
        where: { id },
        data: { status: dto.status },
      });
      if (dto.notes) {
        await tx.labReportNote.create({
          data: {
            tenantId,
            labReportId: entry.labReportId,
            category: 'SCHEDULE',
            body: dto.notes,
            createdBy: actorId,
          },
        });
      }
      return updatedEntry;
    });

    await this.labReportService.recordWorklistHistory(
      tenantId,
      entry.labReportId,
      `scheduled_test_status_${entry.status}_to_${dto.status}`.toLowerCase(),
      actorId,
      dto.notes,
    );

    return updated;
  }
}
