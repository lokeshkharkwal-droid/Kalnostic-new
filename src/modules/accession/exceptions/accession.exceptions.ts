import { HttpStatus } from '@nestjs/common';
import { SampleStatus, TransferStatus } from '@prisma/client';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';
import { SampleAction } from '../constants/sample-transitions.constant';
import { TransferAction } from '../constants/transfer-transitions.constant';

/** 404 — accession sample not found within the caller's tenant/branch. */
export class OrderSampleNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'ACCESSION_SAMPLE_NOT_FOUND',
      'Accession sample not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 409 — a per-tenant accession number / barcode collision among active rows. Both
 * are system-generated (`ACC-00001…` / `BAR-…`); a collision indicates a
 * concurrent-counter race and is safe to retry.
 */
export class AccessionNumberConflictException extends KaltrosException {
  constructor(value: string) {
    super(
      'ACCESSION_NUMBER_CONFLICT',
      'Accession number/barcode already exists; please retry',
      { value },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 403 — the caller tried to collect a sample whose department is outside their
 * department scope. The same department-visibility rule that hides a sample from
 * the Accession In-House / Technician Reporting listings (see
 * `departmentScopeForSamples` / `UserDepartmentScopeService`) also forbids
 * collecting it: a user mapped to one or more departments may act only on samples
 * in those departments or with no department; a user mapped to no department may
 * act only on no-department samples. A test a caller may not see in those lists
 * must not be collectable by sample id either (defence in depth behind the FE's
 * disabled Collect buttons).
 */
export class SampleDepartmentForbiddenException extends KaltrosException {
  constructor(ids: string[]) {
    super(
      'SAMPLE_DEPARTMENT_FORBIDDEN',
      'You cannot collect samples from a department outside your access',
      { ids },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 422 — the requested action is not a legal transition from the sample's current
 * status (per the PDF §A.9 state machine).
 */
export class InvalidSampleTransitionException extends KaltrosException {
  /**
   * @param message optional user-facing override (subclasses give a specific
   *   reason); defaults to the generic "not allowed from status" text
   * @param code optional error-code override for the same purpose
   */
  constructor(
    action: SampleAction,
    from: SampleStatus,
    message?: string,
    code = 'INVALID_SAMPLE_TRANSITION',
  ) {
    super(
      code,
      message ?? `Action "${action}" is not allowed from status ${from}`,
      { action, from },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a sample already sent to another branch (`SENT_INTERNAL`) can only be
 * Retrieved (and only before the receiving branch has received it) or, once the
 * receiving branch sent it back, repeated / flagged as an error. Extends
 * {@link InvalidSampleTransitionException} so group actions that "skip invalid"
 * samples still skip it instead of failing the whole batch.
 */
export class SampleSentToBranchException extends InvalidSampleTransitionException {
  /** `action` is the button the user pressed; `'reject'` is a transfer action, not a sample one. */
  constructor(action: SampleAction | 'reject', from: SampleStatus) {
    super(
      action as SampleAction,
      from,
      `This sample has been sent to another branch, so "${action}" is not allowed. It can only be retrieved before the receiving branch receives it. Once the receiving branch has sent it back, it can also be repeated (if the receiving branch asked for a repeat) or flagged as an error (if it rejected it).`,
      'SAMPLE_SENT_TO_BRANCH',
    );
  }
}

/**
 * 422 — the sample's order was cancelled, so no accession action is allowed on
 * it. Extends {@link InvalidSampleTransitionException} so group actions that
 * "skip invalid" samples skip it instead of failing the whole batch.
 */
export class SampleOrderCancelledException extends InvalidSampleTransitionException {
  constructor(
    action: SampleAction | 'assign-barcode' | 'update',
    from: SampleStatus,
  ) {
    super(
      action as SampleAction,
      from,
      action === 'retrieve'
        ? 'This order has been cancelled, so Retrieve is not allowed on this sample. Only a sample that is out at another branch can still be retrieved.'
        : action === 'update'
          ? 'This order has been cancelled, so notes can no longer be added to its samples.'
          : `This order has been cancelled, so "${action}" is not allowed on its samples.`,
      'SAMPLE_ORDER_CANCELLED',
    );
  }
}

/**
 * 422 — the order was cancelled and the receiving branch has already ACCEPTED its
 * copy, so the copy cannot be sent back to the sender (Repeat / Reject / Return):
 * that would wipe the results typed on it. Only Store then Discard stay open. Extends
 * {@link InvalidSampleTransitionException} so a group "skip invalid" call skips it
 * with this sentence; it carries the same code as the other cancelled-order refusals.
 */
export class SampleReturnOrderCancelledException extends InvalidSampleTransitionException {
  constructor(action: SampleAction | 'reject', from: SampleStatus) {
    super(
      action as SampleAction,
      from,
      'This order has been cancelled, so this accepted sample cannot be sent back to the sending branch (its results are kept). Store and discard it instead.',
      'SAMPLE_ORDER_CANCELLED',
    );
  }
}

/**
 * 409 — the order behind this transfer was cancelled, so the transfer can no
 * longer be picked up, received, accepted, rejected or repeated.
 */
export class TransferOrderCancelledException extends KaltrosException {
  constructor(transferId: string, action: TransferAction | 'assign-center') {
    super(
      'TRANSFER_ORDER_CANCELLED',
      `This order has been cancelled, so "${action}" is not allowed on its transfer.`,
      { id: transferId, action },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — the test this sample carries was removed from its order, so only the
 * physical-tube wind-down (`store` / `discard`) is still allowed. Extends
 * {@link InvalidSampleTransitionException} so group actions that "skip invalid"
 * samples skip it with this sentence instead of failing the whole batch.
 */
export class SampleItemRemovedException extends InvalidSampleTransitionException {
  constructor(action: SampleAction | 'reject', from: SampleStatus) {
    super(
      action as SampleAction,
      from,
      'This test was removed from the order, so no further work is allowed on it.',
      'SAMPLE_ITEM_REMOVED',
    );
  }
}

/**
 * 409 — the test behind this transfer's sample was removed from its order, so the
 * transfer can no longer be picked up, received, accepted, rejected or repeated
 * (nor have its center assigned).
 */
export class TransferItemRemovedException extends KaltrosException {
  constructor(
    transferId: string,
    action: TransferAction | 'retrieve' | 'assign-center',
  ) {
    super(
      'TRANSFER_ITEM_REMOVED',
      'This test was removed from the order, so no further work is allowed on it.',
      { id: transferId, action },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — the all-or-nothing "apply center changes" was refused because ONE tube could
 * not be done (already received, sent back, no permission, ...). Nothing was changed;
 * the message names the tube and says why, and `reasonCode` is the underlying error.
 */
export class CenterChangesRefusedException extends KaltrosException {
  constructor(accessionNo: string, reason: string, reasonCode: string) {
    super(
      'CENTER_CHANGES_REFUSED',
      `Nothing was changed. Tube ${accessionNo}: ${reason}`,
      { accessionNo, reasonCode },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — an INTERNAL transfer that is still In-Transit cannot be picked up yet: the
 * sending branch has not chosen a logistics type, so how it travels is undecided and
 * the receiving branch does not see it. It becomes available once a logistics type
 * is set (at Send, or through Assign / Edit Center). Skippable by group "skip
 * invalid" actions.
 */
export class TransferLogisticsMissingException extends KaltrosException {
  constructor(transferId: string, action: TransferAction) {
    super(
      'TRANSFER_LOGISTICS_MISSING',
      'Logistics type not set by the sending branch yet.',
      { id: transferId, action },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — an OUTSOURCE transfer that has no center and / or no logistics type yet cannot be
 * Picked Up / Received / Accepted (the way an INTERNAL transfer needs a destination and a
 * logistics type). Both are optional when the sample is outsourced and are set later through
 * Assign Center. Skippable by group "skip invalid" actions.
 */
export class TransferOutsourceNotAssignedException extends KaltrosException {
  constructor(transferId: string, action: TransferAction, missing: string[]) {
    super(
      'TRANSFER_OUTSOURCE_NOT_ASSIGNED',
      `This outsource transfer has no ${missing.join(' and no ')} yet. Use Assign Center in In-House Orders to set it, then try again.`,
      { id: transferId, action, missing },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 403 — the caller is working as a branch that has no say in this internal
 * transfer. Pick up / receive / accept / reject / repeat belong to the receiving
 * (destination) branch; Retrieve and Assign Center belong to the sending branch.
 * The caller's ACTIVE branch (the profile they switched to) is what counts, so a
 * person assigned to both branches simply switches profile first.
 */
export class TransferWrongBranchException extends KaltrosException {
  constructor(
    id: string,
    action: TransferAction | 'retrieve' | 'repeat' | 'error' | 'assign-center',
    role: 'receiver' | 'sender',
  ) {
    super(
      'TRANSFER_WRONG_BRANCH',
      role === 'receiver'
        ? `This transfer is addressed to another branch, so "${action}" is not allowed from your current branch. Switch to the receiving branch to act on it.`
        : `Only the sending branch can "${action}" this sample. Switch to the sending branch to do it.`,
      { id, action, role },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 422 — Retrieve refused: the receiving branch has already received (or
 * accepted) the sample, or it has already come back from the receiving branch,
 * so there is nothing for the sender to pull back. Skippable by group "skip invalid" actions.
 */
export class RetrieveBlockedException extends InvalidSampleTransitionException {
  constructor(
    from: SampleStatus,
    reason: 'RECEIVED' | 'RETURNED' | 'SENT_BACK' | 'NEW_SAMPLE',
  ) {
    super(
      'retrieve',
      from,
      reason === 'RECEIVED'
        ? 'The receiving branch has already received this sample, so it can no longer be retrieved.'
        : reason === 'NEW_SAMPLE'
          ? 'This is a new sample, taken because the Sample Name of the test changed. The old tube cannot be brought back, so this step cannot be undone.'
          : reason === 'SENT_BACK'
            ? 'The receiving branch has already sent this sample back, so there is nothing to retrieve. Repeat it (if the receiving branch asked for a repeat) or flag it as an error (if it rejected it).'
            : 'This sample is no longer at another branch, so there is nothing to retrieve. Collect it again if it needs repeating.',
      'SAMPLE_RETRIEVE_BLOCKED',
    );
  }
}

/**
 * 422 — a one-step Retrieve (undo) of an ACCEPTED transfer is refused: the
 * receiving branch has already started working the accepted copy (its status has
 * moved past ACCEPTED — collected, resulted, or passed on), so undoing the
 * acceptance would lose that work. The receiver should Reject/Repeat instead.
 * Skippable by group "skip invalid" actions.
 */
export class TransferRetrieveBlockedException extends KaltrosException {
  constructor(transferId: string, cloneStatus: SampleStatus) {
    super(
      'TRANSFER_RETRIEVE_BLOCKED',
      'This sample has already been worked on at the receiving branch, so its acceptance can no longer be undone. Reject or Repeat it instead.',
      { id: transferId, cloneStatus },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the receiving branch cannot Repeat/return a transferred test because its
 * result is already validated there (Result Done, Approved or Published). Work
 * still in progress does not block it: the report is reset on the way back.
 * Skippable by group "skip invalid" actions.
 */
export class SampleReturnBlockedException extends InvalidSampleTransitionException {
  constructor(from: SampleStatus) {
    super(
      'repeat',
      from,
      'The result of this test is already done at this branch (Result Done, Approved or Published), so it cannot be repeated or returned to the sending branch.',
      'SAMPLE_RETURN_BLOCKED',
    );
  }
}

/**
 * 422 — a sample cannot be Repeated because the report it serves already has a
 * validated result (Result Done, Approved or Published); repeating would wipe it.
 * A validated result is redone with Re-run instead. Skippable by group "skip
 * invalid" actions.
 */
export class SampleRepeatBlockedException extends InvalidSampleTransitionException {
  constructor(from: SampleStatus) {
    super(
      'repeat',
      from,
      'The result of this test is already done (Result Done, Approved or Published), so the sample cannot be repeated. Use Re-run to redo a validated result.',
      'SAMPLE_REPEAT_BLOCKED',
    );
  }
}

/** The error code of every "No Sample Assigned" refusal (accession Repeat, technician Re-run). */
export const NO_SAMPLE_ASSIGNED = 'NO_SAMPLE_ASSIGNED';

/** "No Sample Assigned" in words: which tube, what changed, and what to do. */
export function noSampleAssignedMessage(
  m: {
    testName: string | null;
    oldName: string;
    barcode: string | null;
    required: { sampleName: string | null };
  },
  /** False when the tube is at another branch / centre: its barcode is locked, a new one can only be drawn by a fresh sample. */
  canAssign = true,
): string {
  const tube = `${m.oldName}${m.barcode ? `, barcode ${m.barcode}` : ''}`;
  return (
    `No Sample Assigned${m.testName ? ` for ${m.testName}` : ''}. The Sample Name of this test is now "${m.required.sampleName ?? ''}", ` +
    `but the collected sample is ${tube}. ` +
    (canAssign
      ? 'Assign a new sample and print its barcode first, then repeat.'
      : 'This sample came from, or is at, another branch or lab, so re-run the test with a fresh sample.')
  );
}

/**
 * 422 — Repeat refused: the test's Sample Name was changed after this tube was collected, so the tube and its barcode belong to
 * the old Sample Name. A new sample must be assigned first (`assignNewSample`). Skippable by group "skip invalid" actions, so
 * the rest of a group is still repeated and this tube is named with the reason.
 */
export class NoSampleAssignedForRepeatException extends InvalidSampleTransitionException {
  constructor(from: SampleStatus, message: string) {
    super('repeat', from, message, NO_SAMPLE_ASSIGNED);
  }
}

/** 409 — the same refusal for a technician's Re-run. */
export class NoSampleAssignedException extends KaltrosException {
  constructor(sampleId: string, message: string) {
    super(NO_SAMPLE_ASSIGNED, message, { sampleId }, HttpStatus.CONFLICT);
  }
}

/** 409 — "Assign New Sample" on a sample that needs none, or cannot take one now. The message says why. */
export class AssignNewSampleRefusedException extends KaltrosException {
  constructor(sampleId: string, message: string) {
    super(
      'ASSIGN_NEW_SAMPLE_REFUSED',
      message,
      { sampleId },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — a typed barcode belongs to a tube that was replaced by a new sample; it must not come back on this one. */
export class BarcodeOfReplacedSampleException extends KaltrosException {
  constructor(barcode: string) {
    super(
      'BARCODE_OF_REPLACED_SAMPLE',
      `Barcode "${barcode}" was on the old tube, before a new sample was assigned to this test. It cannot be used again: use another barcode, or leave it empty for a new number.`,
      { barcode },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a sample waiting to be collected again (status Repeat) can only be collected (or put on Hold, cancelled or retrieved): a
 * forced Accept / Store / Discard ... would skip the Collect that makes its new barcode and leave an Accepted tube with no barcode.
 * Skippable by group "skip invalid" actions.
 */
export class SampleRepeatMustBeCollectedException extends InvalidSampleTransitionException {
  constructor(action: SampleAction, from: SampleStatus) {
    super(
      action,
      from,
      'This sample is waiting to be collected again (Repeat). Collect it first: it cannot skip the Collect that makes its new barcode.',
      'SAMPLE_REPEAT_MUST_BE_COLLECTED',
    );
  }
}

/**
 * 422 — a sample whose test has a validated result (Result Done, Approved or Published) cannot be moved back to before its
 * acceptance, not even by a forced action: the report would be locked "waiting for its sample" under an approved result. Use
 * Re-run to redo a validated result. Skippable by group "skip invalid" actions.
 */
export class SampleMoveBlockedByResultException extends InvalidSampleTransitionException {
  constructor(action: SampleAction, from: SampleStatus) {
    super(
      action,
      from,
      'The result of this test is already done (Result Done, Approved or Published), so the sample cannot be moved back to before its acceptance. Use Re-run to redo a validated result.',
      'SAMPLE_MOVE_BLOCKED_RESULT_DONE',
    );
  }
}

/** 422 — nothing to print: none of the selected samples has a barcode yet (e.g. they were repeated and not collected again). */
export class NoBarcodeToPrintException extends KaltrosException {
  constructor(count: number) {
    super(
      'NO_BARCODE_TO_PRINT',
      count === 1
        ? 'This sample has no barcode yet, so there is no label to print. It gets its barcode when it is collected.'
        : 'None of the selected samples has a barcode yet, so there is nothing to print. They get their barcode when they are collected.',
      { count },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 503 — the barcode picture could not be made right now (the file storage is unreachable); the label is not printed blank. */
export class BarcodeImageUnavailableException extends KaltrosException {
  constructor() {
    super(
      'BARCODE_IMAGE_UNAVAILABLE',
      'The barcode image could not be made right now (the file storage is not reachable). Please try printing again in a moment.',
      {},
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

/**
 * 422 — a sample cannot be Retrieved (the universal undo) because a report on it is
 * already past Pending: a result was entered and saved, submitted, rejected,
 * validated (Result Done, Approved, Published) or reported as an error. The manager's
 * rule: Retrieve only while every report is still Pending. Otherwise the sample would
 * go back to an earlier tube / place while the report still carries the result of the
 * tube it was entered for. Applies to going back to before Accepted (and the sender's
 * recall of a Forwarded / Outsourced tube); Stored -> Accepted is not affected. The
 * way forward is Repeat (an unfinished report is wiped), Re-run, or reporting an error.
 * Skippable by group "skip invalid" actions.
 */
export class SampleRetrieveBlockedByReportException extends InvalidSampleTransitionException {
  constructor(from: SampleStatus) {
    super(
      'retrieve',
      from,
      'A test on this sample is already past Pending (a result was entered, saved, submitted or validated), so the sample cannot be retrieved. To redo an unfinished result use Repeat; to redo a finished one (Result Done, Approved or Published) use Re-run.',
      'SAMPLE_RETRIEVE_BLOCKED_REPORT_STARTED',
    );
  }
}

/**
 * 422 — an ACCEPTED sample cannot be Stored or Returned because not every test that shares its
 * barcode (same branch and order) has a PUBLISHED report. A test with no report at all counts as
 * not published, so the tube is refused rather than put away on a guess. Only Accepted samples are
 * gated; Acquired, Halt and Error samples are not, and neither are samples of a removed test or the
 * received copy of a cancelled order (they must stay possible to put away). Skippable by group
 * "skip invalid" actions, so the samples that qualify are still processed.
 */
export class SampleStoreReturnBlockedException extends InvalidSampleTransitionException {
  /**
   * @param action the refused action
   * @param from the sample's current status
   * @param unpublished how many tests of the barcode group are not published (or have no report)
   */
  constructor(
    action: 'store' | 'return',
    from: SampleStatus,
    unpublished: number,
  ) {
    super(
      action,
      from,
      `${unpublished} test${unpublished === 1 ? '' : 's'} on this barcode ${unpublished === 1 ? 'is' : 'are'} not published yet (this can include tests in a department you cannot see), so the sample cannot be ${action === 'store' ? 'stored' : 'returned'}. Store and Return need every test published.`,
      'SAMPLE_STORE_RETURN_BLOCKED_NOT_PUBLISHED',
    );
  }
}

/**
 * 422 — a Discarded sample cannot be Retrieved because it is not marked recoverable, or a Returned
 * sample because nobody has confirmed it is physically back and verified (Sample Search
 * requirements, 2026-11-06). The way forward is to set the flag (`recoverable` on a Discarded
 * sample, "returned and verified" on a Returned one) and then Retrieve. Skippable by group "skip
 * invalid" actions, so the samples that qualify are still processed.
 */
export class SampleRetrieveBlockedByFlagException extends InvalidSampleTransitionException {
  /** @param from the sample's current status (Discarded or Returned) */
  constructor(from: SampleStatus) {
    const discarded = from === SampleStatus.DISCARDED;
    super(
      'retrieve',
      from,
      discarded
        ? 'This discarded sample is not marked recoverable, so it cannot be retrieved. Mark it recoverable first if the physical sample can still be recovered.'
        : 'This returned sample has not been confirmed as physically back and verified, so it cannot be retrieved. Mark it as returned and verified first.',
      discarded
        ? 'SAMPLE_RETRIEVE_BLOCKED_NOT_RECOVERABLE'
        : 'SAMPLE_RETRIEVE_BLOCKED_NOT_VERIFIED',
    );
  }
}

/**
 * 422 — the "recoverable" flag can only be set on a Discarded sample, and the "returned and
 * verified" confirmation only on a Returned one (and only once).
 */
export class SampleFlagNotAllowedException extends InvalidSampleTransitionException {
  /**
   * @param action `discard` for the recoverable flag, `return` for the verification
   * @param from the sample's current status
   * @param message why it is refused
   */
  constructor(
    action: 'discard' | 'return',
    from: SampleStatus,
    message: string,
  ) {
    super(action, from, message, 'SAMPLE_FLAG_NOT_ALLOWED');
  }
}

/**
 * 422 — the sender cannot Send this sample right now (e.g. it already has an
 * open transfer, or its report at the sending branch has been worked on).
 * Skippable by group "skip invalid" actions.
 */
export class SendBlockedException extends InvalidSampleTransitionException {
  /** `action` names the dispatch that was refused (Send by default; Forward / Outsource too). */
  constructor(
    from: SampleStatus,
    reason: string,
    action: 'send' | 'forward' | 'outsource' = 'send',
  ) {
    super(action, from, reason, 'SAMPLE_SEND_BLOCKED');
  }
}

/**
 * 422 — the destination branch does not offer every test on the tube (it has no active
 * Lab Test List entry for it), so the tube cannot be sent / re-addressed there, and the
 * receiving branch cannot accept it. Skippable by group "skip invalid" actions.
 */
export class DestinationLacksTestException extends InvalidSampleTransitionException {
  constructor(from: SampleStatus, message: string) {
    super('send', from, message, 'DESTINATION_LACKS_TEST');
  }
}

/** 404 — sample transfer not found within the caller's tenant. */
export class SampleTransferNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'SAMPLE_TRANSFER_NOT_FOUND',
      'Sample transfer not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 422 — the requested transfer action is not a legal transition from the
 * transfer's current status (per the PDF §B.10 transfer state machine).
 */
export class InvalidTransferTransitionException extends KaltrosException {
  constructor(action: TransferAction | 'retrieve', from: TransferStatus) {
    super(
      'INVALID_TRANSFER_TRANSITION',
      `Transfer action "${action}" is not allowed from status ${from}`,
      { action, from },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the transfer's destination can no longer be changed: the receiving branch
 * has already received/accepted it or it was returned/rejected.
 */
export class TransferNotEditableException extends KaltrosException {
  constructor(id: string, status: TransferStatus, outsource = false) {
    super(
      'TRANSFER_NOT_EDITABLE',
      outsource
        ? 'The center of this outsource transfer can no longer be changed because the outside lab has already received it or it has been closed.'
        : 'The destination of this transfer can no longer be changed because the receiving branch has already received it or it has been closed.',
      { id, status },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the transfer's center is not the one the Edit Center dialog was showing: it was
 * changed by someone else (or in another tab) after the dialog opened. Refusing keeps a
 * stale screen from silently putting the tube back to the old branch.
 */
export class TransferCenterChangedException extends KaltrosException {
  constructor(
    id: string,
    expectedBranchId: string | null,
    currentBranchId: string | null,
  ) {
    super(
      'TRANSFER_CENTER_CHANGED',
      'The center of this tube was changed by someone else after this dialog was opened. Close the dialog and open it again to see the current center.',
      { id, expectedBranchId, currentBranchId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 409 — the database turned the Assign / Edit Center request away because another request
 * was changing the same rows at that moment (a deadlock or write conflict). The whole
 * request was rolled back, so nothing changed and the user can simply try again.
 */
export class CenterChangesBusyException extends KaltrosException {
  constructor() {
    super(
      'CENTER_CHANGES_BUSY',
      'Someone else is changing these tubes at this moment. Nothing was changed - please try again.',
      undefined,
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — the outsource center referenced by an outsource transfer was not found. */
export class OutsourceCenterNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'ACCESSION_OUTSOURCE_CENTER_NOT_FOUND',
      'Outsource center not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 422 — a transfer action requires a destination that has not been assigned yet
 * (e.g. accepting an internal transfer with no destination branch — "Assign
 * Center" first, PDF §A.7).
 */
export class TransferDestinationMissingException extends KaltrosException {
  constructor(id: string) {
    super(
      'TRANSFER_DESTINATION_MISSING',
      'This transfer has no destination assigned yet; assign a center first',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — Assign / Edit Barcode is refused for a sample that is out at another branch,
 * partner or centre (Sent / Forwarded / Outsourced), and for a copy received from
 * another branch: the barcode belongs to the physical tube that travels, and editing
 * one side would leave the tube with two numbers. It becomes editable again once the
 * sample is back in-house (Retrieve). Group "assign barcode" is all-or-nothing, so a
 * selection that includes such a sample is refused as a whole.
 */
export class SampleBarcodeLockedException extends InvalidSampleTransitionException {
  constructor(from: SampleStatus) {
    super(
      'assign-barcode' as SampleAction,
      from,
      "This sample is out at another branch or was received from another branch, so its barcode can't be changed: the barcode belongs to the tube that travelled.",
      'SAMPLE_BARCODE_LOCKED',
    );
  }
}

/**
 * 422 — a barcode typed by hand (Assign / Edit Barcode) is still held for a sample that is waiting for a new tube after a
 * Repeat took the barcode off. While it waits, Retrieve can still put that number back, so nobody may take it. Once the
 * sample is collected again (it then holds a new barcode) the old number is free.
 */
export class BarcodeReservedByRepeatException extends KaltrosException {
  constructor(barcode: string) {
    super(
      'BARCODE_RESERVED_BY_REPEAT',
      `Barcode "${barcode}" was taken off a sample by a Repeat and is kept for it until it is collected again. Use another barcode, or leave it empty for a new number.`,
      { barcode },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the receiving branch can no longer Retrieve a transfer it sent back (as a Repeat, or by rejecting it): the sending
 * branch has already acted on it (it confirmed the Repeat, or flagged the rejected sample as Error), so its sample left "Sent"
 * and stepping the transfer back to Received would leave the two branches disagreeing (the receiver could even Accept again and
 * take the report). Before the sender acts, Retrieve stays allowed. Skippable by group "skip invalid" actions.
 */
export class TransferRetrieveAfterSenderConfirmedException extends KaltrosException {
  /** @param kind what the receiving branch did: `repeat` (Repeat) or `reject` (Reject) */
  constructor(transferId: string, kind: 'repeat' | 'reject' = 'repeat') {
    super(
      'TRANSFER_RETRIEVE_AFTER_SENDER_CONFIRMED',
      kind === 'repeat'
        ? 'The sending branch has already confirmed the Repeat, so this transfer can no longer be retrieved.'
        : 'The sending branch has already flagged the rejected sample as Error, so this transfer can no longer be retrieved.',
      { id: transferId, action: 'retrieve', kind },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the manual "outsource status" is only kept for transfers to a third-party
 * lab (kind OUTSOURCE); an internal or external-partner transfer has no such status.
 */
export class TransferNotOutsourceException extends KaltrosException {
  constructor(id: string) {
    super(
      'TRANSFER_NOT_OUTSOURCE',
      'The outsource status can only be set on a transfer to a third-party lab',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — Print Label (in-house/referral/external-referral orders' "Label
 * Print" action) has no active PDF template of the requested `type`
 * (`order_label_print` or `multiple_order_label_print`) to render with. */
export class NoActiveLabelTemplateException extends KaltrosException {
  constructor(tenantId: string, type: string) {
    const label =
      type === 'multiple_order_label_print'
        ? 'Lab Order Multiple Labels'
        : 'Lab Order Label';
    super(
      'NO_ACTIVE_PRINT_TEMPLATE',
      `No active ${label} template is available to print. Add or activate a ${label} template under Old Templates → Print, or set one under Old Templates → Configuration.`,
      { tenantId, type },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * The sentence a user reads for a refusal. `HttpException.message` is only the
 * class name; the sentence is in the response body (`{ error: { code, message } }`).
 * A group action that SKIPS a sample uses it as the skipped reason, so the screen
 * shows why (e.g. "This order has been cancelled ...") instead of a generic
 * "not allowed from status X".
 */
export function refusalMessage(e: KaltrosException): string {
  const body = e.getResponse() as { error?: { message?: string } };
  return body.error?.message ?? e.message;
}

/**
 * 422 — a "Re-run with a fresh sample" cannot be done for one or more of the tests asked for (status not allowed, report
 * locked, sample not Accepted or Outsourced, order cancelled, test removed, ...). Nothing is changed: the request is
 * all-or-nothing. The message names the first reason; `context.reasons` lists every test and reason (server-side only).
 */
export class ReRunFreshNotAllowedException extends KaltrosException {
  constructor(reasons: { reportId: string; reason: string }[]) {
    const first = reasons[0]?.reason ?? 'The re-run cannot be done.';
    const more =
      reasons.length > 1 ? ` (and ${reasons.length - 1} more test(s))` : '';
    super(
      'RERUN_FRESH_NOT_ALLOWED',
      `${first}${more}`,
      { reasons },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
