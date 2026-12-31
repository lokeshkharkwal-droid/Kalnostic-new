import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import type { Response } from 'express';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { PermissionCheckService } from '../permissions/services/permission-check.service';
import {
  RequirePermission,
  RequireAnyPermission,
} from '../permissions/decorators/require-permission.decorator';
import {
  PERMISSION_KEYS,
  LAB_RESUBMIT_KEYS,
} from '../permissions/constants/module-permissions.constant';
import { LabReportService } from './lab-report.service';
import { TatService } from './tat.service';
import { ReRunService } from './re-run.service';
import { CriticalAlertService } from './critical-alert.service';
import { OutOfRangeService } from './out-of-range.service';
import { DeltaCheckService } from './delta-check.service';
import { ScheduledTestService } from './scheduled-test.service';
import { MultiStepProcessService } from './multi-step-process.service';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import { LabReportCatalogueOptionsQueryDto } from './dto/lab-report-catalogue-options-query.dto';
import { ClearGroupResultsDto } from './dto/clear-group-results.dto';
import { UpsertResultValuesDto } from './dto/upsert-result-values.dto';
import { ReferenceRangeQueryDto } from './dto/reference-range-query.dto';
import { ReferenceRangeMethodsQueryDto } from './dto/reference-range-methods-query.dto';
import { ReferenceRangeCandidatesQueryDto } from './dto/reference-range-candidates-query.dto';
import { PrintReportDto } from './dto/print-report.dto';
import {
  ShareOrderReportDto,
  ShareAllOrderReportDto,
} from './dto/share-order-report.dto';
import {
  CreateLabReportNoteDto,
  ListLabReportNotesDto,
} from './dto/lab-report-note.dto';
import { RaiseReRunDto } from './dto/re-run.dto';
import { RaiseWorklistEntryDto } from './dto/raise-worklist-entry.dto';
import { ScheduleTestDto } from './dto/schedule-test.dto';
import {
  AdvanceMultiStepStageDto,
  AssignMultiStepProcessDto,
} from './dto/multi-step-process.dto';
import {
  ActionNotesDto,
  RequiredActionNotesDto,
} from './dto/notes-attachments.dto';
import { ApproveReportDto } from './dto/approve-report.dto';
import { ReleaseProvisionalDto } from './dto/release-provisional.dto';
import { UpdateProvisionalResultsDto } from './dto/update-provisional-results.dto';
import { UpdateContentSectionsDto } from './dto/update-content-sections.dto';
import { UpdateNotePrintSectionsDto } from './dto/update-note-print-sections.dto';
import { UpdateOverallResultDto } from './dto/update-overall-result.dto';
import { UpdateParameterNoteDto } from './dto/update-parameter-note.dto';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Audit } from '../../common/decorators/audit.decorator';
import { TechnicianBranchAccessService } from './access/technician-branch-access.service';
import { STATUS_ACCESS_KEYS } from './access/worklist-branch-scope';
import {
  AllowSenderLinkRead,
  ReportBranchScope,
  ReportBranchScopeGuard,
} from './access/report-branch-scope.guard';
import { ReportDepartmentGuard } from './access/report-department.guard';

/**
 * Technician Reporting endpoints (LABORATORY.docx §1-6). Business-authenticated;
 * tenant + active branch come from the JWT, never the body (CLAUDE.md §4.7).
 * Static sub-paths (`counts`) are declared before `:id` so they aren't captured
 * as ids, mirroring PhlebotomistScheduleController's ordering convention.
 */
@Controller('lab-reports')
@UseGuards(ReportBranchScopeGuard, ReportDepartmentGuard, PermissionGuard)
@ReportBranchScope({ entity: 'report' })
export class LabReportController {
  constructor(
    private readonly branchAccess: TechnicianBranchAccessService,
    private readonly labReportService: LabReportService,
    private readonly tatService: TatService,
    private readonly reRunService: ReRunService,
    private readonly criticalAlertService: CriticalAlertService,
    private readonly outOfRangeService: OutOfRangeService,
    private readonly deltaCheckService: DeltaCheckService,
    private readonly scheduledTestService: ScheduledTestService,
    private readonly multiStepProcessService: MultiStepProcessService,
    private readonly permissionCheck: PermissionCheckService,
  ) {}

  @Get('counts')
  async getCounts(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Query() query: ListLabReportsDto,
  ) {
    const scope = await this.branchAccess.resolveScope(
      tenantId,
      personId,
      profile,
      query.branchId,
    );
    return this.labReportService.getCounts(tenantId, scope, query, personId);
  }

  /**
   * The branches the caller may reach through the Technician module (branch
   * access + Technician-module access), own branch first, each with the caller's
   * permission keys and visible statuses AT THAT BRANCH. Feeds the worklist's
   * branch dropdown and the per-report action gating — permissions stay separate
   * per branch. Declared before `:id` so it isn't captured as a report id.
   */
  @Get('branch-access')
  async getBranchAccess(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
  ) {
    const access = await this.branchAccess.resolve(tenantId, personId, profile);
    return access.map((a) => ({
      branchId: a.branchId,
      branchName: a.branchName,
      profileKey: a.profileKey,
      isActiveBranch: a.isActiveBranch,
      isAdmin: a.isAdmin,
      permissions: [...a.permissions],
      visibleStatuses:
        a.visibleStatuses === 'ALL' ? 'ALL' : [...a.visibleStatuses],
    }));
  }

  @Get('options')
  getOptions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
  ) {
    return this.labReportService.getOptions(tenantId, profile.branchId);
  }

  /**
   * Paginated, searchable Lab Test options for the Reporting Worklist's
   * filter row — split out of `getOptions()` since a tenant can have
   * thousands of active tests. Declared before `:id` so it isn't captured as
   * a report id.
   */
  @Get('lab-test-options')
  getLabTestOptions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: LabReportCatalogueOptionsQueryDto,
  ) {
    return this.labReportService.getLabTestOptions(
      tenantId,
      profile.branchId,
      query,
    );
  }

  /** Paginated, searchable Lab Panel options — mirrors `lab-test-options`. */
  @Get('lab-panel-options')
  getLabPanelOptions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: LabReportCatalogueOptionsQueryDto,
  ) {
    return this.labReportService.getLabPanelOptions(
      tenantId,
      profile.branchId,
      query,
    );
  }

  /**
   * Paginated, searchable External Ref. Center options for the Reporting Worklist's
   * filter row: the partner labs samples were forwarded to (distinct names in use).
   * Declared before `:id` so it isn't captured as a report id.
   */
  @Get('external-center-options')
  getExternalCenterOptions(
    @CurrentTenant() tenantId: string,
    @Query() query: LabReportCatalogueOptionsQueryDto,
  ) {
    return this.labReportService.getExternalCenterOptions(tenantId, query);
  }

  /**
   * TAT analytics summary (SRS §9): counts by band, average net working time
   * and breach rate over the reports the worklist's Approved tab counts. Takes
   * the same filters as `counts` (`status` is ignored — always Approved) and
   * the same branch/department scope, so the totals agree. Declared before
   * `:id` routes so `tat` isn't captured as a report id.
   */
  @Get('tat/summary')
  async getTatSummary(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Query() query: ListLabReportsDto,
  ) {
    // Same branch resolution as `counts`: an explicit branch (or `all`) must be one
    // the caller may reach through the Technician module (throws
    // BRANCH_NOT_ACCESSIBLE otherwise).
    const scope = await this.branchAccess.resolveScope(
      tenantId,
      personId,
      profile,
      query.branchId,
    );
    return this.labReportService.getTatSummary(
      tenantId,
      scope,
      query,
      personId,
    );
  }

  @Get()
  async findAll(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Query() query: ListLabReportsDto,
  ) {
    const scope = await this.branchAccess.resolveScope(
      tenantId,
      personId,
      profile,
      query.branchId,
    );
    return this.labReportService.findAll(
      tenantId,
      scope,
      query,
      personId,
      profile.branchId,
    );
  }

  /**
   * Print All (order-console's "Lab All Report" action). Declared before
   * `:id` routes — same convention as `tat/summary` above — so `order` isn't
   * captured as a report id. Streams the rendered PDF directly, matching
   * `:id/print`'s own binary-response pattern.
   */
  @Post('order/:orderId/print-all')
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.OTHER,
    description: 'Printed all reports for an order',
  })
  async printAll(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('orderId') orderId: string,
    @Body() dto: PrintReportDto,
    @Res() res: Response,
  ): Promise<void> {
    // The order's reports in every branch the caller is authorised for (own
    // branch always) — a sample sent to another branch leaves its report there.
    const scope = await this.branchAccess.resolveScope(
      tenantId,
      personId,
      profile,
      'all',
    );
    const pdf = await this.labReportService.printAllForOrder(
      orderId,
      tenantId,
      profile.branchId,
      dto.templateId,
      dto.orderItemIds,
      scope,
      false,
      personId,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="order-${orderId}-all-reports.pdf"`,
    );
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /**
   * "Share and Inform" (Order Console): queue the order's lab report to the
   * patient over one channel using the tenant's activated
   * `console_lab_report_as_attachment` template. Declared before `:id` so
   * `order` isn't captured as a report id.
   */
  /**
   * Preload for the Share and Inform popup: patient contacts + which channels
   * have an activated console-share template. Declared before `:id`.
   */
  @Get('order/:orderId/share-info')
  async shareInfo(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('orderId') orderId: string,
  ) {
    return this.labReportService.getShareInfo(
      orderId,
      tenantId,
      profile.branchId,
      await this.branchAccess.resolveScope(tenantId, personId, profile, 'all'),
    );
  }

  @Post('order/:orderId/share')
  @Audit({
    module: AuditModule.COMMUNICATION,
    action: AuditAction.CREATE,
    description: 'Shared an order lab report with the patient',
  })
  async shareOrderReport(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('orderId') orderId: string,
    @Body() dto: ShareOrderReportDto,
  ) {
    return this.labReportService.shareOrderReport(
      orderId,
      tenantId,
      profile.branchId,
      dto,
      personId,
      await this.branchAccess.resolveScope(tenantId, personId, profile, 'all'),
    );
  }

  /**
   * "Share All": send the order's lab report to the patient over every channel
   * the tenant has activated a `console_lab_report_as_attachment` template for
   * (Email / SMS / WhatsApp / in-app IAM) in one request. Returns a per-channel
   * result summary; a channel with no activated template is skipped, not an
   * error. Declared before `:id` so `order` isn't captured as a report id.
   */
  @Post('order/:orderId/share-all')
  @Audit({
    module: AuditModule.COMMUNICATION,
    action: AuditAction.CREATE,
    description: 'Shared an order lab report with the patient on all channels',
  })
  async shareAllOrderReport(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('orderId') orderId: string,
    @Body() dto: ShareAllOrderReportDto,
  ) {
    return this.labReportService.shareAllForOrder(
      orderId,
      tenantId,
      profile.branchId,
      dto,
      personId,
      await this.branchAccess.resolveScope(tenantId, personId, profile, 'all'),
    );
  }

  @Get(':id')
  findOne(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.findByIdForViewer(
      id,
      tenantId,
      profile.branchId,
      personId,
    );
  }

  /**
   * Analytical-TAT breakdown for one report (SRS §6.2): net working time
   * Accepted→Approved (or "now" while in-flight), excluding breaks/closed
   * hours/non-scheduled days, with the resulting band vs the test's Max TAT.
   */
  @Get(':id/tat')
  getTat(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.tatService.computeForReport(id, tenantId, profile.branchId);
  }

  @Get(':id/history')
  getHistory(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.labReportService.getHistory(id, tenantId, profile.branchId);
  }

  /** Order Notes / Sample Notes / Tech Notes tabs (LABORATORY.docx §4.2). */
  @Get(':id/notes')
  findNotes(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query() query: ListLabReportNotesDto,
  ) {
    return this.labReportService.findNotes(
      id,
      tenantId,
      profile.branchId,
      query,
    );
  }

  @Post(':id/notes')
  @RequirePermission(PERMISSION_KEYS.LAB_UPDATE_TECH_NOTES)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.CREATE,
    description: 'Added an order/sample/tech note',
  })
  createNote(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: CreateLabReportNoteDto,
  ) {
    return this.labReportService.createNote(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Get(':id/reference-range/methods')
  listMethodsForParam(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query() query: ReferenceRangeMethodsQueryDto,
  ) {
    return this.labReportService.listMethodsForParam(
      id,
      tenantId,
      profile.branchId,
      query,
    );
  }

  @Get(':id/reference-range')
  resolveReferenceRange(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query() query: ReferenceRangeQueryDto,
  ) {
    return this.labReportService.resolveReferenceRange(
      id,
      tenantId,
      profile.branchId,
      query,
    );
  }

  @Get(':id/reference-range/candidates')
  listReferenceRangeCandidates(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query() query: ReferenceRangeCandidatesQueryDto,
  ) {
    return this.labReportService.listReferenceRangeCandidates(
      id,
      tenantId,
      profile.branchId,
      query,
    );
  }

  /** Print/Download Report (LABORATORY.docx §6.10). Streams the rendered PDF
   * back directly, matching `PdfReportTemplateController.generate`'s own
   * binary-response pattern (bypasses `ResponseInterceptor`'s JSON envelope). */
  @AllowSenderLinkRead()
  @Post(':id/print')
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.OTHER,
    description: 'Printed/downloaded a report',
  })
  async print(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('sender_link_read') senderLinkRead: boolean | undefined,
    @Param('id') id: string,
    @Body() dto: PrintReportDto,
    @Res() res: Response,
  ): Promise<void> {
    // A branch that only holds the look-only sender link prints unfinished
    // results as "Result pending", exactly like Print All.
    const pdf = await this.labReportService.print(
      id,
      tenantId,
      profile.branchId,
      dto.templateId,
      dto.type,
      false,
      !!senderLinkRead,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="lab-report-${id}.pdf"`,
    );
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /**
   * Clear Results (CR-04 v4.0): empties every value of one result group (typed, default, analyzer and calculated) while the report
   * is Pending, Partial Pending or Saved. Needs the same permission as entering a result.
   */
  @Post(':id/clear-group-results')
  @RequirePermission(PERMISSION_KEYS.LAB_ENTER_RESULT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Cleared the results of a lab report result group',
  })
  clearGroupResults(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ClearGroupResultsDto,
  ) {
    return this.labReportService.clearGroupResults(
      id,
      tenantId,
      profile.branchId,
      dto,
      personId,
    );
  }

  @Patch(':id/results')
  @RequirePermission(PERMISSION_KEYS.LAB_ENTER_RESULT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Entered lab report result values',
  })
  async upsertResults(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpsertResultValuesDto,
  ) {
    // Whether this user may pick any Highlight style (Abnormal Flag Logic v1.3). Looked up here,
    // where the request context is, and handed to the service — which enforces it per value.
    const canChangeAbnormalStyle = await this.permissionCheck.has(
      {
        tenantId,
        personId,
        branchId: profile.branchId,
        profileKey: profile.profileKey,
      },
      PERMISSION_KEYS.LAB_CHANGE_ABNORMAL_STYLE,
    );
    return this.labReportService.upsertResultValues(
      id,
      tenantId,
      profile.branchId,
      dto,
      personId,
      { canChangeAbnormalStyle },
    );
  }

  /**
   * Update "Useful For"/"Interpretation" — gated per-field by
   * `TechnicianSetting.isUsefulForEditable`/`isInterpretationEditable`
   * (both default false). Writes through to the report's underlying master
   * `LabTest` record; "Limitations"/"References" are not accepted here and
   * stay permanently read-only.
   */
  @Patch(':id/content-sections')
  @RequirePermission(PERMISSION_KEYS.LAB_EDIT_REPORT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: "Updated a lab report's content sections",
  })
  updateContentSections(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Body() dto: UpdateContentSectionsDto,
  ) {
    return this.labReportService.updateContentSections(
      id,
      tenantId,
      profile.branchId,
      dto,
    );
  }

  /**
   * Choose which of the five Notes sections are LEFT OUT of this report's
   * printed version (the checkbox beside each section on the report). The body's
   * `excludedSections` replaces the stored list; an empty list prints all five.
   * It only changes the printed and shared PDF, never what the screen shows. It works
   * whether the matching Branch Setting (Branch Settings > Technician Settings > Report
   * Printing: Lab Test / Lab Panel) is ON or OFF: that setting only sets the default
   * selection until a choice is saved. No permission key by design; the report's write
   * locks still apply (locked, sent-out and cancelled reports are refused), and so does
   * the status rule (only while Pending, Partial Pending or Saved).
   */
  @Patch(':id/note-print-sections')
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Updated which notes sections print on a lab report',
  })
  updateNotePrintSections(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Body() dto: UpdateNotePrintSectionsDto,
  ) {
    return this.labReportService.updateNotePrintSections(
      id,
      tenantId,
      profile.branchId,
      dto,
    );
  }

  /**
   * Apply an Overall Result template to ONE result parameter on a report, or
   * edit that parameter's already-applied content — gated by
   * `TechnicianSetting.isOverallResultEditable` (default false). Each
   * parameter holds its own independently-applied result; this never touches
   * any other parameter's on the same report. See `UpdateOverallResultDto`'s
   * doc comment for how the two actions (apply vs. edit) are distinguished.
   */
  @Patch(':id/overall-result/:resultParamId')
  @RequirePermission(PERMISSION_KEYS.LAB_EDIT_REPORT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: "Updated a lab report parameter's overall result",
  })
  updateOverallResult(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Param('resultParamId') resultParamId: string,
    @Body() dto: UpdateOverallResultDto,
  ) {
    return this.labReportService.updateOverallResult(
      id,
      tenantId,
      profile.branchId,
      resultParamId,
      dto,
    );
  }

  /**
   * Save the technician's own text for ONE result parameter's Note on this report (the Notes icon beside Sync on
   * Patient Entry / Test Entry). The parameter's configured Note is only the default and is never changed here.
   * Allowed while the report is Pending, Partial Pending or Saved (409 afterwards, like the result values). No
   * technician setting gates it. See `UpdateParameterNoteDto`.
   */
  @Patch(':id/parameter-note/:resultParamId')
  @RequirePermission(PERMISSION_KEYS.LAB_EDIT_REPORT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: "Updated a lab report parameter's note",
  })
  updateParameterNote(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Param('resultParamId') resultParamId: string,
    @Body() dto: UpdateParameterNoteDto,
  ) {
    return this.labReportService.updateParameterNote(
      id,
      tenantId,
      profile.branchId,
      resultParamId,
      dto,
    );
  }

  @Post(':id/save')
  @RequirePermission(PERMISSION_KEYS.LAB_ENTER_RESULT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Saved a lab report',
  })
  save(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.save(id, tenantId, profile.branchId, personId);
  }

  @Post(':id/submit')
  @RequirePermission(PERMISSION_KEYS.LAB_ENTER_RESULT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Submitted a lab report for validation',
  })
  submit(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.submit(
      id,
      tenantId,
      profile.branchId,
      personId,
    );
  }

  @Post(':id/validate')
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_VALIDATION_PENDING)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Validated a lab report',
  })
  validate(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ActionNotesDto,
  ) {
    return this.labReportService.validate(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto.notes,
    );
  }

  /**
   * Release a Provisional Report (CR-04): validates the report on the way when it is still in
   * Validation Pending, stores an immutable numbered version and sets the status to Provisional.
   */
  @Post(':id/provisional')
  @RequirePermission(PERMISSION_KEYS.LAB_RELEASE_PROVISIONAL)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Released a provisional lab report',
  })
  releaseProvisional(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ReleaseProvisionalDto,
  ) {
    return this.labReportService.releaseProvisional(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
      // Releasing also does the work of the report's current status, so that status's access
      // permission is required as well (a release grant alone must not let someone validate).
      (status) =>
        this.permissionCheck.assert(
          {
            tenantId,
            personId,
            branchId: profile.branchId,
            profileKey: profile.profileKey,
          },
          STATUS_ACCESS_KEYS[status],
        ),
    );
  }

  /**
   * "Update Results" (CR-04 v4.0): correct a Provisionally Approved report in place. Same status, same version, no new release;
   * Registration, B2B and the Order Console print the corrected copy at once. Every corrected parameter is written to the Audit
   * Trail with its old and new value.
   */
  @Post(':id/update-results')
  @RequirePermission(PERMISSION_KEYS.LAB_RELEASE_PROVISIONAL)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Updated the results of a provisional lab report',
  })
  async updateProvisionalResults(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: UpdateProvisionalResultsDto,
  ) {
    const who = {
      tenantId,
      personId,
      branchId: profile.branchId,
      profileKey: profile.profileKey,
    };
    const canChangeAbnormalStyle = await this.permissionCheck.has(
      who,
      PERMISSION_KEYS.LAB_CHANGE_ABNORMAL_STYLE,
    );
    return this.labReportService.updateProvisionalResults(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
      { canChangeAbnormalStyle },
      // The Provisionally Approved tab's own access permission, as for the release and the version list.
      (status) => this.permissionCheck.assert(who, STATUS_ACCESS_KEYS[status]),
    );
  }

  /** The provisional versions of a report, newest first (version history table). */
  @Get(':id/versions')
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_PROVISIONAL)
  listVersions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.labReportService.listVersions(id, tenantId, profile.branchId);
  }

  /** One released provisional version with its frozen result data, for the version view (staff only). */
  @Get(':id/versions/:versionNo')
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_PROVISIONAL)
  getVersion(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Param('versionNo', ParseIntPipe) versionNo: number,
  ) {
    return this.labReportService.getVersion(
      id,
      versionNo,
      tenantId,
      profile.branchId,
    );
  }

  /** Reprint one released provisional version exactly as it was released (staff only). */
  @Post(':id/versions/:versionNo/print')
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_PROVISIONAL)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.OTHER,
    description: 'Reprinted a released provisional report version',
  })
  async printVersion(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Param('versionNo', ParseIntPipe) versionNo: number,
    @Body() dto: PrintReportDto,
    @Res() res: Response,
  ): Promise<void> {
    const pdf = await this.labReportService.printVersion(
      id,
      versionNo,
      tenantId,
      profile.branchId,
      dto.templateId,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="lab-report-${id}-provisional-${versionNo}.pdf"`,
    );
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  @Post(':id/edit-report')
  @RequirePermission(PERMISSION_KEYS.LAB_EDIT_REPORT)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Sent a lab report back for editing',
  })
  editReport(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.editReport(
      id,
      tenantId,
      profile.branchId,
      personId,
    );
  }

  @Post(':id/reject')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_RESULT_REJECTED)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Rejected a lab report',
  })
  reject(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RequiredActionNotesDto,
  ) {
    return this.labReportService.reject(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto.notes,
    );
  }

  @Post(':id/resubmit')
  @RequireAnyPermission(...LAB_RESUBMIT_KEYS)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Resubmitted a corrected lab report',
  })
  resubmit(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.resubmit(
      id,
      tenantId,
      profile.branchId,
      personId,
    );
  }

  @Get(':id/signatory-candidates')
  getSignatoryCandidates(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.labReportService.getSignatoryCandidates(
      id,
      tenantId,
      profile.branchId,
    );
  }

  @Post(':id/approve')
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Approved a lab report',
  })
  approve(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ApproveReportDto,
  ) {
    return this.labReportService.approve(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
      () =>
        this.permissionCheck.assert(
          {
            tenantId,
            personId,
            branchId: profile.branchId,
            profileKey: profile.profileKey,
          },
          PERMISSION_KEYS.LAB_ACCESS_PROVISIONAL,
        ),
    );
  }

  @Post(':id/publish')
  @RequirePermission(PERMISSION_KEYS.LAB_ACCESS_APPROVED)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Published a lab report',
  })
  publish(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.publish(
      id,
      tenantId,
      profile.branchId,
      personId,
    );
  }

  @Post(':id/error-reported')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_ERROR_REPORTED)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Flagged a lab report as errored',
  })
  errorReported(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RequiredActionNotesDto,
  ) {
    return this.labReportService.errorReported(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto.notes,
    );
  }

  @Post(':id/lock')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_LOCK_TEST)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Locked a lab report',
  })
  lock(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ActionNotesDto,
  ) {
    return this.labReportService.lock(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto.notes,
    );
  }

  /**
   * Unlock a locked report. Gated by the same permission as Lock Test: whoever
   * can lock a test can unlock it.
   */
  @Post(':id/unlock')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_LOCK_TEST)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Unlocked a lab report',
  })
  unlock(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
  ) {
    return this.labReportService.unlock(
      id,
      tenantId,
      profile.branchId,
      personId,
    );
  }

  @Post(':id/update-status')
  @RequirePermission(PERMISSION_KEYS.LAB_UPDATE_TECH_NOTES)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Added a status update note to a lab report',
  })
  updateStatus(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RequiredActionNotesDto,
  ) {
    return this.labReportService.updateStatus(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto.notes,
    );
  }

  @Post(':id/re-run')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_RE_RUN)
  @Audit({
    module: AuditModule.LAB_REPORT,
    action: AuditAction.UPDATE,
    description: 'Raised a re-run request for a lab report',
  })
  reRun(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RaiseReRunDto,
  ) {
    return this.reRunService.raise(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Post(':id/critical-alert')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_CRITICAL_ALERT)
  @Audit({
    module: AuditModule.CRITICAL_ALERT,
    action: AuditAction.CREATE,
    description: 'Raised a critical alert for a lab report',
  })
  raiseCriticalAlert(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RaiseWorklistEntryDto,
  ) {
    return this.criticalAlertService.raise(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Post(':id/out-of-range')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_OOR)
  @Audit({
    module: AuditModule.OUT_OF_RANGE_FLAG,
    action: AuditAction.CREATE,
    description: 'Flagged a lab report result as out of range',
  })
  raiseOutOfRange(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RaiseWorklistEntryDto,
  ) {
    return this.outOfRangeService.raise(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Post(':id/delta-check')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_DELTA_CHECK)
  @Audit({
    module: AuditModule.DELTA_CHECK,
    action: AuditAction.CREATE,
    description: 'Raised a delta check for a lab report',
  })
  raiseDeltaCheck(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: RaiseWorklistEntryDto,
  ) {
    return this.deltaCheckService.raise(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Post(':id/schedule')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_SCHEDULED)
  @Audit({
    module: AuditModule.SCHEDULED_TEST,
    action: AuditAction.CREATE,
    description: 'Scheduled a test',
  })
  scheduleTest(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ScheduleTestDto,
  ) {
    return this.scheduledTestService.schedule(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Get(':id/multi-step-process')
  getMultiStepProcess(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.multiStepProcessService.findByReport(
      id,
      tenantId,
      profile.branchId,
    );
  }

  @Post(':id/multi-step-process')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_MULTISTEP)
  @Audit({
    module: AuditModule.MULTI_STEP_PROCESS,
    action: AuditAction.CREATE,
    description: 'Assigned a multi-step test process',
  })
  assignMultiStepProcess(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: AssignMultiStepProcessDto,
  ) {
    return this.multiStepProcessService.assign(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  @Post(':id/multi-step-process/advance')
  @RequirePermission(PERMISSION_KEYS.LAB_MARK_MULTISTEP)
  @Audit({
    module: AuditModule.MULTI_STEP_PROCESS,
    action: AuditAction.UPDATE,
    description: 'Advanced a multi-step test process stage',
  })
  advanceMultiStepProcess(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: AdvanceMultiStepStageDto,
  ) {
    return this.multiStepProcessService.advance(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }
}
