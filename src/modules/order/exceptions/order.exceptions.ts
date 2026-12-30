import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — order not found within the tenant. */
export class OrderNotFoundException extends KaltrosException {
  constructor(id: string) {
    super('ORDER_NOT_FOUND', 'Order not found', { id }, HttpStatus.NOT_FOUND);
  }
}

/**
 * 409 — a lab test on the order consumes inventory (via a mapped proforma) but
 * the active branch is short of stock. Blocks order creation with a clear,
 * per-product message so the operator can top up stock first. The shortage detail
 * is part of the client message (`context` is never returned).
 */
export class OrderInventoryStockException extends KaltrosException {
  constructor(
    shortages: Array<{
      productName: string;
      requiredQty: number;
      availableQty: number;
    }>,
  ) {
    const summary = shortages
      .map(
        (s) =>
          `${s.productName} (need ${s.requiredQty}, have ${s.availableQty})`,
      )
      .join('; ');
    super(
      'ORDER_INVENTORY_STOCK_INSUFFICIENT',
      `Insufficient inventory stock for this order: ${summary}`,
      { shortages },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 502 — the inventory service failed while deducting stock for a confirmed order.
 * The just-created order is rolled back (cancelled) before this is raised, so the
 * operator can safely retry once inventory is reachable.
 */
export class OrderInventoryConsumeFailedException extends KaltrosException {
  constructor(message: string) {
    super(
      'ORDER_INVENTORY_CONSUME_FAILED',
      `The order was rolled back: inventory deduction failed (${message}).`,
      { message },
      HttpStatus.BAD_GATEWAY,
    );
  }
}

/** 409 — another active order in this tenant already uses this code. */
export class OrderCodeConflictException extends KaltrosException {
  constructor(orderCode: string) {
    super(
      'ORDER_CODE_CONFLICT',
      'An order with this code already exists',
      { orderCode },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — the referenced patient does not exist in the caller's tenant. */
export class OrderPatientNotFoundException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'ORDER_PATIENT_NOT_FOUND',
      'The referenced patient does not exist in this tenant',
      { patientId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the patient's age on the order date is outside the allowed range of an
 * age-restricted lab test (ordered on its own or inside a lab panel). The
 * allowed range is part of the client message (`context` is never returned).
 */
export class OrderTestAgeRestrictedException extends KaltrosException {
  constructor(message: string, context: Record<string, unknown>) {
    super(
      'ORDER_TEST_AGE_RESTRICTED',
      message,
      context,
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the order carries an age-restricted lab test (or a panel containing
 * one) but the patient has neither a date of birth nor an age to check it with.
 */
export class OrderPatientAgeRequiredException extends KaltrosException {
  constructor(patientId: string, testName: string) {
    super(
      'ORDER_PATIENT_AGE_REQUIRED',
      `Patient's age or date of birth is required to order "${testName}", which has an age restriction`,
      { patientId, testName },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — `isPregnant: true` was sent for an order whose patient is not FEMALE
 * (male, other, prefer-not-to-say, or no gender recorded).
 */
export class OrderPregnancyRequiresFemalePatientException extends KaltrosException {
  constructor(patientId: string, gender: string | null) {
    super(
      'ORDER_PREGNANCY_REQUIRES_FEMALE',
      'Pregnant can only be set for a female patient',
      { patientId, gender },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — an order item is malformed: it must reference exactly one of a branch
 * lab test, a branch lab panel, or a direct entry (never none, never more than
 * one).
 */
export class InvalidOrderItemException extends KaltrosException {
  constructor(reason: string) {
    super(
      'INVALID_ORDER_ITEM',
      'Each order item must reference exactly one of a branch lab test, a branch lab panel, or a direct entry',
      { reason },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — one or more branch lab tests do not exist in the caller's tenant. */
export class OrderBranchLabTestNotFoundException extends KaltrosException {
  constructor(ids: string[]) {
    super(
      'ORDER_BRANCH_LAB_TEST_NOT_FOUND',
      'One or more branch lab tests do not exist in this tenant',
      { ids },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — one or more branch lab panels do not exist in the caller's tenant. */
export class OrderBranchLabPanelNotFoundException extends KaltrosException {
  constructor(ids: string[]) {
    super(
      'ORDER_BRANCH_LAB_PANEL_NOT_FOUND',
      'One or more branch lab panels do not exist in this tenant',
      { ids },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a panel line's `selectedMemberBranchLabTestIds` is not a valid partial
 * selection of that panel's member tests. Covers: a selection on a non-panel
 * line, an id that isn't a member of the panel, an empty selection (at least one
 * member must remain), dropping a non-removable member, dropping any member when
 * the panel doesn't allow partial billing, or exceeding the panel's
 * `maxTestsRemovable`. `reason` carries the specific cause (logged, not returned).
 */
export class InvalidPanelMemberSelectionException extends KaltrosException {
  constructor(reason: string, context: Record<string, unknown> = {}) {
    super(
      'INVALID_PANEL_MEMBER_SELECTION',
      'The selected tests for this lab panel are not a valid selection',
      { reason, ...context },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — one or more branch radiology tests do not exist in the caller's tenant. */
export class OrderBranchRadiologyTestNotFoundException extends KaltrosException {
  constructor(ids: string[]) {
    super(
      'ORDER_BRANCH_RADIOLOGY_TEST_NOT_FOUND',
      'One or more branch radiology tests do not exist in this tenant',
      { ids },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a lab panel on the order has NO active member tests (every member's
 * `BranchLabTest` is disabled, `isActive = false`), so there is nothing that can
 * actually be processed. The panel must be removed from the order. The message
 * names the panel so the client can tell the user which one to remove.
 */
export class OrderPanelAllTestsDisabledException extends KaltrosException {
  constructor(panelId: string, panelName: string) {
    super(
      'ORDER_PANEL_ALL_TESTS_DISABLED',
      `All tests in this lab panel are disabled. Please remove this lab panel ${panelName} from the order.`,
      { panelId, panelName },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — one or more branch radiology panels do not exist in the caller's tenant. */
export class OrderBranchRadiologyPanelNotFoundException extends KaltrosException {
  constructor(ids: string[]) {
    super(
      'ORDER_BRANCH_RADIOLOGY_PANEL_NOT_FOUND',
      'One or more branch radiology panels do not exist in this tenant',
      { ids },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the referenced diagnostic panel does not exist in the caller's tenant. */
export class OrderDiagnosticPanelNotFoundException extends KaltrosException {
  constructor(diagnosticPanelId: string) {
    super(
      'ORDER_DIAGNOSTIC_PANEL_NOT_FOUND',
      'The referenced diagnostic panel does not exist in this tenant',
      { diagnosticPanelId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the referenced OPD doctor does not exist in the tenant or is not a
 * CONSULTANT doctor.
 */
export class OrderConsultantDoctorNotFoundException extends KaltrosException {
  constructor(doctorId: string) {
    super(
      'ORDER_CONSULTANT_DOCTOR_NOT_FOUND',
      'The referenced doctor does not exist in this tenant or is not a consultant',
      { doctorId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — a referenced department does not exist in the caller's tenant. */
export class OrderDepartmentNotFoundException extends KaltrosException {
  constructor(departmentId: string) {
    super(
      'ORDER_DEPARTMENT_NOT_FOUND',
      'The referenced department does not exist in this tenant',
      { departmentId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — a referenced category does not exist in the caller's tenant. */
export class OrderCategoryNotFoundException extends KaltrosException {
  constructor(categoryId: string) {
    super(
      'ORDER_CATEGORY_NOT_FOUND',
      'The referenced category does not exist in this tenant',
      { categoryId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the referenced referral doctor does not exist in the caller's tenant. */
export class OrderReferralDoctorNotFoundException extends KaltrosException {
  constructor(referredByDoctorId: string) {
    super(
      'ORDER_REFERRAL_DOCTOR_NOT_FOUND',
      'The referenced referral doctor does not exist in this tenant',
      { referredByDoctorId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the referenced referral (B2B) panel does not exist in the caller's tenant. */
export class OrderReferralPanelNotFoundException extends KaltrosException {
  constructor(referralPanelId: string) {
    super(
      'ORDER_REFERRAL_PANEL_NOT_FOUND',
      'The referenced referral panel does not exist in this tenant',
      { referralPanelId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 - the referenced Patient Category (PT Category) does not exist in the caller's tenant. */
export class OrderPtCategoryNotFoundException extends KaltrosException {
  constructor(ptCategoryId: string) {
    super(
      'ORDER_PT_CATEGORY_NOT_FOUND',
      'The referenced patient category does not exist in this tenant',
      { ptCategoryId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the referenced internal referral does not exist in the caller's tenant. */
export class OrderInternalReferralNotFoundException extends KaltrosException {
  constructor(internalReferralId: string) {
    super(
      'ORDER_INTERNAL_REFERRAL_NOT_FOUND',
      'The referenced internal referral does not exist in this tenant',
      { internalReferralId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the referenced external referral does not exist in the caller's tenant. */
export class OrderExternalReferralNotFoundException extends KaltrosException {
  constructor(externalReferralId: string) {
    super(
      'ORDER_EXTERNAL_REFERRAL_NOT_FOUND',
      'The referenced external referral does not exist in this tenant',
      { externalReferralId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the order is being saved as an APPOINTMENT but none of its service
 * sections (Diagnostic / OPD / Radiology) carries an appointment date and time.
 * An appointment order must have exactly one section scheduled.
 */
export class AppointmentSectionRequiredException extends KaltrosException {
  constructor() {
    super(
      'APPOINTMENT_SECTION_REQUIRED',
      'An appointment order must have a Diagnostic, OPD, or Radiology section with an appointment date and time',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the order is being created as, or a draft is being finalized to, a live
 * status (`ORDER` / `QUOTE` / `APPOINTMENT`) but carries no items. A live order
 * must reference at least one lab test, panel, or direct entry.
 */
export class OrderRequiresItemsException extends KaltrosException {
  constructor() {
    super(
      'ORDER_REQUIRES_ITEMS',
      'Add at least one lab test, panel or item before finalizing the order',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a home-visit diagnostics order is being finalized without a
 * phlebotomist assigned.
 */
export class OrderHomeVisitPhlebotomistRequiredException extends KaltrosException {
  constructor() {
    super(
      'ORDER_HOME_VISIT_PHLEBOTOMIST_REQUIRED',
      'Select a phlebotomist for the home visit',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a home-visit diagnostics order is being finalized without a collection
 * date and time slot.
 */
export class OrderHomeVisitSlotRequiredException extends KaltrosException {
  constructor() {
    super(
      'ORDER_HOME_VISIT_SLOT_REQUIRED',
      'Select an available collection date and time for the home visit',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 409 — an invoice has already been generated for this order, so it is locked:
 * it can no longer be updated or cancelled. Invoice generation is the definitive
 * point at which the order becomes immutable for update/cancel — independent of
 * the invoice's payment status. Cancelling the invoice soft-deletes its source
 * link, which unlocks the order again. `action` records which operation was
 * blocked ('update' | 'cancel' | 'refund').
 */
export class OrderAlreadyInvoicedException extends KaltrosException {
  constructor(id: string, action: 'update' | 'cancel' | 'refund') {
    super(
      'ORDER_ALREADY_INVOICED',
      action === 'cancel'
        ? 'This order cannot be cancelled because an invoice has already been generated for this order'
        : action === 'refund'
          ? 'This order cannot be refunded because an invoice has already been generated for this order'
          : 'This order cannot be updated because an invoice has already been generated for this order',
      { id, action },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — an appointment whose order holds money cannot be cancelled from the Appointments status route or the home-visit
 * collection screen: that cancels only the appointment, leaves the money on the order with no refund, and the cancelled
 * appointment then drops out of the Outstanding report. Billings → Cancel Order cancels the order and the appointment
 * together and books the refund.
 */
export class AppointmentCancelHoldsMoneyException extends KaltrosException {
  constructor(orderId: string, held: number) {
    super(
      'APPOINTMENT_CANCEL_HOLDS_MONEY',
      'This appointment holds a payment. Cancel it from Billings so the refund is handled.',
      { orderId, held },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — an appointment whose order is on an active invoice cannot be cancelled: an invoiced order is immutable and any
 * money on it belongs to the invoice. Reverting the receipts and cancelling the invoice (Finance) frees it again.
 */
export class AppointmentCancelInvoicedException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'APPOINTMENT_CANCEL_INVOICED',
      'This appointment is on an invoice. Cancel the invoice first (revert any receipt in Finance), then cancel the appointment.',
      { orderId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a test of the order already has a validated result (Result Done,
 * Provisional, Approved or Published) or a report marked Error Reported that the lab
 * has not Re-Run yet, so the order can no longer be cancelled. The code stays
 * `ORDER_CANCEL_BLOCKED_RESULT_DONE` for the screens that recognise it.
 */
export class OrderCancelBlockedByResultException extends KaltrosException {
  constructor(id: string) {
    super(
      'ORDER_CANCEL_BLOCKED_RESULT_DONE',
      'This order cannot be cancelled because at least one test already has its result done, or its report was marked as an error and the lab has not re-run it yet',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — only a DRAFT order can be deleted. A confirmed order (ORDER), a quotation,
 * an appointment or a cancelled order is part of the lab's record: it is
 * cancelled, never deleted. Raised both on the up-front status check and, if the
 * draft was finalized a moment before the delete, on the atomic claim.
 */
export class OrderNotDeletableException extends KaltrosException {
  constructor(id: string, status?: string) {
    super(
      'ORDER_NOT_DELETABLE',
      'Only a draft order can be deleted. A confirmed order must be cancelled instead',
      { id, ...(status ? { status } : {}) },
      HttpStatus.CONFLICT,
    );
  }
}

/** 409 — the order is already cancelled, so it can't be cancelled again. */
export class OrderAlreadyCancelledException extends KaltrosException {
  constructor(id: string) {
    super(
      'ORDER_ALREADY_CANCELLED',
      'This order is already cancelled',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — the cancellation charge exceeds the amount actually paid on the order
 * (you can't retain more than was collected).
 */
export class CancellationChargeExceedsPaidException extends KaltrosException {
  constructor(paidAmount: number, cancellationCharge: number) {
    super(
      'CANCELLATION_CHARGE_EXCEEDS_PAID',
      'The cancellation charge cannot exceed the amount paid on this order',
      { paidAmount, cancellationCharge },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the requested refund (plus any refund charge) exceeds the maximum
 * refundable amount for the order (paid − cancellation charge − refunds already
 * made). Guards both cancel-with-refund and standalone refunds.
 */
export class RefundExceedsRefundableException extends KaltrosException {
  constructor(refundable: number, attempted: number) {
    super(
      'REFUND_EXCEEDS_REFUNDABLE',
      'The refund amount exceeds the refundable balance for this order',
      { refundable, attempted },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a refund was requested but the order has nothing left to refund (its
 * effective paid amount is already 0).
 */
export class NothingToRefundException extends KaltrosException {
  constructor(id: string) {
    super(
      'NOTHING_TO_REFUND',
      'This order has no refundable balance',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — order cancellation is disabled for the branch (Registration Settings →
 * Cancellation & Refund → Allow Order Cancellation is off).
 */
export class OrderCancellationNotAllowedException extends KaltrosException {
  constructor(id: string) {
    super(
      'ORDER_CANCELLATION_NOT_ALLOWED',
      'Order cancellation is disabled for this branch',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — refunds are disabled for the branch (Registration Settings →
 * Cancellation & Refund → Allow Refund is off). Blocks both standalone refunds
 * and the refund leg of a cancel-with-refund.
 */
export class RefundNotAllowedException extends KaltrosException {
  constructor(id: string) {
    super(
      'REFUND_NOT_ALLOWED',
      'Refunds are disabled for this branch',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — partial refunds are disabled for the branch (Registration Settings →
 * Cancellation & Refund → Allow Partial Refund is off), so the full refundable
 * amount must be refunded. `requiredAmount` is the exact amount expected.
 */
export class PartialRefundNotAllowedException extends KaltrosException {
  constructor(requiredAmount: number, attempted: number) {
    super(
      'PARTIAL_REFUND_NOT_ALLOWED',
      'Partial refunds are disabled for this branch — refund the full refundable amount',
      { requiredAmount, attempted },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a combined pay-all / refund-all was requested for an order that is not a
 * combined order (it has no CHILD sub-orders). Only a PARENT order (or one of its
 * children) can be settled/refunded across sub-orders in one call.
 */
export class NotACombinedOrderException extends KaltrosException {
  constructor(id: string) {
    super(
      'NOT_A_COMBINED_ORDER',
      'This order has no sub-orders to settle together',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a combined pay-all / refund-all body is malformed: a pay-all must supply
 * exactly one of `totalAmount` or `allocations` and a positive amount to collect;
 * a refund-all must supply at least one positive refund amount.
 */
export class CombinedPaymentInvalidException extends KaltrosException {
  constructor(reason: string) {
    super(
      'COMBINED_PAYMENT_INVALID',
      reason,
      { reason },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — an allocation in a combined pay-all / refund-all references an `orderId`
 * that is not an eligible CHILD sub-order of the target parent (wrong order, a
 * cancelled sub-order, or not under this parent).
 */
export class SubOrderNotInParentException extends KaltrosException {
  constructor(parentId: string, orderId: string) {
    super(
      'SUB_ORDER_NOT_IN_PARENT',
      'One of the selected sub-orders does not belong to this order',
      { parentId, orderId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a sub-order's allocated payment in a combined pay-all exceeds that
 * sub-order's pending balance (no sub-order may be overpaid).
 */
export class SubOrderOverpaymentException extends KaltrosException {
  constructor(orderId: string, pending: number, attempted: number) {
    super(
      'SUB_ORDER_OVERPAYMENT',
      'A sub-order payment exceeds its pending balance',
      { orderId, pending, attempted },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — an edit tried to add tests from the OTHER service section (e.g. a
 * diagnostic test onto a radiology order) to an order whose bill can no longer be
 * safely re-partitioned across its diagnostic + radiology sub-orders. This is only
 * allowed while the order is still unbilled: no payment has been collected, no
 * refund has been issued, and no order-level discount is in play (the bill would
 * otherwise have to be re-split from an edit form that only loaded one section).
 * The operator should finalize the current order and raise the other section as a
 * separate order instead. Mirrors the "drafts & unpaid only" scope.
 */
export class CrossSectionEditNotAllowedException extends KaltrosException {
  constructor(reason: string) {
    super(
      'CROSS_SECTION_EDIT_NOT_ALLOWED',
      `Can't add tests from the other section to this order: ${reason}. ` +
        'Finalize this order and create a separate order for the other section.',
      { reason },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — the order item does not exist on this order within the tenant. */
export class OrderItemNotFoundException extends KaltrosException {
  constructor(orderId: string, itemId: string) {
    super(
      'ORDER_ITEM_NOT_FOUND',
      'Order item not found',
      { orderId, itemId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 422 — a referenced person does not exist (or is inactive). Covers the
 * radiology technician (a `Person`). The `field` identifies which reference
 * failed.
 */
export class OrderPersonNotFoundException extends KaltrosException {
  constructor(field: string, personId: string) {
    super(
      'ORDER_PERSON_NOT_FOUND',
      'The referenced person does not exist',
      { field, personId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — an order item's chosen outsource center does not exist or is inactive. */
export class OrderOutsourceCenterNotFoundException extends KaltrosException {
  constructor(outsourceCenterId: string) {
    super(
      'ORDER_OUTSOURCE_CENTER_NOT_FOUND',
      'The chosen outsource center does not exist or is inactive',
      { outsourceCenterId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the chosen outsource center is not configured to handle this item's
 * test/panel (`OutsourceCenter.labTestId`/`labPanelId` doesn't match).
 */
export class OrderOutsourceCenterNotEligibleException extends KaltrosException {
  constructor(outsourceCenterId: string, itemRef: string) {
    super(
      'ORDER_OUTSOURCE_CENTER_NOT_ELIGIBLE',
      'The chosen outsource center is not configured to handle this test/panel',
      { outsourceCenterId, itemRef },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 404 — Print (order-console's "Print Order" action) has no active
 * PDF template of the requested `type` to render with. The tenant must
 * create one via `PdfReportTemplateModule` (or the caller must pass an
 * explicit `templateId`) before an order can be printed. */
export class NoActiveOrderPrintTemplateException extends KaltrosException {
  constructor(tenantId: string, type: string) {
    super(
      'NO_ACTIVE_PRINT_TEMPLATE',
      `No active ${type} PDF template is configured for this tenant`,
      { tenantId, type },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — more than one active template of the requested `type` exists and
 * the caller did not specify which one to use. */
export class AmbiguousOrderPrintTemplateException extends KaltrosException {
  constructor(tenantId: string, type: string, templateIds: string[]) {
    super(
      'AMBIGUOUS_PRINT_TEMPLATE',
      `Multiple active ${type} PDF templates exist — specify templateId`,
      { tenantId, type, templateIds },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 400 — an Order Envelope Print would list no tests: the order has no printable
 * (non-bill-only) test, or none of the requested `testKeys` belongs to it.
 */
export class OrderEnvelopeNoTestsException extends KaltrosException {
  constructor(orderId: string, testKeys?: string[]) {
    super(
      'ORDER_ENVELOPE_NO_TESTS',
      testKeys
        ? 'None of the selected tests belong to this order'
        : 'This order has no tests to print on an envelope',
      { orderId, testKeys },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 422 — the order being duplicated did not originate as a quotation. */
export class NotAQuotationException extends KaltrosException {
  constructor(id: string) {
    super(
      'ORDER_NOT_A_QUOTATION',
      'Only quotations can be duplicated',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the order is being created as a conversion of a source quotation
 * (`sourceQuotationId` supplied) but that referenced order does not exist in the
 * caller's tenant, or did not originate as a quotation. Rolls back the whole
 * create so the source is never mismarked.
 */
export class SourceQuotationInvalidException extends KaltrosException {
  constructor(id: string) {
    super(
      'SOURCE_QUOTATION_INVALID',
      'The source quotation does not exist in this tenant or is not a quotation',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 409 — the source quotation has already been converted to an order (a quote
 * converts once; a second, concurrent or repeated, conversion is rejected and its
 * create rolls back).
 */
export class QuotationAlreadyConvertedException extends KaltrosException {
  constructor(id: string) {
    super(
      'QUOTATION_ALREADY_CONVERTED',
      'This quotation has already been converted to an order',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — a quotation is an estimate, not a bill: it cannot take (new) money. The
 * payment is collected on the order once the quote is converted.
 */
export class QuotationPaymentNotAllowedException extends KaltrosException {
  constructor(attempted: number) {
    super(
      'QUOTATION_PAYMENT_NOT_ALLOWED',
      "A quotation can't carry a payment. Convert it to an order and collect the payment there.",
      { attempted },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the quotation is still within its validity window (only expired
 * quotations may be duplicated). */
export class QuotationNotExpiredException extends KaltrosException {
  constructor(id: string) {
    super(
      'QUOTATION_NOT_EXPIRED',
      'Only expired quotations can be duplicated',
      { id },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 403 — the branch's Registration setting forbids duplicating expired
 * quotations. */
export class QuotationDuplicationNotAllowedException extends KaltrosException {
  constructor(id: string) {
    super(
      'QUOTATION_DUPLICATION_NOT_ALLOWED',
      'Duplicating expired quotations is disabled for this branch',
      { id },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 422 — the patient has outstanding previous dues that must be cleared before a
 * new order can be created (the branch's `Allow Order Without Clearing Previous
 * Dues` is off and the amount cleared on this order is below the required
 * minimum). `required` is `ceil(outstanding × MinimumPreviousDuesPercentToClear%)`
 * (or the full outstanding when the configured percentage is 0).
 */
export class PreviousDuesNotClearedException extends KaltrosException {
  constructor(outstanding: number, required: number, cleared: number) {
    super(
      'PREVIOUS_DUES_NOT_CLEARED',
      `The patient has outstanding previous dues. Clear at least ${required} before creating a new order`,
      { outstanding, required, cleared },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the active branch is deactivated (status ≠ ACTIVE or soft-deleted), so no
 * order can be finalized and no dues can be cleared there. A deactivated branch is
 * never an eligible location for collecting dues or creating orders.
 */
export class BranchInactiveException extends KaltrosException {
  constructor(branchId: string) {
    super(
      'BRANCH_INACTIVE',
      'This branch is deactivated — orders cannot be created and dues cannot be collected here',
      { branchId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the amount being cleared toward previous dues exceeds the patient's
 * actual outstanding balance (you can't clear more dues than are owed).
 */
export class PreviousDuesOverpaymentException extends KaltrosException {
  constructor(outstanding: number, cleared: number) {
    super(
      'PREVIOUS_DUES_OVERPAYMENT',
      `The entered amount cannot exceed the patient's total outstanding dues (${outstanding})`,
      { outstanding, cleared },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the branch does not allow partial billing, so the full net amount must
 * be collected before the order can be completed.
 */
export class FullPaymentRequiredException extends KaltrosException {
  constructor(netAmount: number, paidAmount: number) {
    super(
      'FULL_PAYMENT_REQUIRED',
      'Partial billing is disabled for this branch — collect the full net amount before completing the order',
      { netAmount, paidAmount },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the branch only allows check-in for fully-paid appointments
 * (Registration Settings → Appointment → "Allow Check-in for Paid Appointments
 * Only"), but this appointment's bill is unpaid / partially paid.
 */
export class AppointmentPaymentRequiredException extends KaltrosException {
  constructor(netAmount: number, paidAmount: number) {
    super(
      'APPOINTMENT_PAYMENT_REQUIRED',
      'This branch only allows check-in for fully-paid appointments — collect the full amount first',
      { netAmount, paidAmount },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — partial billing is allowed but the amount paid is below the branch's
 * configured minimum percentage of the net amount required to proceed.
 */
export class PartialPaymentBelowMinimumException extends KaltrosException {
  constructor(
    netAmount: number,
    paidAmount: number,
    minimumPercent: number,
    minimumRequired: number,
  ) {
    super(
      'PARTIAL_PAYMENT_BELOW_MINIMUM',
      `At least ${minimumPercent}% of the net amount (${minimumRequired}) must be collected before the order can be completed`,
      { netAmount, paidAmount, minimumPercent, minimumRequired },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a payment was collected while "Generate Bill" is No (`isBillGenerated =
 * false`). With no bill generated the order cannot take money, so the paid
 * amount must be 0. Defence in depth — the frontend also disables the Payment
 * Method section in this case.
 */
export class PaymentWithoutBillGeneratedException extends KaltrosException {
  constructor(paidAmount: number) {
    super(
      'PAYMENT_WITHOUT_BILL_GENERATED',
      'Payment cannot be collected while Generate Bill is set to No',
      { paidAmount },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 409 — another active order in this branch already uses this external id. */
export class DuplicateExternalOrderIdException extends KaltrosException {
  constructor(externalOrderId: string) {
    super(
      'DUPLICATE_EXTERNAL_ORDER_ID',
      'This ID is already in use in this branch',
      { externalOrderId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — an order-level discount was applied but the branch's Registration
 * settings do not allow it (either `Allow Discounts` is off, or the active
 * discount mode is Line-Discount-Only). Enforced only when finalizing an
 * `ORDER` (Registration Settings → Charges & Deductions → TDS & Discounts).
 */
export class OrderDiscountNotAllowedException extends KaltrosException {
  constructor() {
    super(
      'ORDER_DISCOUNT_NOT_ALLOWED',
      'Order-level discounts are not enabled for this branch',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the order-level discount percentage falls outside the branch's
 * configured `[Minimum, Maximum] Discount %` range (computed against the items
 * subtotal). `actualPercent` is the effective percentage the applied amount
 * represents.
 */
export class OrderDiscountOutOfRangeException extends KaltrosException {
  constructor(minPercent: number, maxPercent: number, actualPercent: number) {
    super(
      'ORDER_DISCOUNT_OUT_OF_RANGE',
      `The order discount must be between ${minPercent}% and ${maxPercent}% of the order amount`,
      { minPercent, maxPercent, actualPercent },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a per-line (item) discount was applied but the branch's Registration
 * settings do not allow line-item discounts (either `Allow Line Item Discount`
 * is off, or the active discount mode is Order-Discount-Only).
 */
export class LineItemDiscountNotAllowedException extends KaltrosException {
  constructor() {
    super(
      'LINE_ITEM_DISCOUNT_NOT_ALLOWED',
      'Line-item discounts are not enabled for this branch',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a per-line (item) discount percentage falls outside the branch's
 * configured `[Minimum, Maximum] Line Item Discount %` range (computed against
 * that item's price). `itemRef` identifies the offending line.
 */
export class LineItemDiscountOutOfRangeException extends KaltrosException {
  constructor(
    minPercent: number,
    maxPercent: number,
    actualPercent: number,
    itemRef: string,
  ) {
    super(
      'LINE_ITEM_DISCOUNT_OUT_OF_RANGE',
      `Each line-item discount must be between ${minPercent}% and ${maxPercent}% of the item's price`,
      { minPercent, maxPercent, actualPercent, itemRef },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — a TDS deduction was supplied but the branch's Registration settings
 * have `TDS Applicable` turned off.
 */
export class TdsNotApplicableException extends KaltrosException {
  constructor() {
    super(
      'TDS_NOT_APPLICABLE',
      'TDS is not applicable for this branch',
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the TDS deduction percentage falls outside the branch's configured
 * `[Minimum, Maximum] TDS %` range (computed against the net amount).
 */
export class TdsOutOfRangeException extends KaltrosException {
  constructor(minPercent: number, maxPercent: number, actualPercent: number) {
    super(
      'TDS_OUT_OF_RANGE',
      `TDS must be between ${minPercent}% and ${maxPercent}% of the net amount`,
      { minPercent, maxPercent, actualPercent },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — the order carries a discount and, although partial billing is allowed
 * for the branch, `Allow Partial Billing of Discounted Order` is off — so a
 * discounted order must be paid in full.
 */
export class PartialBillingNotAllowedForDiscountedOrderException extends KaltrosException {
  constructor(netAmount: number, paidAmount: number) {
    super(
      'PARTIAL_BILLING_NOT_ALLOWED_FOR_DISCOUNTED_ORDER',
      'This order has a discount applied — partial billing of discounted orders is disabled for this branch, so the full net amount must be collected',
      { netAmount, paidAmount },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 403 — the current user is not the order's creator and the branch's
 * `BillingMenu_AllowCancellationByOtherUser` setting is off, so they may not
 * cancel an order created by another user.
 */
export class OrderCancellationByOtherUserNotAllowedException extends KaltrosException {
  constructor(id: string, createdBy: string, actorId: string | null) {
    super(
      'ORDER_CANCELLATION_BY_OTHER_USER_NOT_ALLOWED',
      'You are not allowed to cancel an order created by another user',
      { id, createdBy, actorId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 403 — the current user is not the quotation's creator and the branch's
 * `BillingMenu_AllowOtherUserToEditQuotation` setting is off, so they may not
 * edit a quotation created by another user.
 */
export class QuotationEditByOtherUserNotAllowedException extends KaltrosException {
  constructor(id: string, createdBy: string, actorId: string | null) {
    super(
      'QUOTATION_EDIT_BY_OTHER_USER_NOT_ALLOWED',
      'You are not allowed to edit a quotation created by another user',
      { id, createdBy, actorId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 409 — a bill copy was requested for an order that is not fully paid, while the
 * branch's `BillingMenu_AllowBillCopyPrintForPaidBillingsOnly` setting restricts
 * bill printing to settled orders.
 */
export class BillCopyPrintNotAllowedForUnpaidException extends KaltrosException {
  constructor(id: string) {
    super(
      'BILL_COPY_PRINT_NOT_ALLOWED_FOR_UNPAID',
      'A bill copy can only be printed once the order is fully paid',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — a test cannot be removed from an order because the lab has already started on it
 * (an accepted sample, or a live report; same rule as the Delete choice in Sync price).
 * `testName` is the offending line for the client message; `orderItemId` and `reason` are
 * logged in context. The error code stays `TEST_NOT_DELETABLE_AFTER_REPORT`: the screen
 * reacts to that code. `reason` only picks the wording of the message.
 */
export class TestNotDeletableAfterReportException extends KaltrosException {
  constructor(
    orderItemId: string,
    testName: string | null,
    reason:
      | 'REPORT_APPROVED'
      | 'RESULT_ENTERED'
      | 'SAMPLE_ACCEPTED'
      | null = null,
  ) {
    const name = `The test "${testName ?? 'selected test'}"`;
    const why =
      reason === 'SAMPLE_ACCEPTED'
        ? 'its sample has already been accepted and lab work has started'
        : reason === 'REPORT_APPROVED'
          ? 'its report is already approved or published'
          : reason === 'RESULT_ENTERED'
            ? 'a result has already been entered for it'
            : 'its report is already filled or generated';
    super(
      'TEST_NOT_DELETABLE_AFTER_REPORT',
      `${name} cannot be removed because ${why}`,
      { orderItemId, testName, reason },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 409 — the emergency-pricing state the client priced the order with
 * (`emergencyPricing` in the body) no longer matches the server's decision, e.g.
 * the branch just closed/opened (Apply Emergency Prices in Non-operating Hours)
 * or the Emergency Pricing settings changed while the form was open. The client
 * computes the payment amounts from its displayed prices, so the save is
 * rejected instead of billing prices the operator never saw; the client should
 * refresh the emergency-pricing status, re-price the lines and save again.
 */
export class EmergencyPricingChangedException extends KaltrosException {
  constructor(expected: boolean, actual: boolean) {
    super(
      'EMERGENCY_PRICING_CHANGED',
      actual
        ? 'Emergency prices now apply to this order. Review the updated prices and save again.'
        : 'Emergency prices no longer apply to this order. Review the updated prices and save again.',
      { expected, actual },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the create request's `idempotencyKey` already belongs to an order that
 * this request cannot be a repeat of (another patient or branch, or an order
 * that has since been deleted). A genuine repeat returns the original order
 * instead; this only fires when the key is reused for something else.
 */
export class OrderIdempotencyKeyConflictException extends KaltrosException {
  constructor(orderCode: string) {
    super(
      'ORDER_IDEMPOTENCY_KEY_CONFLICT',
      `This submission was already used to create order ${orderCode}. Reload the screen and start a new order.`,
      { orderCode },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — "Sync price" does not apply to this order: it is cancelled, or it is still a
 * draft / quote / appointment that has not been checked in. Those orders already take
 * their prices from the current list every time they are saved.
 */
export class OrderPriceSyncNotApplicableException extends KaltrosException {
  constructor(id: string, status: string) {
    super(
      'ORDER_PRICE_SYNC_NOT_APPLICABLE',
      'Sync price applies only to a placed order. Drafts, quotes, appointments that are not checked in, and cancelled orders are re-priced when they are saved.',
      { id, status },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a payment of this order is already part of a pending or approved settlement,
 * so the party it was reserved for would be paid for an order that no longer belongs
 * to it. Reject the settlement first (a rejected settlement releases its payments).
 */
export class OrderPriceSyncSettlementLockedException extends KaltrosException {
  constructor(orderId: string, settlementIds: string[]) {
    super(
      'ORDER_PRICE_SYNC_SETTLEMENT_LOCKED',
      'A payment of this order is already in a settlement, so its panel cannot be re-priced. Reject the settlement first, then try again.',
      { orderId, settlementIds },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 - a payment of this order is already in a settlement made for the party that sits in
 * the referral field being changed (panel, referred-by doctor, internal or external
 * referral). The payout goes to the party saved on the settlement, so the order must keep
 * naming it. Reject the settlement first (a rejected settlement releases its payments).
 */
export class OrderReferralSettlementLockedException extends KaltrosException {
  constructor(orderId: string, fieldLabel: string, settlementIds: string[]) {
    super(
      'ORDER_REFERRAL_SETTLEMENT_LOCKED',
      `A payment of this order is already in a settlement for its ${fieldLabel}, so the ${fieldLabel} cannot be changed. Reject the settlement first, then try again.`,
      { orderId, fieldLabel, settlementIds },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — some tests are not in the new panel's list and the request gave no Delete /
 * Continue choice for them. Apply needs a choice for every off-list test.
 */
export class OrderPriceSyncDecisionRequiredException extends KaltrosException {
  constructor(orderItemIds: string[]) {
    super(
      'ORDER_PRICE_SYNC_DECISION_REQUIRED',
      "Choose Delete or Continue at previous price for every test that is not in the new panel's list.",
      { orderItemIds },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 422 — Delete was chosen for a test that cannot be deleted in a price sync: a result
 * is entered, its report is approved, or the lab has already accepted its sample.
 * `reason` is one of REPORT_APPROVED / RESULT_ENTERED / SAMPLE_ACCEPTED.
 */
export class OrderPriceSyncDeleteNotAllowedException extends KaltrosException {
  constructor(
    orderItemId: string,
    name: string | null,
    reason: string,
    message: string,
  ) {
    super(
      'ORDER_PRICE_SYNC_DELETE_NOT_ALLOWED',
      name ? `${name}: ${message}` : message,
      { orderItemId, name, reason },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * 409 - the order's referral context (panel, doctor, internal / external referral, PT
 * Category) changed between the moment Sync price resolved the pricing lists and the
 * moment it locked the order, so the lists it resolved may no longer apply. Nothing was
 * changed; try again.
 */
export class OrderPriceSyncStaleException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'ORDER_PRICE_SYNC_STALE',
      'This order was changed while its prices were being synced. Nothing was changed; open Sync price again.',
      { orderId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 - every test of the order was chosen for Delete. An order must keep at least one
 * test, so at least one off-list test has to be kept (Continue at previous price).
 */
export class OrderPriceSyncNoLinesLeftException extends KaltrosException {
  constructor(orderId: string) {
    super(
      'ORDER_PRICE_SYNC_NO_LINES_LEFT',
      'An order must keep at least one test. Choose Continue at previous price for at least one test.',
      { orderId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
