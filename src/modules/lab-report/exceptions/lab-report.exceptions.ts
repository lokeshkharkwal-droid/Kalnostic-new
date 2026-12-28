import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — lab report not found within the tenant/branch. */
export class LabReportNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_NOT_FOUND',
      'Lab report not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 403 — the requested branch is not one the caller may reach through the
 * Technician module (no branch access, or no Technician-module access there).
 */
export class BranchNotAccessibleException extends KaltrosException {
  constructor(branchId: string) {
    super(
      'BRANCH_NOT_ACCESSIBLE',
      'You do not have Technician access to that branch',
      { branchId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/** 422 — the caller has no active branch context (required for all routes). */
export class ActiveBranchRequiredException extends KaltrosException {
  constructor() {
    super(
      'ACTIVE_BRANCH_REQUIRED',
      'An active branch is required to perform this action',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 400 — the Order Status filter covers more orders than one query can handle (both the orders with that status
 * and the ones without exceed the database's 32,767-value list limit). The person narrows the date range.
 */
export class WorklistOrderStatusRangeTooWideException extends KaltrosException {
  constructor(orderCount: number) {
    super(
      'WORKLIST_ORDER_STATUS_RANGE_TOO_WIDE',
      'Too many orders match this date range to filter by Order Status. Please choose a shorter date range.',
      { orderCount },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** What each action is called in the message a person reads ("... so it cannot be <participle>"). */
const TRANSITION_VERBS: Record<string, string> = {
  save: 'saved',
  submit: 'submitted',
  validate: 'validated',
  editReport: 'edited',
  reject: 'rejected',
  resubmit: 'resubmitted',
  approve: 'approved',
  provisional: 'released as provisional',
  publish: 'published',
  errorReported: 'marked as an error',
  reRun: 're-run',
};

/**
 * The plain sentence for a refused action. The usual cause is two people working on the same report, so
 * it names the status the report is in now and tells the person to refresh.
 */
function transitionMessage(action: string, currentStatus: string): string {
  const verb = TRANSITION_VERBS[action] ?? action;
  // The screen says "Provisionally Approved" for the PROVISIONAL status (CR-04 v4.0).
  const status =
    currentStatus === 'PROVISIONAL'
      ? 'Provisionally Approved'
      : currentStatus
          .toLowerCase()
          .split('_')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
  return `This report is now ${status}, so it cannot be ${verb}. Someone else may have just changed it, please refresh the list.`;
}

/**
 * 409 — the requested action's `from` status doesn't match the report's actual
 * current status (LABORATORY.docx §2.2 transition matrix). Mirrors the old
 * backend's `ALLOWED_FROM_STEPS` guard pattern, adapted to this schema's
 * `LabReportStatus` enum.
 */
export class InvalidLabReportTransitionException extends KaltrosException {
  constructor(
    action: string,
    currentStatus: string,
    allowedFrom: readonly string[],
  ) {
    super(
      'INVALID_LAB_REPORT_TRANSITION',
      transitionMessage(action, currentStatus),
      { action, currentStatus, allowedFrom },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the report's result values can only be changed while it is Pending, Partial Pending or Saved. A report that was
 * submitted (Validation Pending) or has moved further is refused, and nothing is written.
 */
export class LabReportResultsNotEditableException extends KaltrosException {
  constructor(id: string, currentStatus: string) {
    const label = currentStatus
      .toLowerCase()
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    super(
      'LAB_REPORT_RESULTS_NOT_EDITABLE',
      `Results can no longer be changed: this report is ${label}. Results can only be changed while the report is Pending, Partial Pending or Saved.`,
      { id, currentStatus },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a parameter's Note can only be changed while the report is Pending, Partial Pending or Saved (the same rule as
 * its result values). Once the report is submitted or has moved further, nothing is written; Edit Report sends it back
 * to Saved when a change is really needed.
 */
export class LabReportParameterNoteNotEditableException extends KaltrosException {
  constructor(id: string, currentStatus: string) {
    const label = currentStatus
      .toLowerCase()
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    super(
      'LAB_REPORT_PARAMETER_NOTE_NOT_EDITABLE',
      `The note can no longer be changed: this report is ${label}. A note can only be changed while the report is Pending, Partial Pending or Saved.`,
      { id, currentStatus },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the Overall Result of a report can only be written while the report is Pending, Partial Pending or Saved,
 * like its values and Notes. Once the result is validated the print is frozen, and the Overall Result is part of
 * what prints; Edit Report sends the report back to Saved when a change is really needed.
 */
export class LabReportOverallResultNotEditableException extends KaltrosException {
  constructor(id: string, currentStatus: string) {
    const label = currentStatus
      .toLowerCase()
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    super(
      'LAB_REPORT_OVERALL_RESULT_NOT_EDITABLE',
      `The Overall Result can no longer be changed: this report is ${label}. It can only be changed while the report is Pending, Partial Pending or Saved; use Edit Report to reopen it.`,
      { id, currentStatus },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a new sample was assigned to this test after its result was entered (the test's Sample Name had changed), so the values
 * belong to the old tube. Only a Re-run is possible until then.
 */
export class LabReportRerunRequiredException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_RERUN_REQUIRED',
      'A new sample was assigned to this test, so this result belongs to the old sample. Re-run the test first.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a Re-run is only possible from Result Done, Result Rejected or Error Reported. The message says what to do
 * first for the statuses a technician is most likely to be on (Validation Pending, Approved, Published).
 */
export class LabReportRerunNotAllowedException extends KaltrosException {
  constructor(
    id: string,
    currentStatus: string,
    allowedFrom: readonly string[],
  ) {
    const hint =
      currentStatus === 'VALIDATION_PENDING'
        ? 'Reject the result first, then re-run it.'
        : currentStatus === 'APPROVED' || currentStatus === 'PUBLISHED'
          ? 'Report an error on it first (Error Reported), then re-run it.'
          : 'A re-run is possible once the result is Result Done, Provisional, Result Rejected or Error Reported.';
    super(
      'LAB_REPORT_RERUN_NOT_ALLOWED',
      `This report cannot be re-run in its current status. ${hint}`,
      { id, currentStatus, allowedFrom },
      HttpStatus.CONFLICT,
    );
  }
}

/** 409 — a locked report cannot be edited (results, save, submit, etc.). */
export class LabReportLockedException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_LOCKED',
      'This report is locked and cannot be edited. Ask a supervisor to unlock it.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the report's sample has been sent to another branch and has not been
 * received or returned yet, so the report is view-only until then. Every
 * write (results, status changes, notes, attachments, ...) is refused; reads
 * and prints are unaffected.
 */
export class LabReportSentOutException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_SENT_OUT',
      'This sample has been sent to another branch, so its report is view-only until the transfer is received or returned.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the report's sample is on Repeat, or has been re-collected but not
 * accepted again, so there is no accepted tube to enter results for yet. Every
 * write is refused (reads and prints are unaffected) until the Accession user
 * accepts the sample again.
 */
export class LabReportSampleAwaitingException extends KaltrosException {
  /**
   * @param id the report
   * @param outsourcedSentBack the sample is at an outside lab that sent it back ("Outsourced – Repeated"): the sample is
   *   neither on Repeat nor cancelled, so the message says what really happened and what has to be done
   */
  constructor(id: string, outsourcedSentBack = false) {
    super(
      'LAB_REPORT_SAMPLE_AWAITING',
      outsourcedSentBack
        ? 'The outside lab sent this sample back (Outsourced – Repeated), so the report is view-only. Accession has to repeat the sample (and accept the new one) or retrieve it first.'
        : 'This test’s sample is on Repeat, cancelled or waiting to be accepted again, so the report is view-only until the sample is accepted.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the report's order was cancelled, so the report can no longer be worked
 * on: every write path refuses (reads and prints are unaffected). Raised by
 * `assertReportWritable`, together with the sent-out lock.
 */
export class LabReportOrderCancelledException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_ORDER_CANCELLED',
      'This order has been cancelled, so its report can no longer be worked on.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the order was cancelled, so its reports cannot be printed (single or
 * whole-order). Printing is read-only, but a cancelled order has no report to
 * hand to a patient, so every print route refuses.
 */
export class LabReportPrintOrderCancelledException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_PRINT_ORDER_CANCELLED',
      'This order has been cancelled, so its reports cannot be printed.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the test behind this report was removed from its order, so the report is
 * kept (visible, tagged "Test removed from order") but frozen: every write path
 * refuses (reads are unaffected). Raised by `assertReportWritable`.
 */
export class LabReportItemRemovedException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_ITEM_REMOVED',
      'This test was removed from the order, so no further work is allowed on it.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the test behind this report was removed from its order, so the report
 * cannot be printed. Whole-order prints silently leave such a report out instead.
 */
export class LabReportPrintItemRemovedException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_PRINT_ITEM_REMOVED',
      'This test was removed from the order, so its report cannot be printed.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — an analyzer-filled value changed after the technician's screen loaded it (the analyzer
 * re-sent a result). Saving that screen would silently replace the newer result, so nothing is
 * written; the screen reloads and the technician reviews the new value.
 */
export class LabReportValueChangedException extends KaltrosException {
  constructor(id: string, resultParamIds: string[]) {
    super(
      'LAB_REPORT_VALUE_CHANGED',
      'The analyzer sent a newer result while this screen was open. The report was not saved; it will reload so you can review the new value.',
      { id, resultParamIds },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the test's parameter definition changed after the technician's screen loaded it (a parameter was added, removed or
 * replaced, or a formula, decimal places, parameter code, parameter type or result type changed). Saving that screen would let
 * the server recalculate the typed numbers with the new definition and store something the technician never saw, so nothing is
 * written. The screen keeps what was typed, shows what changed, and the technician saves again after reviewing it.
 */
export class LabReportDefinitionChangedException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_DEFINITION_CHANGED',
      "This test's parameters or formulas were changed while this screen was open. The report was not saved. Review what changed, then save again.",
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — safety net, not reachable through the real app today. Every genuine
 * `LabReport` is only ever created by `OrderSampleService
 * .ensureLabReportsForAcceptedSample`, which runs after the sample it's for
 * has already been accepted — so a real report always has a linked
 * `OrderSampleTest` by construction. This guards the one case that
 * invariant doesn't cover on its own: a report created some other way (a
 * future bug, a data migration, direct DB access) with no sample behind it
 * at all — without this, nothing would stop such a report from being
 * silently pushed through the entire workflow to Published.
 */
export class LabReportSampleMissingException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_SAMPLE_MISSING',
      'This report has no linked sample and cannot be processed.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — thrown from both `save()` and `submit()` (see
 * `requireAtLeastOneResultValue`'s own doc comment). `upsertResultValues`
 * (`PATCH .../:id/results`) allows every field to be blank (e.g. a row can
 * exist with only `resultParamId` set, right after Sync resolves a
 * reference range but before a value is typed), so neither transition was
 * otherwise stopped from reaching an empty grid.
 */
export class LabReportResultsRequiredException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_RESULTS_REQUIRED',
      'Enter at least one result value before saving or submitting.',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a save or an Update Results carried nothing to change (no value row, no group tick, no note or Overall Result).
 * A screen sends only what it changed, so this means the request was empty.
 */
export class LabReportNothingToChangeException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_NOTHING_TO_CHANGE',
      'There is nothing to save: no value, group tick or note was changed.',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the report has values, but only in groups that are unticked (left off the printed report), so it would print an empty
 * paper (CR-04 v4.0 group tick box). Raised by Save, Submit and Update Results.
 */
export class LabReportNoValueInPrintedGroupException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_NO_VALUE_IN_PRINTED_GROUP',
      'Every result with a value is in a group that is unticked, so the report would print empty. Tick a group that has a value, or enter a value in one.',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** `"A", "B" and 2 more`: group names as a short list for a message (each name cut to 60 characters). */
function quotedGroupList(names: readonly string[]): string {
  const cut = (n: string) => (n.length > 60 ? `${n.slice(0, 57)}...` : n);
  const shown = names
    .slice(0, 3)
    .map((n) => `"${cut(n)}"`)
    .join(', ');
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/**
 * 409 — the report hides a group by a name that no group of its test has any more (the group was renamed or removed in Master
 * Data after it was unticked), so the group would print again. Raised by Submit, Validate and Update Results (CR-04 v4.0).
 */
export class LabReportStaleGroupSelectionException extends KaltrosException {
  constructor(id: string, groups: readonly string[]) {
    super(
      'LAB_REPORT_STALE_GROUP_SELECTION',
      `The print choice for ${quotedGroupList(groups)} no longer matches any group of this test (the group may have been renamed or removed in Master Data). Stop hiding ${groups.length === 1 ? 'it' : 'them'}, tick or untick the right group, and save again.`,
      { id, groups: [...groups] },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a save (or Clear Results) would change the results of a group whose Check box is off. An unchecked group is locked: its
 * values are kept and are not printed, and they cannot be changed until the group is checked again (change of 2026-12-21).
 */
export class LabReportGroupNotCheckedException extends KaltrosException {
  constructor(id: string, groups: readonly string[]) {
    super(
      'LAB_REPORT_GROUP_NOT_CHECKED',
      `The results of ${quotedGroupList(groups)} cannot be changed because ${groups.length === 1 ? 'the group is' : 'the groups are'} not checked. Check ${groups.length === 1 ? 'it' : 'them'} first, then save again.`,
      { id, groups: [...groups] },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — Update Results on a parameter whose group was renamed in Master Data after the report was released: the corrected reading
 * would print under the new name next to its unchanged neighbours under the old one (CR-04 v4.0).
 */
export class LabReportGroupRenamedException extends KaltrosException {
  constructor(
    id: string,
    renames: ReadonlyArray<{ from: string; to: string }>,
  ) {
    const pairs = [
      ...new Set(
        renames.map(
          (r) => `"${r.from || '(no group)'}" to "${r.to || '(no group)'}"`,
        ),
      ),
    ]
      .slice(0, 3)
      .join(', ');
    super(
      'LAB_REPORT_GROUP_RENAMED_SINCE_RELEASE',
      `A group of this test was renamed in Master Data after the report was released (${pairs}), so a correction would print under two group names. Use Edit Report and release a new version instead.`,
      { id, renames: renames.map((r) => ({ from: r.from, to: r.to })) },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — Clear Results named a group that the report's test does not have (CR-04 v4.0). */
export class LabReportGroupNotFoundException extends KaltrosException {
  constructor(id: string, groupName: string) {
    super(
      'LAB_REPORT_GROUP_NOT_FOUND',
      'This test has no result group with that name.',
      { id, groupName },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 409 — the report is already locked; a second lock would overwrite who/why. */
export class LabReportAlreadyLockedException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_ALREADY_LOCKED',
      'This report is already locked. Unlock it first if you need to lock it again.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/** 409 — only a locked report can be unlocked. */
export class LabReportNotLockedException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_NOT_LOCKED',
      'This report is not locked.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — a report already has the maximum number of Test Entry "File +"
 * attachments (LABORATORY.docx §4.4 File bucket). Keeps a single report's
 * embedded PDFs/images bounded.
 */
export class TooManyTestFileAttachmentsException extends KaltrosException {
  constructor(labReportId: string, max: number) {
    super(
      'TOO_MANY_TEST_FILE_ATTACHMENTS',
      `A report can have at most ${max} File attachments`,
      { labReportId, max },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — adding this "File +" upload would push the report's File attachments
 * over the total-size limit.
 */
export class TestFileAttachmentsTooLargeException extends KaltrosException {
  constructor(labReportId: string, maxBytes: number) {
    super(
      'TEST_FILE_ATTACHMENTS_TOO_LARGE',
      `A report's File attachments cannot exceed ${Math.round(
        maxBytes / (1024 * 1024),
      )} MB in total`,
      { labReportId, maxBytes },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — the report has not been assigned to a multi-step process. */
export class MultiStepProcessNotFoundException extends KaltrosException {
  constructor(labReportId: string) {
    super(
      'MULTI_STEP_PROCESS_NOT_FOUND',
      'This report has not been assigned to a multi-step process',
      { labReportId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — a multi-step process's stage can only advance forward one step at a
 * time (LABORATORY.docx §5.7's own sequence — grossing → sectioning →
 * staining → reporting is a physical lab workflow, not an arbitrary label). */
export class InvalidMultiStepTransitionException extends KaltrosException {
  constructor(
    currentStage: string,
    requestedStage: string,
    expectedNextStage: string,
  ) {
    super(
      'INVALID_MULTI_STEP_TRANSITION',
      `Cannot move from ${currentStage} to ${requestedStage} — the next stage must be ${expectedNextStage}`,
      { currentStage, requestedStage, expectedNextStage },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — reject/error-reported/re-run require notes per LABORATORY.docx §5/§6. */
export class LabReportNotesRequiredException extends KaltrosException {
  constructor(action: string) {
    super(
      'LAB_REPORT_NOTES_REQUIRED',
      `Notes are required to ${action}`,
      { action },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — the order item has no lab report yet (sample not accepted, or already exists check). */
export class OrderItemLabReportNotFoundException extends KaltrosException {
  constructor(orderItemId: string) {
    super(
      'ORDER_ITEM_LAB_REPORT_NOT_FOUND',
      'This order item has no report yet',
      { orderItemId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 404 — no result parameter catalogue exists to resolve a reference range against. */
export class LabTestCatalogueMissingException extends KaltrosException {
  constructor(labReportId: string) {
    super(
      'LAB_TEST_CATALOGUE_MISSING',
      'This report has no linked lab test catalogue entry to resolve reference ranges against',
      { labReportId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 422 — `PATCH .../:id/results` was sent a `resultParamId` that isn't one of
 * this report's own result parameters (per `getResultParams`). Without this
 * check the upsert would silently create a `LabReportResultValue` row for a
 * parameter belonging to a different lab test entirely.
 */
export class InvalidResultParamException extends KaltrosException {
  constructor(labReportId: string, resultParamId: string) {
    super(
      'INVALID_RESULT_PARAM',
      'One of the submitted results does not belong to this report’s test',
      { labReportId, resultParamId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — `PATCH .../:id/results` was sent a `referenceRangeId` that belongs to a DIFFERENT result
 * parameter than the value it is saved with. Reports (Trend Report, printout) flag a result
 * against the range saved with it, so another parameter's range would give a wrong Low/High.
 */
export class InvalidReferenceRangeException extends KaltrosException {
  constructor(
    labReportId: string,
    resultParamId: string,
    referenceRangeId: string,
  ) {
    super(
      'INVALID_REFERENCE_RANGE',
      'One of the submitted reference ranges does not belong to its parameter',
      { labReportId, resultParamId, referenceRangeId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — a worklist entry (Re-Run/Critical Alert/Out of Range/Delta Check/Scheduled Test) was not found. */
export class WorklistEntryNotFoundException extends KaltrosException {
  constructor(worklist: string, id: string) {
    super(
      `${worklist.toUpperCase()}_NOT_FOUND`,
      `${worklist.replace(/_/g, ' ')} entry not found`,
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 404 — the referenced person is not an active technician (lab_technician /
 * junior_lab_technician / senior_lab_technician) at the caller's branch.
 * Used validating `ScheduledTest.assignedToId` (LABORATORY.docx §5.6 "Assign
 * To" field), mirroring PhlebotomistNotFoundException's role-check pattern.
 */
export class TechnicianNotFoundException extends KaltrosException {
  constructor(personId: string) {
    super(
      'TECHNICIAN_NOT_FOUND',
      'No active technician found for this branch',
      { personId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 404 — Print/Download (LABORATORY.docx §5, §6) has no active `lab_report`
 * PDF template to render with. The tenant must create one via
 * `PdfReportTemplateModule` (or the caller must pass an explicit
 * `templateId`) before a report can be printed. */
export class NoActivePrintTemplateException extends KaltrosException {
  constructor(tenantId: string) {
    super(
      'NO_ACTIVE_PRINT_TEMPLATE',
      'No active lab report PDF template is configured for this tenant',
      { tenantId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — more than one active `lab_report` template exists and the caller
 * did not specify which one to use. */
export class AmbiguousPrintTemplateException extends KaltrosException {
  constructor(tenantId: string, templateIds: string[]) {
    super(
      'AMBIGUOUS_PRINT_TEMPLATE',
      'Multiple active lab report PDF templates exist — specify templateId',
      { tenantId, templateIds },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a B2B Referral Panel user asked to print a report that is not Approved or
 * Published yet. A panel only receives finished reports; staff of the lab are not
 * affected (they may print unfinished reports as "Result pending").
 */
export class LabReportPrintNotApprovedForPanelException extends KaltrosException {
  constructor(id: string) {
    super(
      'LAB_REPORT_PRINT_NOT_APPROVED_FOR_PANEL',
      'Only approved or published reports can be printed.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — Print All (order-console's "Lab All Report" action) found no lab
 * reports for this order within the tenant/branch — either the order id is
 * wrong, or none of its items have reached ACCEPTED yet (LabReport rows are
 * only created at that point — see `LabReport`'s own doc comment). */
export class OrderReportsNotFoundException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'ORDER_REPORTS_NOT_FOUND',
      'No lab reports found for this order',
      { orderId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * The "Share and Inform" exceptions now live in the communication module (they are
 * reused by every share flow via `ShareService`); re-exported here so existing
 * `lab-report/exceptions` imports keep resolving.
 */
export {
  ShareTemplateNotActivatedException,
  ShareTemplateNotConfiguredException,
  ShareRecipientMissingException,
} from '../../communication/exceptions/communication.exceptions';

/** 422 — Approve was called with a `signatoryAuthority*Id` that does not match
 * any currently-valid signatory candidate for this report's department/branch
 * (see `LabReportService.getSignatoryCandidates`). Re-validated server-side at
 * approve time rather than trusting whatever the client fetched when the
 * modal opened, since the department's Person Mapping config could have
 * changed in between. */
export class InvalidSignatoryAuthorityException extends KaltrosException {
  constructor(personId: string) {
    super(
      'INVALID_SIGNATORY_AUTHORITY',
      'The selected signatory authority is not valid for this report',
      { personId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — Approve was called while the report is deferred to its next Reporting
 * session (SRS §5.4/§5.5): its result was validated after today's cutoff
 * (`reportingTimeTo - approvalDurationMax`), so there wasn't enough approval
 * time left before the signatory window closed. Blocks until
 * `LabReport.reportingDeferredUntil` (the next session's start) has passed. */
export class ReportingWindowClosedException extends KaltrosException {
  constructor(deferredUntil: Date) {
    super(
      'REPORTING_WINDOW_CLOSED',
      `This report's result came in after today's reporting cutoff. Approval opens again at ${deferredUntil.toISOString()}.`,
      { deferredUntil: deferredUntil.toISOString() },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 403 — a Technician without the "Change abnormal style" permission tried to save a
 * Highlight style other than the one derived from the parameter's own style (the screen
 * locks the dropdown for them; this is the server-side enforcement).
 */
export class AbnormalStyleChangeNotAllowedException extends KaltrosException {
  constructor(resultParamIds: string[]) {
    super(
      'ABNORMAL_STYLE_CHANGE_NOT_ALLOWED',
      "You don't have permission to change the Abnormal Style. The style from the parameter's setup is used.",
      { resultParamIds },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 422 — a Provisional Report was requested for a report whose test does not allow it. The
 * "Allow Provisional Report" switch on the Lab Test is off, or the report has no single
 * performing test to read it from (a panel report that is not split per member test).
 */
export class ProvisionalReportNotAllowedException extends KaltrosException {
  constructor(id: string) {
    super(
      'PROVISIONAL_REPORT_NOT_ALLOWED',
      'A provisional report cannot be released for this test. Turn on "Allow Provisional Report" on the Lab Test first.',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 409 — the report was changed by someone else (a re-submit, an edit) while the provisional
 * release was being prepared. Nothing was released; the user reviews the report and tries again.
 */
export class ProvisionalReleaseConflictException extends KaltrosException {
  constructor(id: string) {
    super(
      'PROVISIONAL_RELEASE_CONFLICT',
      'The report changed while it was being released. Please check the report and release it again.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — "Update Results" corrects a Provisionally Approved report in place, so it only works while the report is
 * Provisionally Approved. In any other status nothing is written.
 */
export class LabReportUpdateResultsNotAllowedException extends KaltrosException {
  constructor(id: string, currentStatus: string) {
    super(
      'LAB_REPORT_UPDATE_RESULTS_NOT_ALLOWED',
      'Update Results is only available for a Provisionally Approved report.',
      { id, currentStatus },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the report changed (it was edited, approved or corrected by someone else) while an Update Results was being
 * applied. The values may already be saved, but the released copy was not replaced; reload the report and press
 * Update again.
 */
export class ProvisionalUpdateConflictException extends KaltrosException {
  constructor(id: string) {
    super(
      'PROVISIONAL_UPDATE_CONFLICT',
      'The report changed while it was being updated. Please reload the report and update it again.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — the provisional version number does not exist on this report. */
export class LabReportVersionNotFoundException extends KaltrosException {
  constructor(reportId: string, versionNo: number) {
    super(
      'LAB_REPORT_VERSION_NOT_FOUND',
      'That provisional report version was not found',
      { reportId, versionNo },
      HttpStatus.NOT_FOUND,
    );
  }
}
