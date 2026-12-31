import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { publicOrderQrCode } from '../lab-report/utils/print-barcode.util';
import { escapeLike } from '../patient-portal/utils/query-input.util';
import {
  AppointmentStatus,
  AppointmentType,
  BillStatus,
  BranchStatus,
  CollectionStatus,
  DiscountMode,
  DoctorType,
  ExternalIdFormat,
  ExternalIdPurpose,
  Gender,
  InvoicePaymentStatus,
  LabReportStatus,
  SampleStatus,
  MessagingChannel,
  Order,
  OrderDateType,
  OrderKind,
  OrderSection,
  OrderStatus,
  PaymentEntryType,
  PaymentMode,
  PaymentStatus,
  Prisma,
  RadiologyStudyStatus,
  RecipientType,
  QuotationStatus,
  ReferralClientType,
  RepeatIntervalUnit,
  SampleSource,
  SettlementStatus,
  StaffStatus,
  TransactionType,
  TransferKind,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { paymentModeLabel } from '../finance-payments/entities/finance-payment.entity';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { getReferralPanelId } from '../../prisma/tenant-context';
import { OrderAuditTrailService } from '../order-audit-trail/order-audit-trail.service';
import type { OrderAuditActorInput } from '../order-audit-trail/order-audit-trail.service';
import type { OrderAuditTrailResponse } from '../order-audit-trail/entities/order-audit-trail.entity';
import {
  noteAuditChange,
  refundAuditChanges,
} from './utils/order-audit-changes';
import { PdfReportTemplateService } from '../pdf-report-template/pdf-report-template.service';
import {
  ShareService,
  type ShareRecipient,
  type ShareChannelResult,
  type ShareTagContext,
} from '../communication/services/share.service';
import { OrderPrintType } from './dto/print-order.dto';
import { AppointmentService } from '../appointment/appointment.service';
import { OrderSampleService } from '../accession/accession-sample.service';
import { RadiologyStudyService } from '../radiology/radiology-study.service';
import { BarcodeService } from '../accession/barcode.service';
import { SlotReservationService } from '../phlebotomist-schedule/slot-reservation.service';
import { PhlebotomistCollectionService } from '../phlebotomist-collection/phlebotomist-collection.service';
import { RegistrationSettingsService } from '../registration-settings/registration-settings.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { EmergencyPricingService } from '../registration-settings/emergency-pricing.service';
import { InventoryConsumptionService } from '../inventory-integration/inventory-consumption.service';
import { InventoryUpstreamError } from '../inventory-integration/inventory-consumption.client';
import { ReferralCreditService } from '../referral-credit/referral-credit.service';
import { CommunicationRecipientNotAllowedException } from '../referral-credit/referral-credit.exceptions';
import { TenantService } from '../tenant/tenant.service';
import { PatientService } from '../patient/patient.service';
import { PatientWalletService } from '../patient-wallet/patient-wallet.service';
import { UserDepartmentScopeService } from '../department/user-department-scope.service';
import { PermissionCheckService } from '../permissions/services/permission-check.service';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import type { GeneratePdfDto } from '../pdf-report-template/dto/generate-pdf.dto';
import { PaginatedResult } from '../../common/dto/response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import {
  ORDER_SHARE_IAM_VERBS,
  type OrderNotificationView,
} from '../communication/entities/communication-log.entity';
import {
  addInterval,
  subtractInterval,
  toNum,
  roundToTwoDecimalPlaces,
  amountInWords,
  genderLabel,
  salutationLabel,
  patientPrintAgeDisplay,
  toBranchLocalInstant,
  fromBranchLocalInstant,
  formatTenantDate,
  formatTenantDateTime,
  formatOrderDateTime,
  resolveOrderLocalDateTime,
  classifyOrderDate,
  buildCollectionProgressWhere,
  collectionProgressByOrder,
  COLLECTION_WORKFLOW_ITEM_WHERE,
  accessionSampleNotesWhere,
  emptyNoteCounts,
  formatSampleLabel,
  labReportNotesForOrdersWhere,
  reportSampleLinks,
  resolveReportLabels,
  effectiveLabTestPrice,
  type NoteCounts,
} from '../../common/utils';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { ListOrdersDto, type OrderSortKey } from './dto/list-orders.dto';
import { CreateOrderNoteDto } from './dto/create-order-note.dto';
import type { OrderNoteCategoryValue } from './dto/create-order-note.dto';
import { ListOrderNotesDto } from './dto/list-order-notes.dto';
import { OrderItemDto } from './dto/order-item.dto';
import { ReferralListAssignmentService } from '../referral-list/referral-list-assignment.service';
import {
  changedReferralFields,
  REFERRAL_FIELD_LABEL,
  type ReferralField,
  SETTLEMENT_PARTY_OF_FIELD,
  settlementsHoldingOrderPayments,
} from './utils/settlement-lock.util';
import { deleteEligibility, isLineSynced } from './utils/price-sync.util';
import { patientOwedForRefund } from './utils/refund-rules.util';
import {
  PATIENT_DUE_ORDER_SCOPE,
  ledgerDue,
  patientDueScopeSql,
} from './utils/patient-dues-scope.util';
import { CreditPanelPaymentBlockedException } from '../../common/exceptions/credit-panel-payment-blocked.exception';
import { OrderPaymentDto } from './dto/order-payment.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { RefundOrderDto } from './dto/refund-order.dto';
import { PayAllOrdersDto } from './dto/pay-all-orders.dto';
import { RefundAllOrdersDto } from './dto/refund-all-orders.dto';
import { BillingDetailsDto } from './dto/billing-details.dto';
import { OrderDiagnosticsDto } from './dto/order-diagnostics.dto';
import { OrderOpdDto } from './dto/order-opd.dto';
import { OrderRadiologyDto } from './dto/order-radiology.dto';
import {
  ORDER_INCLUDE,
  ORDER_LIST_INCLUDE,
  OrderListRow,
  deriveOrderSections,
  BranchDueRow,
  PatientDuesResult,
  OrderWithRelations,
  BILLING_ORDER_INCLUDE,
  BillingOrder,
  BillingRecordRow,
  BillingSummary,
  BillingSummaryByUserRow,
  BillingGroupRow,
  derivePaymentStatus,
  resolveBillGenerated,
  computeEffectivePaid,
  deriveRefundStatus,
  deriveReportStatus,
  deriveReportStatusCounts,
  orderItemNames,
  orderItemDetails,
  deriveConsultant,
  deriveOrderTat,
  buildSubRow,
} from './entities/order.entity';
import { computeBillingTotals } from './utils/billing-totals';
import {
  CHECKED_IN_APPOINTMENT_STATUSES,
  PRE_CHECKIN_APPOINTMENT_STATUSES,
  isActiveOrderForGates,
} from './utils/order-gate-scope.util';
import {
  billStatusLabel,
  deriveBillStatus,
  recomputeBillStatusInTx,
  recomputeParentAggregateInTx,
} from './utils/bill-status';
import { CANCEL_BLOCKING_REPORT_WHERE } from './utils/cancel-rules.util';
import {
  AgeGateLine,
  AgeGateLookup,
  RestrictedTest,
  ageViolationMessage,
  findAgeViolations,
  linesToAgeCheck,
  restrictedTestsOf,
} from './utils/order-age-restriction.util';
import {
  formatAgeOn,
  orderDayOf,
  toAgeLimit,
} from '../../common/utils/age-restriction.util';
import { exactBirthDate } from '../../common/utils/age-dob.util';
import {
  effectiveReportStatus,
  effectiveReportStatusWhere,
} from '../../common/utils/effective-report-status.util';
import {
  splitPaymentsBySection,
  SplitItemInput,
  SplitPaymentMoney,
  distributeCappedByWeight,
} from './utils/suborder-split';
import {
  computePendingBalance,
  computeRefundableBalance,
  type LedgerAggregate,
} from './utils/payment-math';
import { BillingGroupBy } from './dto/billing-grouped-query.dto';
import { BillingDimension } from './dto/billing-query.dto';
import {
  type ShareOrderChannelDto,
  type ShareOrderAllDto,
  type ShareOrderInfo,
  type ShareOrderAllResult,
  type ShareRecipientContacts,
  type ShareRecipientType,
} from './dto/share.dto';

/**
 * Which Finance report is being served. `billing` = invoiced view (`paid` is the
 * full ledger paid). `collection` = realization view (`paid` is physical receipts
 * only — the five payment modes, excluding WALLET — and the dataset is scoped to
 * orders with a collected payment). The payment-mode breakdown is returned for
 * both; only Collection displays it.
 */
type BillingReport =
  | 'billing'
  | 'collection'
  | 'outstanding'
  | 'refund'
  | 'cancel';

/**
 * Registration › Reports: narrows a Finance report to the records ONE person is
 * responsible for — the same actor the report's "… By" column shows (see
 * `reportActorId`): Billing / Outstanding = the order creator, Collection = the
 * payment collector (per payment), Refund = the refunder, Cancel = the
 * canceller. Finance never passes it, so its reports are unchanged.
 */
export interface ReportActorScope {
  /** The caller's `Person.id`, always taken from the JWT. */
  personId: string;
}

/**
 * Which receipts a Collection report counts. Every set field narrows it; a
 * Collection view with none of them counts every receipt (no filter object at all).
 */
interface ReceiptFilter {
  /** Only receipts this person collected (Registration › Reports: the caller). */
  collectorId?: string;
  /** Only receipts taken in this payment mode. */
  paymentMode?: PaymentMode;
  /** Only receipts paid on or after / on or before this day (`YYYY-MM-DD`, inclusive). */
  dayFrom?: string;
  dayTo?: string;
  /** Tenant zone — gives a receipt recorded without a payment date its local day. */
  timezone: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The five physical receipt modes the Collection report counts (WALLET excluded). */
const COLLECTION_PHYSICAL_MODES: ReadonlySet<PaymentMode> =
  new Set<PaymentMode>([
    PaymentMode.CASH,
    PaymentMode.UPI,
    PaymentMode.BANK_TRANSFER,
    PaymentMode.CARD,
    PaymentMode.CREDIT,
  ]);

/**
 * Order-level (or line-level) money figures, whole rupees. The payment-mode
 * fields bucket collected `paidAmount` by mode (Collection mapping:
 * `CASH`→cash, `UPI`→upi, `BANK_TRANSFER`→bankTransfer, `CARD`→debitCard,
 * `CREDIT`→creditCard; `WALLET` is excluded from the five). For a `collection`
 * report `paid === cash + upi + bankTransfer + debitCard + creditCard`.
 */
interface BillingFigures {
  gross: number;
  discount: number;
  net: number;
  paid: number;
  due: number;
  tds: number;
  cash: number;
  upi: number;
  bankTransfer: number;
  debitCard: number;
  creditCard: number;
  /** Σ of REFUND ledger rows' `refundAmount` (powers the Refund report). */
  refundAmount: number;
  /** The order's `cancellationCharge` (powers the Cancel report). */
  cancelAmount: number;
}

/** One order line with its allocated share of the order-level money. */
interface AllocatedBillingLine extends BillingFigures {
  branchLabTestId: string | null;
  branchLabPanelId: string | null;
  testName: string | null;
  panelName: string | null;
  /** Stable per-test / per-panel identity (dedupes copies across pricing lists). */
  testCode: string | null;
  panelCode: string | null;
  /** Master catalogue ids — used to fall back to the master classification. */
  sourceLabTestId: string | null;
  sourceLabPanelId: string | null;
  /** Classification as stored on the BRANCH row (often null; master is the fallback). */
  departmentId: string | null;
  categoryId: string | null;
  subCategoryId: string | null;
}

/**
 * Master-catalogue classification, keyed by a source `LabTest`/`LabPanel` id — used
 * to fall back when the BRANCH test/panel row carries no department/category/
 * sub-category (the mapping lives on the master catalogue).
 */
type ClassificationFallback = Map<
  string,
  {
    departmentId: string | null;
    categoryId: string | null;
    subCategoryId: string | null;
  }
>;
import {
  AppointmentSectionRequiredException,
  OrderRequiresItemsException,
  OrderHomeVisitPhlebotomistRequiredException,
  OrderHomeVisitSlotRequiredException,
  InvalidOrderItemException,
  InvalidPanelMemberSelectionException,
  OrderItemNotFoundException,
  OrderBranchLabPanelNotFoundException,
  OrderBranchLabTestNotFoundException,
  OrderPanelAllTestsDisabledException,
  OrderBranchRadiologyTestNotFoundException,
  OrderBranchRadiologyPanelNotFoundException,
  OrderCodeConflictException,
  OrderIdempotencyKeyConflictException,
  OrderConsultantDoctorNotFoundException,
  OrderDepartmentNotFoundException,
  OrderCategoryNotFoundException,
  OrderDiagnosticPanelNotFoundException,
  OrderExternalReferralNotFoundException,
  OrderAlreadyCancelledException,
  OrderAlreadyInvoicedException,
  OrderCancelBlockedByResultException,
  OrderNotDeletableException,
  CancellationChargeExceedsPaidException,
  RefundExceedsRefundableException,
  NothingToRefundException,
  OrderCancellationNotAllowedException,
  RefundNotAllowedException,
  PartialRefundNotAllowedException,
  OrderInternalReferralNotFoundException,
  OrderNotFoundException,
  OrderOutsourceCenterNotEligibleException,
  OrderOutsourceCenterNotFoundException,
  OrderPatientNotFoundException,
  OrderPersonNotFoundException,
  OrderPregnancyRequiresFemalePatientException,
  OrderTestAgeRestrictedException,
  OrderPatientAgeRequiredException,
  OrderReferralDoctorNotFoundException,
  OrderReferralPanelNotFoundException,
  NoActiveOrderPrintTemplateException,
  AmbiguousOrderPrintTemplateException,
  OrderEnvelopeNoTestsException,
  NotAQuotationException,
  SourceQuotationInvalidException,
  QuotationAlreadyConvertedException,
  QuotationNotExpiredException,
  QuotationDuplicationNotAllowedException,
  BranchInactiveException,
  PreviousDuesNotClearedException,
  PreviousDuesOverpaymentException,
  FullPaymentRequiredException,
  PartialPaymentBelowMinimumException,
  DuplicateExternalOrderIdException,
  OrderDiscountNotAllowedException,
  OrderDiscountOutOfRangeException,
  LineItemDiscountNotAllowedException,
  LineItemDiscountOutOfRangeException,
  TdsNotApplicableException,
  TdsOutOfRangeException,
  PartialBillingNotAllowedForDiscountedOrderException,
  OrderCancellationByOtherUserNotAllowedException,
  QuotationEditByOtherUserNotAllowedException,
  BillCopyPrintNotAllowedForUnpaidException,
  AppointmentPaymentRequiredException,
  PaymentWithoutBillGeneratedException,
  TestNotDeletableAfterReportException,
  EmergencyPricingChangedException,
  OrderInventoryStockException,
  OrderInventoryConsumeFailedException,
  OrderPtCategoryNotFoundException,
  OrderReferralSettlementLockedException,
  NotACombinedOrderException,
  CombinedPaymentInvalidException,
  CrossSectionEditNotAllowedException,
  SubOrderNotInParentException,
  SubOrderOverpaymentException,
} from './exceptions/order.exceptions';
import type { RegistrationSetting } from '@prisma/client';
// Reused so an inline order-payment overpayment raises the SAME
// `PAYMENT_OVERPAYMENT` error the standalone `POST /payments` guard does. These
// import exception classes (not services), so rule #3 is not violated.
import {
  PaymentOverpaymentException,
  PaymentCollectionByOtherUserNotAllowedException,
} from '../payment-details/exceptions/payment-details.exceptions';
import {
  diffOrderItems,
  diffOrderPayments,
  isDisallowedOverpayment,
  type IncomingOrderItem,
} from './utils/order-item-diff';
import {
  buildPanelSnapshot,
  buildTestSnapshot,
  shouldFreezeKeptLines,
  type CatalogSnapshot,
} from './utils/catalog-snapshot';
import { assertQuoteTakesNoNewMoney } from './utils/quote-payment';
import {
  buildEnvelopeTestRows,
  envelopePanelSectionRows,
  envelopeTestSectionRows,
  envelopeTestVariables,
  formatPatientAddress,
  selectEnvelopeRows,
  type EnvelopeTestInfo,
  type EnvelopeTestRow,
} from './utils/envelope-tests.util';

/**
 * The minimal payment shape the discount/TDS + partial-billing validators read —
 * satisfied by both an inline `OrderPaymentDto` and a Prisma `paymentDetails`
 * select of the same fields.
 */
type DiscountTdsPaymentRow = {
  netAmount?: number | null;
  paidAmount?: number | null;
  orderDiscount?: number | null;
  tdsDeduction?: number | null;
};

/**
 * Order Management — the orchestrator. Tenant-scoped (RLS) + branch-level
 * (CLAUDE.md §4.5/§4.7). The create endpoint validates every foreign reference
 * against the caller's tenant, then builds the whole order graph (order + items
 * + optional sections + payments) in one `withTenant` transaction, generating a
 * per-tenant sequential `orderCode` (`ORD-00001`…) from `Tenant.orderCounter`.
 * Prisma-direct; every foreign reference is validated against the tenant. The
 * radiologist/phlebotomist references are staff `Person`s (validated as active
 * persons). Reads always filter `{ tenantId, deletedAt: null }`.
 */
/**
 * One row in an Order Overview note stream. Unifies order-store notes
 * (`source: 'ORDER'`, editable-in-future), the read-only Technician Reporting
 * notes of the order's reports (`source: 'LAB_REPORT'`, same category), and the
 * read-only accession sample notes merged into the SAMPLE tab
 * (`source: 'ACCESSION'`), so the frontend renders one chronological history per
 * tab regardless of origin.
 */
export interface OrderNoteView {
  id: string;
  category: OrderNoteCategoryValue;
  body: string;
  createdByName: string | null;
  createdAt: Date;
  source: 'ORDER' | 'ACCESSION' | 'LAB_REPORT';
  readonly: boolean;
  /** Only set for accession-sourced SAMPLE notes (e.g. 'collect', 'accept'). */
  action?: string;
  /** `LAB_REPORT` notes: the test the note was written on in Technician Reporting. */
  testName?: string | null;
  /** `LAB_REPORT` and `ACCESSION` notes: the sample(s) it belongs to, as
   * "<sample name> · <barcode>" (comma-separated for a test on several samples). */
  sampleLabel?: string | null;
}

/** One chronological event on an order's Timeline. */
export interface OrderTimelineEvent {
  type:
    | 'CREATED'
    | 'UPDATED'
    | 'REPORT_FILLED'
    | 'REPORT_APPROVED'
    | 'REPORT_PUBLISHED'
    | 'NOTE';
  at: Date;
  actorName: string | null;
  /** UPDATED events only — the 1-based edit iteration number. */
  iteration?: number;
  /** NOTE events only — the note body. */
  body?: string;
  /** REPORT_FILLED / REPORT_APPROVED / REPORT_PUBLISHED events only — the study (RAD id) involved. */
  studyNo?: string;
}

/**
 * An order's full history for the Timeline view: creation, every recorded update
 * (with its iteration number, from `Order.updateHistory`), every radiology
 * report-fill AND report-publish (from `RadiologyStudyStatusHistory`), and every
 * ORDER-level note — merged into one chronological list, plus the per-kind totals.
 */
export interface OrderTimeline {
  orderId: string;
  createdAt: Date;
  createdByName: string | null;
  updateCount: number;
  reportFillCount: number;
  approveCount: number;
  publishCount: number;
  noteCount: number;
  events: OrderTimelineEvent[];
}

/** The order documents that support "Share and Inform". */
type ShareKind = 'bill' | 'quote' | 'appointment' | 'trf';

/** The order context a share needs (patient/panel contacts + IAM-target ids). */
type ShareOrderCtx = Awaited<ReturnType<OrderService['loadOrderForShareCtx']>>;

/**
 * Per-kind share rules — the ONLY place that differs between bill / quote /
 * appointment. Add a new entry (+ a controller endpoint pair) to share on a new
 * page. `printType` undefined = no PDF attachment; `allowPanel` = the referral
 * panel is a valid recipient; `sendBothOnAll` = "Send All" delivers to patient
 * AND panel together (quotation) rather than the single selected recipient (bill).
 * `variables` are kind-specific extras — every GLOBAL notification tag is
 * resolved from the order by `ShareService`; `dateIsAppointment` makes
 * `{date}`/`{time}` the order's appointment slot instead of the share moment.
 */
interface ShareKindConfig {
  feature: string;
  channels: MessagingChannel[];
  printType?: OrderPrintType;
  attachmentName?: (ctx: ShareOrderCtx) => string;
  allowPanel: boolean;
  sendBothOnAll: boolean;
  iamVerb: string;
  iamSubject: string;
  variables: (ctx: ShareOrderCtx) => Record<string, string>;
  dateIsAppointment?: boolean;
}

const SHARE_KINDS: Record<ShareKind, ShareKindConfig> = {
  bill: {
    feature: 'order_bill_as_attachment',
    channels: [MessagingChannel.EMAIL, MessagingChannel.WHATSAPP],
    printType: 'accounts_biling',
    attachmentName: (c) => `bill-${c.orderCode ?? c.billId ?? c.id}.pdf`,
    allowPanel: true,
    sendBothOnAll: false,
    iamVerb: ORDER_SHARE_IAM_VERBS.bill,
    iamSubject: 'Bill shared',
    variables: (c) => ({
      order_code: c.orderCode ?? '',
      bill_id: c.billId ?? c.orderCode ?? '',
      patient_name: c.patientName,
      patient: c.patientName,
    }),
  },
  quote: {
    feature: 'lab_quotation_as_attachment',
    channels: [MessagingChannel.EMAIL, MessagingChannel.WHATSAPP],
    printType: 'lab_quotation_print',
    attachmentName: (c) => `quotation-${c.orderCode ?? c.id}.pdf`,
    allowPanel: true,
    sendBothOnAll: true, // Patient AND all applicable referring panels
    iamVerb: ORDER_SHARE_IAM_VERBS.quote,
    iamSubject: 'Quotation shared',
    variables: (c) => ({
      order_code: c.orderCode ?? '',
      quote_id: c.orderCode ?? '',
      patient_name: c.patientName,
      patient: c.patientName,
    }),
  },
  appointment: {
    feature: 'lab_create_appointment_inform_patient',
    channels: [
      MessagingChannel.SMS,
      MessagingChannel.EMAIL,
      MessagingChannel.WHATSAPP,
    ],
    // No PDF attachment — a confirmation message only.
    allowPanel: false,
    sendBothOnAll: false,
    iamVerb: ORDER_SHARE_IAM_VERBS.appointment,
    iamSubject: 'Appointment',
    dateIsAppointment: true,
    variables: (c) => ({
      order_code: c.orderCode ?? '',
      // `{appointment_code}` is a global tag (resolved from the order).
      patient_name: c.patientName,
      patient: c.patientName,
    }),
  },
  // Accession "Share and Inform" (in-house / referral / external / outsource) —
  // shares the order's TRF (Test Requisition Form) to the patient or referral panel.
  // Uses the `order_invoice_as_attachment` messaging template; the attachment is
  // the `trf_print` PDF (Test Requisition Form), not an invoice.
  trf: {
    feature: 'order_invoice_as_attachment',
    channels: [MessagingChannel.EMAIL, MessagingChannel.WHATSAPP],
    printType: 'trf_print',
    attachmentName: (c) => `trf-${c.orderCode ?? c.id}.pdf`,
    allowPanel: true,
    sendBothOnAll: false,
    iamVerb: ORDER_SHARE_IAM_VERBS.trf,
    iamSubject: 'Test requisition shared',
    variables: (c) => ({
      order_code: c.orderCode ?? '',
      trf_ref: c.orderCode ?? '',
      patient_name: c.patientName,
      patient: c.patientName,
    }),
  },
};

/**
 * Force a B2B referral-panel filter onto an order `where` clause.
 * @param where the Prisma OrderWhereInput being built (mutated in place)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function applyB2bOrderScope(
  where: Record<string, unknown>,
  panelId: string | undefined,
): void {
  if (panelId) where.referralPanelId = panelId;
}

/**
 * Assert an order belongs to the active B2B panel (blocks URL/ID manipulation).
 * @param order the fetched order (needs `id` + `referralPanelId`)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function assertOrderPanelOwnership(
  order: { id: string; referralPanelId: string | null },
  panelId: string | undefined,
): void {
  if (panelId && order.referralPanelId !== panelId) {
    throw new ReferralPanelAccessDeniedException('order', order.id);
  }
}

/**
 * The bill documents whose production is gated by the branch "print paid bills
 * only" setting — the patient bill, the accounts/B2B bill (also rendered for the
 * Share Bill attachment) and the referral patient bill. Keeps Print Bill and
 * Share Bill in lock-step; other order documents (order slip / TRF / quotation /
 * barcode) are never gated.
 */
const BILL_DOCUMENT_PRINT_TYPES = new Set<OrderPrintType>([
  'bill_print',
  'accounts_biling',
  'referral_patient_bill_print',
]);

/** A line's discount as stored. With Generate Bill = No nothing is billed, so nothing is discounted. */
function lineDiscountFields(item: OrderItemDto, billGenerated: boolean) {
  return billGenerated
    ? {
        discount: item.discount ?? 0,
        discountMode: item.discountMode ?? null,
        discountValue: item.discountValue ?? null,
      }
    : { discount: 0, discountMode: null, discountValue: null };
}

/**
 * Sum a sub-order's active payment rows into the {@link LedgerAggregate} the
 * pending/refundable helpers consume (Prisma `Decimal` → `number` via `toNum`).
 * Used by the combined pay-all/refund-all to derive each sub-order's balance.
 */
function sumLedgerRows(
  rows: Array<{
    netAmount: Prisma.Decimal;
    paidAmount: Prisma.Decimal;
    refundAmount: Prisma.Decimal;
    refundCharge: Prisma.Decimal;
  }>,
): LedgerAggregate {
  return {
    netAmount: rows.reduce((s, r) => s + toNum(r.netAmount), 0),
    paidAmount: rows.reduce((s, r) => s + toNum(r.paidAmount), 0),
    refundAmount: rows.reduce((s, r) => s + toNum(r.refundAmount), 0),
    refundCharge: rows.reduce((s, r) => s + toNum(r.refundCharge), 0),
  };
}

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly appointmentService: AppointmentService,
    private readonly orderSamples: OrderSampleService,
    private readonly barcodeService: BarcodeService,
    private readonly slotReservation: SlotReservationService,
    private readonly homeVisitCollections: PhlebotomistCollectionService,
    private readonly pdfReportTemplateService: PdfReportTemplateService,
    private readonly registrationSettingsService: RegistrationSettingsService,
    private readonly externalIdService: ExternalIdService,
    private readonly eventEmitter: EventEmitter2,
    private readonly shareService: ShareService,
    private readonly tenantService: TenantService,
    private readonly referralCredit: ReferralCreditService,
    private readonly patientService: PatientService,
    private readonly userDepartmentScope: UserDepartmentScopeService,
    private readonly config: ConfigService,
    private readonly emergencyPricingService: EmergencyPricingService,
    // Optional so the many unit specs that construct OrderService positionally
    // need no change; the real app always injects it (global provider). When
    // absent, inventory consumption is simply skipped.
    private readonly inventoryConsumption?: InventoryConsumptionService,
    // Order Audit Trail (who changed what, old → new). Optional for the same
    // reason as above: positional unit specs construct OrderService without it,
    // and then no trail row is written.
    private readonly orderAuditTrail?: OrderAuditTrailService,
    // Resolves the pricing lists of an order's referral context. Optional for the same
    // reason: positional unit specs omit it, and then no list is resolved on update.
    private readonly referralLists?: ReferralListAssignmentService,
    // Radiology study generation (combined / radiology orders). Optional and placed
    // at the end so the many existing order unit specs keep their positional
    // constructor alignment; the real app always injects it (global provider), so
    // study generation runs in production and is simply skipped when absent (specs).
    private readonly radiologyStudies?: RadiologyStudyService,
    // Business RBAC permission checks (new radiology flow). Optional for the same
    // positional-spec reason; when absent (unit specs) the permission assertions
    // are simply skipped — the real app always injects it (global provider).
    private readonly permissionCheck?: PermissionCheckService,
    // Patient prepaid wallet. Optional for the same positional-spec reason; when
    // absent (unit specs) a WALLET inline payment simply records the ledger row
    // without debiting — the real app always injects it (global provider).
    private readonly patientWalletService?: PatientWalletService,
  ) {}

  /**
   * Debit the patient's prepaid wallet for each WALLET-mode inline payment of a
   * just-created order, INSIDE its creation transaction. Mirrors the standalone
   * Make-Payment debit ({@link PaymentDetailsService.create}): an overdraw throws
   * and rolls the whole order back, so money is never deducted for an order that
   * doesn't persist. A no-op when no wallet service is injected (unit specs), when
   * the bill wasn't generated / the payment is an appointment draft (nothing is
   * collected), or when no recorded row uses the WALLET mode.
   * @param tx the order-creation transaction client
   * @param input the order context + the payment rows actually recorded
   */
  private async debitWalletInlinePaymentsInTx(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      patientId: string;
      branchId: string | null;
      orderId: string;
      actorId: string | null;
      skip: boolean;
      rows: Array<{
        paymentMode?: PaymentMode | null;
        paidAmount?: number | null;
        reference?: string | null;
        notes?: string | null;
      }>;
      /** Collects each committed debit so the caller can message the patient
       *  (amount used + remaining balance) AFTER the order's transaction commits. */
      collector?: { amount: number; remaining: number }[];
    },
  ): Promise<void> {
    if (!this.patientWalletService || input.skip) return;
    for (const r of input.rows) {
      if (r.paymentMode === PaymentMode.WALLET && (r.paidAmount ?? 0) > 0) {
        const res = await this.patientWalletService.debitForPaymentInTx(tx, {
          tenantId: input.tenantId,
          patientId: input.patientId,
          amount: r.paidAmount ?? 0,
          branchId: input.branchId,
          orderId: input.orderId,
          paymentDetailsId: null,
          actorId: input.actorId,
          reference: r.reference ?? null,
          comment: r.notes ?? null,
        });
        if (res && input.collector) input.collector.push(res);
      }
    }
  }

  /**
   * When `orderId` is a CHILD sub-order of a combined order, re-aggregate its
   * PARENT's billing/payment/refund status so the parent stays consistent after
   * a write to one sub-order (cancel / refund / receive-payment / update). A
   * no-op for STANDALONE / PARENT orders. Call it inside the same transaction,
   * right after the child's own status recompute.
   * @param tx active tenant-scoped transaction client
   * @param tenantId tenant scope
   * @param orderId the order just written (may or may not be a child)
   */
  private async syncParentAggregateInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const row = await tx.order.findFirst({
      where: { id: orderId, tenantId },
      select: { parentOrderId: true },
    });
    if (row?.parentOrderId) {
      await recomputeParentAggregateInTx(tx, tenantId, row.parentOrderId);
    }
  }

  /**
   * True when an order at `status` is a confirmed diagnostic order — the point at
   * which its accession samples are generated (PDF: samples enter accession once
   * an order is placed). Only `ORDER` qualifies: an `APPOINTMENT` does NOT enter
   * accession on creation — it does so only when the patient is checked in (the
   * Check-In action, handled explicitly via `dto.checkIn` in `update()`). Never
   * DRAFT/QUOTE/CANCELLED, and only when the diagnostics section is present.
   */
  private shouldGenerateSamples(
    status: OrderStatus | undefined,
    hasDiagnostics: boolean,
  ): boolean {
    return hasDiagnostics && status === OrderStatus.ORDER;
  }

  /**
   * True when any of the order's items is a radiology test/panel — the signal
   * that a confirmed order should spawn RadiologyStudy worklist rows (the
   * radiology pipeline, which skips accession/specimen collection).
   */
  private hasRadiologyItems(
    items?: Array<{
      branchRadiologyTestId?: string;
      branchRadiologyPanelId?: string;
    }>,
  ): boolean {
    return (items ?? []).some(
      (i) =>
        Boolean(i.branchRadiologyTestId) || Boolean(i.branchRadiologyPanelId),
    );
  }

  /**
   * Resolve the home-visit slot reservation implied by an order's diagnostics
   * section, or null when it is not a capacity-consuming home-visit booking.
   * A booking consumes a phlebotomist slot when the order is a **confirmed**
   * booking (status `APPOINTMENT` or `ORDER` — never `DRAFT`/`QUOTE`/`CANCELLED`),
   * the diagnostics section is a home visit with a phlebotomist, a visit time is
   * present, and the order is branch-scoped. This matches the set of visits the
   * derived occupancy counts (`visitTimesInRange`) so the persisted counter, the
   * picker's availability, and `reconcile` all agree. The reservation time mirrors
   * the occupancy derivation: `collectionAt ?? appointmentAt`.
   */
  private homeVisitReservation(
    status: OrderStatus | undefined,
    branchId: string | null,
    d:
      | {
          isHomeVisit?: boolean | null;
          phlebotomistId?: string | null;
          collectionAt?: Date | string | null;
          appointmentAt?: Date | string | null;
        }
      | null
      | undefined,
  ): { branchId: string; phlebotomistId: string; at: Date } | null {
    if (status !== OrderStatus.APPOINTMENT && status !== OrderStatus.ORDER) {
      return null;
    }
    if (!branchId || !d?.isHomeVisit || !d.phlebotomistId) return null;
    const when = d.collectionAt ?? d.appointmentAt;
    if (!when) return null;
    return { branchId, phlebotomistId: d.phlebotomistId, at: new Date(when) };
  }

  /**
   * Create an order with everything the frontend submits (items, sections,
   * payments). All refs are validated first; the graph is then created in one
   * transaction. `tenantId`/`branchId` come from context; `orderCode` is
   * system-generated.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile; may be null)
   * @param personId acting person id (from JWT) — recorded on the linked appointment
   * @param dto validated payload
   * @returns the fully-composed created order
   * @throws OrderPatientNotFoundException, reference-validation 422s, OrderCodeConflictException
   */
  async create(
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    dto: CreateOrderDto,
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderWithRelations> {
    // Duplicate-submission guard: a repeat of a submission that already created
    // an order (same `idempotencyKey`) gets that order back — before any
    // validation, since the first order may itself have changed what the gates
    // see (credit used, dues settled). Nothing is written, no event is re-sent.
    const replay = await this.findIdempotentReplay(
      tenantId,
      branchId,
      dto.patientId,
      dto.idempotencyKey,
    );
    if (replay) return replay;

    const patientGender = await this.assertPatient(tenantId, dto.patientId);
    this.assertPregnancyAllowed(dto.isPregnant, dto.patientId, patientGender);
    await this.assertItems(tenantId, dto.items);
    // Lab test Age Restriction — every saved order except a quotation (a quote
    // is checked when it is converted into an order).
    if ((dto.status ?? OrderStatus.DRAFT) !== OrderStatus.QUOTE) {
      await this.assertAgeRestrictions(
        tenantId,
        dto.patientId,
        dto.items ?? [],
        dto.orderDate,
      );
    }
    await this.assertReferrals(tenantId, dto);
    // Referral Panel Settings credit gate (Section 4): block a NEW finalized
    // order when a linked referral (B2B panel / doctor / internal / external) on
    // a Cash/Postpaid setting has hit its Credit Limit or Credit Allowed Days.
    // Only bites for status = ORDER; DRAFT/QUOTE/APPOINTMENT are exempt.
    if (dto.status === OrderStatus.ORDER) {
      await this.referralCredit.assertOrderCreationAllowed(tenantId, {
        referredByDoctorId: dto.referredByDoctorId,
        referralPanelId: dto.referralPanelId,
        internalReferralId: dto.internalReferralId,
        externalReferralId: dto.externalReferralId,
      });
      // Inventory consumption gate: when a lab test is mapped to a proforma (at
      // this branch) with insufficient stock, fail BEFORE the order is created so
      // nothing is half-committed. The authoritative deduction happens AFTER
      // creation (see below) and re-checks stock atomically. No-op unless the
      // inventory integration is configured and a mapping applies.
      const stock = await this.inventoryConsumption?.validateForOrder(
        tenantId,
        branchId,
        dto.items ?? [],
      );
      if (stock && !stock.ok) {
        throw new OrderInventoryStockException(stock.shortages);
      }
    }
    if (dto.diagnostics) {
      await this.assertDiagnostics(tenantId, dto.diagnostics);
    }
    if (dto.opd) {
      await this.assertOpd(tenantId, dto.opd);
    }
    if (dto.radiology) {
      await this.assertRadiology(tenantId, dto.radiology);
    }
    this.assertAppointmentSection(dto.status, dto);
    this.assertFinalizedOrder({
      status: dto.status,
      itemCount: dto.items?.length ?? 0,
      diagnostics: dto.diagnostics
        ? {
            isHomeVisit: dto.diagnostics.isHomeVisit ?? false,
            phlebotomistId: dto.diagnostics.phlebotomistId ?? null,
            collectionAt: dto.diagnostics.collectionAt
              ? new Date(dto.diagnostics.collectionAt)
              : null,
          }
        : null,
    });

    // When saving as APPOINTMENT, the order's appointment date/type are derived
    // from whichever service section is scheduled (Diagnostic / OPD / Radiology).
    const { appointmentAt, appointmentType } = this.resolveAppointment(dto);

    // Derive the stored payment status from the inline payment ledger (if any).
    const payNet = roundToTwoDecimalPlaces(
      (dto.payments ?? []).reduce((s, p) => s + (p.netAmount ?? 0), 0),
    );
    const payPaid = roundToTwoDecimalPlaces(
      (dto.payments ?? []).reduce((s, p) => s + (p.paidAmount ?? 0), 0),
    );
    // The total paid can never exceed the amount owed (`netAmount`, which the
    // caller sets to the payable). Blocks overpayment across every workflow
    // (ORDER / APPOINTMENT / QUOTE / DRAFT) since all route through create().
    if (payPaid > payNet) {
      throw new PaymentOverpaymentException(payNet, payPaid);
    }
    // A quotation is an estimate, not a bill: it takes no money (collected on the
    // order after conversion instead).
    assertQuoteTakesNoNewMoney(dto.status, payPaid);
    // An order billed to a Credit panel takes no ordinary payment: the panel pays through its invoice.
    if (payPaid > 0 && dto.status === OrderStatus.ORDER) {
      await this.assertNoCreditPanelPayment(
        tenantId,
        dto.referralPanelId,
        null,
      );
    }
    // Generate Bill = No: the order records no money (the FE also disables the
    // whole Payment Details section). Reject any positive paid amount as defence
    // in depth.
    if (dto.isBillGenerated === false && payPaid > 0) {
      throw new PaymentWithoutBillGeneratedException(payPaid);
    }
    // Generate Bill = No ⇒ the order is "completed" with nothing owed: its ledger
    // is zeroed (payable/net/paid = 0 → no dues) and its payment status is forced
    // to PAID (settled). The billing rules + previous-dues settlement below are all
    // skipped for it.
    const billNotGenerated = !resolveBillGenerated(
      dto.status,
      dto.isBillGenerated,
    );
    // Appointment payments are DRAFTS: an appointment is a booking, not a bill,
    // so the amount entered at creation is remembered (persisted in
    // `draftPaidAmount`) but NOT collected (`paidAmount` stays 0) until the
    // appointment is checked in. So the order reads as unpaid now and the draft
    // is committed to a real payment on Check-In. Skipped when no bill is
    // generated (nothing to defer).
    const deferAppointmentPayment =
      dto.status === OrderStatus.APPOINTMENT && !billNotGenerated;
    const paymentStatus = billNotGenerated
      ? PaymentStatus.PAID
      : derivePaymentStatus(payNet, deferAppointmentPayment ? 0 : payPaid);

    // Emergency Pricing (Registration Settings): decided server-side now and
    // stamped on the order; lab-test lines bill at their Emergency Price when it
    // applies. Quotations are never emergency-priced.
    const isEmergencyPricing = await this.resolveEmergencyPricingNow(
      tenantId,
      branchId,
      dto.status ?? OrderStatus.DRAFT,
    );
    this.assertEmergencyPricingExpectation(
      dto.emergencyPricing,
      isEmergencyPricing,
    );
    // Snapshot each item's list unit price from its branch lab test/panel row so
    // the order's prices are stable even if the list is later re-priced (§B5).
    // Loaded before the billing rules so the discount/TDS checks (and the
    // partial-billing-of-discounted rule) can compute amounts from the
    // authoritative server-side prices rather than trusting the client.
    const itemPrices = await this.loadItemUnitPrices(
      tenantId,
      branchId,
      dto.items ?? [],
      isEmergencyPricing,
    );
    const itemSnapshots = await this.loadCatalogSnapshots(
      tenantId,
      branchId,
      dto.items ?? [],
    );

    // B2B orders bypass ONLY the branch Previous-Dues + Partial-Billing rules:
    // when a referral panel is attached the order follows that panel's own credit/
    // wallet terms (enforced separately below via `referralCredit`), so the retail
    // previous-dues / partial-billing gates must not block it. Discounts, TDS and
    // everything else stay enforced. (The appointment "Check-in for paid only" gate
    // also skips a panel order, in update().) The frontend applies the same narrow
    // bypass on the Create screen.
    const isB2bOrder = Boolean(dto.referralPanelId);
    // Fetch the branch's Registration settings once (only when finalizing a real
    // order at a branch) and share it across every rule below.
    const needsBillingRules =
      dto.status === OrderStatus.ORDER && Boolean(branchId);
    const settings =
      needsBillingRules && branchId
        ? await this.registrationSettingsService.getForBranch(
            tenantId,
            branchId,
          )
        : null;
    const hasDiscount = this.orderHasDiscount(dto.items ?? [], dto.payments);

    // Enforce the branch billing rules (Registration Settings → Charges &
    // Deductions). Only bite when finalizing a real order (`status = ORDER`) at a
    // branch; DRAFT/QUOTE/APPOINTMENT are exempt. Also skipped entirely when no
    // bill is generated — there is nothing to bill, so the gates must not block it.
    if (!billNotGenerated) {
      // Previous-Dues + Partial-Billing — skipped for B2B orders (`isB2bOrder`),
      // whose credit terms are governed by the referral panel instead.
      if (!isB2bOrder) {
        await this.assertBillingRules({
          tenantId,
          branchId,
          status: dto.status,
          patientId: dto.patientId,
          payments: dto.payments,
          previousDuesCleared: dto.previousDuesCleared ?? 0,
          settings,
          hasDiscount,
        });
      }

      // TDS & Discount rules (allow-flags, discount mode, and min/max percentages)
      // against the server-side item prices — enforced for B2B orders too.
      this.assertDiscountAndTdsRules({
        status: dto.status,
        branchId,
        settings,
        items: dto.items ?? [],
        payments: dto.payments,
        itemPrices,
      });
    }

    // Appointment check-in payment gating is deliberately NOT applied here.
    // Creating an APPOINTMENT must never be blocked by payment status — the
    // "check-in for paid only" rule (Registration Settings → Appointment) is
    // about the *check-in* moment, so it is enforced in `update()` on the
    // Check-In action (`dto.checkIn`) instead. See the gate there.

    // Resolve the branch's external Order/Quote id configuration (Registration
    // Settings). A quote (status QUOTE) uses the QUOTATION format + its own
    // counter; everything else uses the ORDER format. When the format is NONE
    // the operator must type the id manually (required on a finalized
    // ORDER/QUOTE, unique per branch); otherwise it is auto-generated inside the
    // transaction below. Only meaningful when the order is branch-scoped.
    const isQuote = dto.status === OrderStatus.QUOTE;
    const externalIdPurpose = isQuote
      ? ExternalIdPurpose.QUOTATION
      : ExternalIdPurpose.ORDER;
    const externalIdFormat = branchId
      ? await this.externalIdService.getConfiguredFormat(
          tenantId,
          branchId,
          externalIdPurpose,
        )
      : ExternalIdFormat.NONE;
    const externalIdIsManual = externalIdFormat === ExternalIdFormat.NONE;
    // A manual external Order/Quote id is optional: the internal `orderCode` is
    // always generated below, independent of the external id. When a value is
    // supplied (NONE format) it is kept and uniqueness-checked; otherwise the
    // external id is simply left null.
    const manualExternalId = dto.externalOrderId?.trim() || null;

    // Tenant timezone drives the order-date classification (CURRENT / BACKTRACKED
    // / ADVANCE_DATED): "today" is the business's local day, not the server UTC day.
    const { timezone } = await this.tenantService.getLocale(tenantId);

    // Collects WALLET inline-payment debits so the patient can be messaged after
    // the order's transaction commits (amount used + remaining balance).
    const walletDebits: { amount: number; remaining: number }[] = [];
    let createdId: string;
    try {
      createdId = await this.prisma.withTenant(tenantId, async (tx) => {
        // ── Combined (diagnostic + radiology) order → parent + two children ──
        // A registration carrying BOTH lab/direct items and radiology items is
        // stored as a PARENT order (identity + main orderCode, no items/payments)
        // plus two CHILD sub-orders (one DIAGNOSTICS, one RADIOLOGY), each with
        // its own items, section, split payments, and samples/studies. The money
        // entered once at the order level is split proportionally across the two
        // children (see suborder-split). Single-section orders fall through to the
        // STANDALONE path below, unchanged.
        const itemSection = (i: OrderItemDto): OrderSection =>
          i.branchRadiologyTestId || i.branchRadiologyPanelId
            ? OrderSection.RADIOLOGY
            : OrderSection.DIAGNOSTICS;
        const resolveUnitPrice = (i: OrderItemDto): number =>
          i.direct
            ? (i.unitPrice ?? 0)
            : (itemPrices.get(
                i.branchLabTestId ??
                  i.branchLabPanelId ??
                  i.branchRadiologyTestId ??
                  i.branchRadiologyPanelId ??
                  '',
              ) ?? 0);
        const allItems = dto.items ?? [];
        const hasLabPart = allItems.some(
          (i) => itemSection(i) === OrderSection.DIAGNOSTICS,
        );
        const hasRadPart = allItems.some(
          (i) => itemSection(i) === OrderSection.RADIOLOGY,
        );
        if (hasLabPart && hasRadPart) {
          return await this.createCombinedInTx(tx, {
            tenantId,
            branchId,
            personId,
            dto,
            itemPrices,
            timezone,
            appointmentAt,
            appointmentType,
            paymentStatus,
            billNotGenerated,
            externalIdIsManual,
            manualExternalId,
            externalIdPurpose,
            externalIdFormat,
            itemSection,
            resolveUnitPrice,
          });
        }

        // A diagnostic order is a bill — bump the per-tenant diagnostic bill
        // counter alongside the order counter so it gets a `DIG-001…` bill id.
        const isDiagnosticBill = Boolean(dto.diagnostics);
        const tenant = await tx.tenant.update({
          where: { id: tenantId },
          data: {
            orderCounter: { increment: 1 },
            ...(isDiagnosticBill
              ? { diagnosticBillCounter: { increment: 1 } }
              : {}),
          },
          select: { orderCounter: true, diagnosticBillCounter: true },
        });
        const orderCode = `ORD-${String(tenant.orderCounter).padStart(5, '0')}`;
        const billId = isDiagnosticBill
          ? `DIG-${String(tenant.diagnosticBillCounter).padStart(3, '0')}`
          : null;
        // Resolve the external Order/Quote id: auto-generate from the branch's
        // configured format (bumping its per-branch counter atomically here), or
        // take the operator's manual value (NONE) after a per-branch uniqueness
        // check. Null when there is no branch or a DRAFT with no manual value.
        let externalOrderId: string | null = null;
        if (branchId) {
          if (externalIdIsManual) {
            externalOrderId = manualExternalId;
            if (externalOrderId) {
              const dup = await tx.order.findFirst({
                where: { branchId, externalOrderId, deletedAt: null },
                select: { id: true },
              });
              if (dup) {
                throw new DuplicateExternalOrderIdException(externalOrderId);
              }
            }
          } else {
            const branchRow = await tx.branch.findUnique({
              where: { id: branchId },
              select: { shortName: true },
            });
            externalOrderId = await this.externalIdService.generateInTx(
              tx,
              tenantId,
              branchId,
              externalIdPurpose,
              externalIdFormat,
              branchRow?.shortName ?? '',
            );
          }
        }
        // For an APPOINTMENT order, create the linked lifecycle appointment
        // (initial status NEW) in the same transaction and attach it via FK.
        const appointmentId =
          dto.status === OrderStatus.APPOINTMENT && appointmentType
            ? await this.appointmentService.createInTx(
                tx,
                tenantId,
                branchId,
                personId,
                { appointmentType },
              )
            : null;
        const order = await tx.order.create({
          data: {
            tenantId,
            branchId,
            orderCode,
            billId,
            externalOrderId,
            appointmentId,
            paymentStatus,
            // Unique per tenant: a concurrent repeat of this submission fails
            // here (P2002) once this transaction commits — see the catch below.
            idempotencyKey: dto.idempotencyKey ?? null,
            createdBy: personId,
            updatedBy: personId,
            status: dto.status ?? OrderStatus.DRAFT,
            orderDate: new Date(dto.orderDate),
            orderDateType: classifyOrderDate(dto.orderDate, timezone),
            orderType: dto.orderType,
            billingType: dto.billingType,
            isUrgentBill: dto.isUrgentBill ?? false,
            isEmergencyPricing,
            isBillGenerated: dto.isBillGenerated ?? true,
            isPregnant: dto.isPregnant ?? false,
            orderNotes: dto.orderNotes ?? null,
            orderTime: dto.orderTime ?? null,
            billingDetails:
              (dto.billingDetails as Prisma.InputJsonValue) ?? Prisma.JsonNull,
            quotationStatus:
              dto.quotationStatus ??
              (dto.status === OrderStatus.QUOTE ? QuotationStatus.DRAFT : null),
            quotationValidTill: dto.quotationValidTill
              ? new Date(dto.quotationValidTill)
              : null,
            // Link back to the source quote when this order is a conversion
            // (only kept for real conversions — see the CONVERTED flip below).
            sourceQuotationId:
              dto.sourceQuotationId && dto.status !== OrderStatus.QUOTE
                ? dto.sourceQuotationId
                : null,
            patientId: dto.patientId,
            appointmentAt,
            appointmentType,
            referredByDoctorId: dto.referredByDoctorId ?? null,
            referralPanelId: dto.referralPanelId ?? null,
            b2bClient: dto.b2bClient ?? null,
            internalReferralId: dto.internalReferralId ?? null,
            externalReferralId: dto.externalReferralId ?? null,
            branchLabTestListId: dto.branchLabTestListId ?? null,
            branchLabPanelListId: dto.branchLabPanelListId ?? null,
            ptCategoryId: dto.ptCategoryId ?? null,
            branchRadiologyTestListId: dto.branchRadiologyTestListId ?? null,
            branchRadiologyPanelListId: dto.branchRadiologyPanelListId ?? null,
          },
        });
        // Order-level barcode — a separate entity from sample barcodes (own
        // per-branch counter/format; numbers may coincide with samples'). Reuses
        // BarcodeService's Code39/JSBarcode rendering + S3 upload. Runs in-tx so a
        // storage failure rolls the whole order create back (never a half-written
        // order). Requires a branch (the counter is branch-level) — branchless
        // drafts skip it.
        if (branchId) {
          const barcodeValue =
            await this.barcodeService.allocateOrderNumberInTx(
              tx,
              tenantId,
              branchId,
            );
          const barcodeImageUrl = await this.barcodeService.generateAndUpload(
            barcodeValue,
            tenantId,
          );
          await tx.order.update({
            where: { id: order.id },
            data: {
              orderIdBarcode: barcodeValue,
              orderIdQrCode: barcodeImageUrl,
            },
          });
        }
        // Quotation → order conversion: when this order was created from a quote
        // and is a real conversion (any status other than QUOTE), flip the source
        // quote to CONVERTED in the SAME transaction. Any failure above rolls this
        // back too, so a failed create never marks a quote converted. The quote
        // keeps status = QUOTE (so it stays on the Quotations screen) — only its
        // quotationStatus changes.
        if (dto.sourceQuotationId && dto.status !== OrderStatus.QUOTE) {
          await this.markSourceQuotationConvertedInTx(
            tx,
            tenantId,
            dto.sourceQuotationId,
            personId,
          );
        }
        // Seed the create-form's single `orderNotes` string as the first entry
        // of the Order Notes history so the Order Overview tab shows it alongside
        // any notes added later (append-only — see OrderNote / createNote).
        if (dto.orderNotes && personId) {
          await tx.orderNote.create({
            data: {
              tenantId,
              branchId,
              orderId: order.id,
              category: 'ORDER',
              body: dto.orderNotes,
              createdBy: personId,
            },
          });
        }
        if (dto.items?.length) {
          await tx.orderItem.createMany({
            data: dto.items.map((i) => ({
              tenantId,
              branchId,
              orderId: order.id,
              branchLabTestId: i.branchLabTestId ?? null,
              branchLabPanelId: i.branchLabPanelId ?? null,
              branchRadiologyTestId: i.branchRadiologyTestId ?? null,
              branchRadiologyPanelId: i.branchRadiologyPanelId ?? null,
              direct: i.direct ?? null,
              // Partial panel selection (empty = all members; always empty on a
              // test/direct line). Only the listed members flow into accession/
              // technician downstream — the panel price is unaffected.
              selectedMemberBranchLabTestIds: i.branchLabPanelId
                ? (i.selectedMemberBranchLabTestIds ?? [])
                : [],
              unitPrice: i.direct
                ? (i.unitPrice ?? 0)
                : (itemPrices.get(
                    i.branchLabTestId ??
                      i.branchLabPanelId ??
                      i.branchRadiologyTestId ??
                      i.branchRadiologyPanelId ??
                      '',
                  ) ?? 0),
              catalogSnapshot: this.snapshotJson(
                itemSnapshots.get(
                  i.branchLabTestId ?? i.branchLabPanelId ?? '',
                ),
              ),
              ...lineDiscountFields(i, !billNotGenerated),
              outsourceCenterId: i.outsourceCenterId ?? null,
            })),
          });
        }
        if (dto.diagnostics) {
          await tx.orderDiagnostics.create({
            data: this.diagnosticsData(
              dto.diagnostics,
              tenantId,
              branchId,
              order.id,
            ),
          });
          // Persist any prescription / diagnostic files uploaded during order
          // creation as the patient's own documents, so they surface in the
          // Documents section of the patient page. Same transaction — a failure
          // here rolls the whole order create back (rule #3: wired via DI).
          const attachments = dto.diagnostics.prescriptionAttachments ?? [];
          if (attachments.length) {
            await this.patientService.createPatientDocumentsInTx(tx, {
              tenantId,
              branchId,
              patientId: dto.patientId,
              actorId: personId,
              docs: attachments.map((a) => ({
                name: a.name,
                documentUrl: a.url,
              })),
            });
          }
        }
        if (dto.opd) {
          await tx.orderOpd.create({
            data: this.opdData(dto.opd, tenantId, branchId, order.id),
          });
        }
        if (dto.radiology) {
          await tx.orderRadiology.create({
            data: this.radiologyData(
              dto.radiology,
              tenantId,
              branchId,
              order.id,
            ),
          });
        }
        // Persist radiology prescription files as the patient's documents —
        // identical to the diagnostics section above, so they surface in the
        // patient page's Documents panel. Kept OUTSIDE the `dto.radiology` block:
        // the radiology section requires a radiologist, but a prescription can be
        // attached to a radiology order that has only items and no radiologist.
        const radAttachments = dto.radiologyPrescriptionAttachments ?? [];
        if (radAttachments.length) {
          await this.patientService.createPatientDocumentsInTx(tx, {
            tenantId,
            branchId,
            patientId: dto.patientId,
            actorId: personId,
            docs: radAttachments.map((a) => ({
              name: a.name,
              documentUrl: a.url,
            })),
          });
        }
        if (dto.payments?.length) {
          await tx.paymentDetails.createMany({
            data: dto.payments.map((p) => ({
              tenantId,
              branchId,
              orderId: order.id,
              ...p,
              // A new order always gets its own payment rows: `OrderPaymentDto.id`
              // is "ignored on create", and a client-supplied id (e.g. the source
              // quote's payment id carried over on Convert to Order) would collide
              // with the existing row's primary key.
              id: undefined,
              // Generate Bill = No ⇒ zero every money field except the gross
              // `totalAmount` (kept for visibility): payable/net/paid = 0 so the
              // order carries no due and reads as settled.
              ...(billNotGenerated
                ? {
                    orderDiscount: 0,
                    orderDiscountMode: null,
                    orderDiscountValue: null,
                    netDiscount: 0,
                    netAmount: 0,
                    payableAmount: 0,
                    paidAmount: 0,
                    remainingBalance: 0,
                    tdsDeduction: 0,
                  }
                : {}),
              // Appointment draft: keep the bill (net/payable) but collect
              // nothing — move the entered amount into `draftPaidAmount` and
              // leave `paidAmount` 0 (committed to a real payment on Check-In).
              ...(deferAppointmentPayment
                ? {
                    draftPaidAmount: roundToTwoDecimalPlaces(p.paidAmount ?? 0),
                    paidAmount: 0,
                    remainingBalance: roundToTwoDecimalPlaces(
                      p.payableAmount ?? 0,
                    ),
                  }
                : {}),
              paymentDate: p.paymentDate ? new Date(p.paymentDate) : null,
              // What this payment was collected FOR (patient transaction page):
              // an APPOINTMENT booking, else a normal lab ORDER. A later
              // Make-Payment against the same order is stamped BILL instead (see
              // PaymentDetailsService.create).
              transactionType:
                dto.status === OrderStatus.APPOINTMENT
                  ? TransactionType.APPOINTMENT
                  : TransactionType.ORDER,
              // Who actually collected/recorded this payment — the logged-in
              // actor, never client-submitted (no `collectedBy` field exists on
              // `OrderPaymentDto`).
              collectedBy: personId,
            })),
          });
          // WALLET inline payments: debit the patient's wallet in this same tx so
          // an overdraw rolls the whole order back. Skipped when nothing is
          // actually collected (no bill generated, or an appointment draft).
          await this.debitWalletInlinePaymentsInTx(tx, {
            tenantId,
            patientId: dto.patientId,
            branchId,
            orderId: order.id,
            actorId: personId,
            skip: billNotGenerated || deferAppointmentPayment,
            rows: dto.payments,
            collector: walletDebits,
          });
        }
        // Cross-order settlement: an order created directly as ORDER is entering
        // the ORDER state now, so apply any amount collected toward previous dues
        // across the patient's outstanding orders (oldest first) in this same tx.
        // Skipped when no bill is generated (nothing is collected).
        if (
          dto.status === OrderStatus.ORDER &&
          branchId &&
          !billNotGenerated &&
          (dto.previousDuesCleared ?? 0) > 0
        ) {
          await this.settlePreviousDuesInTx(
            tx,
            tenantId,
            dto.patientId,
            dto.previousDuesCleared ?? 0,
            order.id,
            orderCode,
            this.settlementPaymentMode(dto.payments),
            new Date(dto.orderDate),
            personId,
            branchId,
          );
        }
        // Reserve the phlebotomist slot for a home-visit appointment (atomic
        // capacity gate). Throws SlotFull/DailyCapReached/SlotUnavailable/
        // ScheduleForStaffNotFound, rolling the whole order back.
        const reservation = this.homeVisitReservation(
          dto.status,
          branchId,
          dto.diagnostics,
        );
        if (reservation) {
          await this.slotReservation.reserveInTx(
            tx,
            tenantId,
            reservation.branchId,
            reservation.phlebotomistId,
            reservation.at,
          );
        }
        // A confirmed diagnostic order enters accession: generate its samples
        // (status NEW) from the ordered items. Idempotent per order.
        if (this.shouldGenerateSamples(dto.status, Boolean(dto.diagnostics))) {
          await this.orderSamples.generateForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            order.id,
          );
        }
        // A confirmed order with radiology items enters the radiology worklist
        // (parallel to accession, but SKIPPING specimen collection): generate its
        // RadiologyStudy rows (status NEW). Idempotent per order.
        if (
          this.hasRadiologyItems(dto.items) &&
          (dto.status === OrderStatus.ORDER ||
            dto.status === OrderStatus.APPOINTMENT)
        ) {
          await this.radiologyStudies?.generateStudiesForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            order.id,
          );
        }
        // Create the home-visit Collection Schedule record for a confirmed
        // home-visit order (idempotent + internally guarded on isHomeVisit /
        // phlebotomist / time / status).
        await this.homeVisitCollections.createForOrderInTx(
          tx,
          tenantId,
          branchId,
          personId,
          order.id,
        );
        // Billing Status (list badge + filter) off the final items + ledger.
        await recomputeBillStatusInTx(tx, tenantId, order.id);
        // Order Audit Trail: the first entry, everything the order starts with.
        await this.orderAuditTrail?.recordDiffInTx(tx, {
          tenantId,
          actor: auditActor ?? { personId, branchId },
          orderId: order.id,
          before: null,
          event: 'ORDER_CREATED',
        });
        return order.id;
      });
    } catch (e) {
      // Lost the race to a concurrent repeat of this same submission: the other
      // request's order committed first (this transaction waited on the unique
      // index, then rolled back entirely). Answer with that order.
      if (dto.idempotencyKey && this.isIdempotencyKeyConflict(e)) {
        const winner = await this.findIdempotentReplay(
          tenantId,
          branchId,
          dto.patientId,
          dto.idempotencyKey,
        );
        if (winner) return winner;
      }
      this.rethrowConflict(e, dto.sourceQuotationId);
      throw e;
    }
    const created = await this.findById(createdId, tenantId);

    // Inventory consumption: for a finalized ORDER, deduct the proforma-mapped
    // products and record the linked inventory sale. The inventory call is atomic
    // and idempotent (keyed on this order's id), so a failure deducts nothing —
    // we then roll the order back (compensation) and surface a clear error, so the
    // order + inventory never end up inconsistent. Skipped for DRAFT/QUOTE/
    // APPOINTMENT and when nothing is mapped / the integration is off.
    if (dto.status === OrderStatus.ORDER && this.inventoryConsumption) {
      try {
        await this.inventoryConsumption.consumeForOrder(tenantId, branchId, {
          id: created.id,
          orderCode: created.orderCode,
          patientId: created.patientId,
          orderDate: created.orderDate ?? null,
          items: created.items,
        });
      } catch (err) {
        await this.rollbackOrderAfterConsumeFailure(tenantId, created.id);
        if (err instanceof OrderInventoryStockException) throw err;
        const message =
          err instanceof InventoryUpstreamError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        throw new OrderInventoryConsumeFailedException(message);
      }
    }

    // Fire-and-forget: notify the patient (email + in-app) that the order was
    // created. Handled by ClinicalEventListener; never blocks order creation.
    void this.eventEmitter.emitAsync('order.created', {
      tenantId,
      branchId,
      orderId: created.id,
      patientId: created.patientId,
      orderCode: created.orderCode,
    });
    // Wallet-specific message for a WALLET inline payment — the total used + the
    // final remaining balance, after the order's transaction committed.
    if (walletDebits.length) {
      void this.eventEmitter.emitAsync('wallet.deducted', {
        tenantId,
        branchId,
        patientId: created.patientId,
        orderId: created.id,
        amount: walletDebits.reduce((s, d) => s + d.amount, 0),
        remainingBalance: walletDebits[walletDebits.length - 1]!.remaining,
      });
    }
    // A real order (status ORDER) completes a patient who is still a DRAFT (decided 2026-12-02):
    // she now gets her portal login. Never throws and never blocks the order.
    if (dto.status === OrderStatus.ORDER) {
      await this.patientService.completeDraft(tenantId, created.patientId, {
        branchId,
        actorId: personId,
      });
    }
    return created;
  }

  /**
   * Compensating rollback when inventory consumption fails AFTER an order was
   * committed: soft-delete the order + its accession samples and mark it
   * CANCELLED, so no half-consumed order lingers. This is a system rollback (not a
   * user cancellation), so it deliberately bypasses the cancellation business
   * guards. Best-effort — a failure here is logged, never masking the original
   * consume error.
   */
  private async rollbackOrderAfterConsumeFailure(
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    try {
      const now = new Date();
      await this.prisma.withTenant(tenantId, async (tx) => {
        await tx.orderSample.updateMany({
          where: { orderId, tenantId, deletedAt: null },
          data: { deletedAt: now },
        });
        await tx.order.update({
          where: { id: orderId },
          data: { status: OrderStatus.CANCELLED, deletedAt: now },
        });
      });
    } catch (rollbackErr) {
      this.logger.error(
        `Failed to roll back order ${orderId} after inventory consume failure: ${String(
          rollbackErr,
        )}`,
      );
    }
  }

  /**
   * Create a COMBINED (diagnostic + radiology) order as a PARENT order plus two
   * CHILD sub-orders, inside the caller's transaction. The parent holds the
   * patient/referral identity and the main `orderCode`; each child holds its
   * own section's items, section row, split payments, samples/studies and (for
   * an APPOINTMENT) its own lifecycle appointment. The order-level money is
   * split proportionally across the two children (see
   * {@link splitPaymentsBySection}); the parent's billing figures are the
   * aggregate of its children ({@link recomputeParentAggregateInTx}).
   *
   * All pre-transaction context (validated amounts, resolved external-id config,
   * item prices, derived appointment) is passed in so this mirrors the
   * standalone create path exactly — it is only reached when the order genuinely
   * spans both sections.
   *
   * @returns the created PARENT order id
   */
  private async createCombinedInTx(
    tx: Prisma.TransactionClient,
    ctx: {
      tenantId: string;
      branchId: string | null;
      personId: string | null;
      dto: CreateOrderDto;
      itemPrices: Map<string, number>;
      timezone: string;
      appointmentAt: Date | null;
      appointmentType: AppointmentType | null;
      paymentStatus: PaymentStatus;
      billNotGenerated: boolean;
      externalIdIsManual: boolean;
      manualExternalId: string | null;
      externalIdPurpose: ExternalIdPurpose;
      externalIdFormat: ExternalIdFormat;
      itemSection: (i: OrderItemDto) => OrderSection;
      resolveUnitPrice: (i: OrderItemDto) => number;
    },
  ): Promise<string> {
    const {
      tenantId,
      branchId,
      personId,
      dto,
      timezone,
      appointmentAt,
      appointmentType,
      paymentStatus,
      billNotGenerated,
      externalIdIsManual,
      manualExternalId,
      externalIdPurpose,
      externalIdFormat,
      itemSection,
      resolveUnitPrice,
    } = ctx;
    const allItems = dto.items ?? [];

    // Parent code (bumps the order counter once); a diagnostic child also gets a
    // DIG bill id (bumps the diagnostic bill counter).
    const isDiagnosticBill = Boolean(dto.diagnostics);
    const tenant = await tx.tenant.update({
      where: { id: tenantId },
      data: {
        orderCounter: { increment: 1 },
        ...(isDiagnosticBill
          ? { diagnosticBillCounter: { increment: 1 } }
          : {}),
      },
      select: { orderCounter: true, diagnosticBillCounter: true },
    });
    const parentCode = `ORD-${String(tenant.orderCounter).padStart(5, '0')}`;
    const diagBillId = isDiagnosticBill
      ? `DIG-${String(tenant.diagnosticBillCounter).padStart(3, '0')}`
      : null;

    // External Order/Quote id — resolved on the PARENT only (the user-facing id
    // of the combined order); children carry none. Mirrors the standalone path.
    let externalOrderId: string | null = null;
    if (branchId) {
      if (externalIdIsManual) {
        externalOrderId = manualExternalId;
        if (externalOrderId) {
          const dup = await tx.order.findFirst({
            where: { branchId, externalOrderId, deletedAt: null },
            select: { id: true },
          });
          if (dup) {
            throw new DuplicateExternalOrderIdException(externalOrderId);
          }
        }
      } else {
        const branchRow = await tx.branch.findUnique({
          where: { id: branchId },
          select: { shortName: true },
        });
        externalOrderId = await this.externalIdService.generateInTx(
          tx,
          tenantId,
          branchId,
          externalIdPurpose,
          externalIdFormat,
          branchRow?.shortName ?? '',
        );
      }
    }

    // Fields shared by the parent and both children.
    const commonOrderData = {
      tenantId,
      branchId,
      patientId: dto.patientId,
      status: dto.status ?? OrderStatus.DRAFT,
      orderDate: new Date(dto.orderDate),
      orderDateType: classifyOrderDate(dto.orderDate, timezone),
      orderType: dto.orderType,
      billingType: dto.billingType,
      isUrgentBill: dto.isUrgentBill ?? false,
      isBillGenerated: dto.isBillGenerated ?? true,
      orderNotes: dto.orderNotes ?? null,
      orderTime: dto.orderTime ?? null,
      billingDetails:
        (dto.billingDetails as Prisma.InputJsonValue) ?? Prisma.JsonNull,
      referredByDoctorId: dto.referredByDoctorId ?? null,
      referralPanelId: dto.referralPanelId ?? null,
      b2bClient: dto.b2bClient ?? null,
      internalReferralId: dto.internalReferralId ?? null,
      externalReferralId: dto.externalReferralId ?? null,
      branchLabTestListId: dto.branchLabTestListId ?? null,
      branchLabPanelListId: dto.branchLabPanelListId ?? null,
      branchRadiologyTestListId: dto.branchRadiologyTestListId ?? null,
      branchRadiologyPanelListId: dto.branchRadiologyPanelListId ?? null,
      createdBy: personId,
      updatedBy: personId,
    };

    // 1. Parent order — identity + main code; no items/payments/sections.
    const parent = await tx.order.create({
      data: {
        ...commonOrderData,
        orderKind: OrderKind.PARENT,
        orderCode: parentCode,
        billId: null,
        externalOrderId,
        appointmentId: null,
        appointmentAt,
        appointmentType,
        paymentStatus,
        quotationStatus:
          dto.quotationStatus ??
          (dto.status === OrderStatus.QUOTE ? QuotationStatus.DRAFT : null),
        quotationValidTill: dto.quotationValidTill
          ? new Date(dto.quotationValidTill)
          : null,
        sourceQuotationId:
          dto.sourceQuotationId && dto.status !== OrderStatus.QUOTE
            ? dto.sourceQuotationId
            : null,
      },
    });
    if (dto.sourceQuotationId && dto.status !== OrderStatus.QUOTE) {
      await this.markSourceQuotationConvertedInTx(
        tx,
        tenantId,
        dto.sourceQuotationId,
        personId,
      );
    }
    if (dto.orderNotes && personId) {
      await tx.orderNote.create({
        data: {
          tenantId,
          branchId,
          orderId: parent.id,
          category: 'ORDER',
          body: dto.orderNotes,
          createdBy: personId,
        },
      });
    }

    // Split the order-level money across the two sections.
    const splitItems: SplitItemInput[] = allItems.map((i) => ({
      section: itemSection(i),
      unitPrice: resolveUnitPrice(i),
      discount: i.discount ?? 0,
    }));
    // Manual per-sub-order paid split (combined orders): when the operator chose
    // how the collected payment lands on each sub-order, validate it sums to the
    // total paid, then record exactly those amounts instead of auto-splitting the
    // paid amount proportionally. Every other field still splits proportionally.
    let paidSplitBySection: Partial<Record<OrderSection, number>> | undefined;
    if (dto.subOrderPaidSplit) {
      const totalPaid = roundToTwoDecimalPlaces(
        (dto.payments ?? []).reduce((s, p) => s + (p.paidAmount ?? 0), 0),
      );
      const splitSum = roundToTwoDecimalPlaces(
        dto.subOrderPaidSplit.diagnostics + dto.subOrderPaidSplit.radiology,
      );
      if (splitSum !== totalPaid) {
        throw new CombinedPaymentInvalidException(
          'The sub-order paid split must equal the total amount paid',
        );
      }
      paidSplitBySection = {
        [OrderSection.DIAGNOSTICS]: dto.subOrderPaidSplit.diagnostics,
        [OrderSection.RADIOLOGY]: dto.subOrderPaidSplit.radiology,
      };
    }
    const splits = splitPaymentsBySection(splitItems, dto.payments ?? [], {
      paidSplitBySection,
    });
    const splitBySection = new Map(splits.map((s) => [s.section, s.payments]));
    const srcPayments = dto.payments ?? [];

    // 2. Children — one DIAGNOSTICS, one RADIOLOGY.
    for (const section of [
      OrderSection.DIAGNOSTICS,
      OrderSection.RADIOLOGY,
    ] as const) {
      const isDiag = section === OrderSection.DIAGNOSTICS;
      const childCode = `${parentCode}-${isDiag ? 'D' : 'R'}`;
      const childApptAt = isDiag
        ? dto.diagnostics?.appointmentAt
        : dto.radiology?.appointmentAt;
      const childApptType = isDiag
        ? AppointmentType.DIAGNOSTIC
        : AppointmentType.RADIOLOGY;
      const childAppointmentId =
        dto.status === OrderStatus.APPOINTMENT
          ? await this.appointmentService.createInTx(
              tx,
              tenantId,
              branchId,
              personId,
              { appointmentType: childApptType },
            )
          : null;

      // This child's share of the split money → its own payment rows + status.
      const money = splitBySection.get(section) ?? [];
      const childNet = billNotGenerated
        ? 0
        : roundToTwoDecimalPlaces(money.reduce((s, m) => s + m.netAmount, 0));
      const childPaid = billNotGenerated
        ? 0
        : roundToTwoDecimalPlaces(money.reduce((s, m) => s + m.paidAmount, 0));
      const childPaymentStatus = billNotGenerated
        ? PaymentStatus.PAID
        : derivePaymentStatus(childNet, childPaid);

      const child = await tx.order.create({
        data: {
          ...commonOrderData,
          orderKind: OrderKind.CHILD,
          parentOrderId: parent.id,
          section,
          orderCode: childCode,
          billId: isDiag ? diagBillId : null,
          externalOrderId: null,
          appointmentId: childAppointmentId,
          appointmentAt: childApptAt ? new Date(childApptAt) : appointmentAt,
          appointmentType:
            dto.status === OrderStatus.APPOINTMENT ? childApptType : null,
          paymentStatus: childPaymentStatus,
        },
      });

      // Each sub-order gets its own order barcode (branch-scoped counter).
      if (branchId) {
        const barcodeValue = await this.barcodeService.allocateOrderNumberInTx(
          tx,
          tenantId,
          branchId,
        );
        const barcodeImageUrl = await this.barcodeService.generateAndUpload(
          barcodeValue,
          tenantId,
        );
        await tx.order.update({
          where: { id: child.id },
          data: {
            orderIdBarcode: barcodeValue,
            orderIdQrCode: barcodeImageUrl,
          },
        });
      }
      // Seed the order notes on the child too so its Overview/ViewBill shows them.
      if (dto.orderNotes && personId) {
        await tx.orderNote.create({
          data: {
            tenantId,
            branchId,
            orderId: child.id,
            category: 'ORDER',
            body: dto.orderNotes,
            createdBy: personId,
          },
        });
      }

      // Items — only this section's lines.
      const sliceItems = allItems.filter((i) => itemSection(i) === section);
      if (sliceItems.length) {
        await tx.orderItem.createMany({
          data: sliceItems.map((i) => ({
            tenantId,
            branchId,
            orderId: child.id,
            branchLabTestId: i.branchLabTestId ?? null,
            branchLabPanelId: i.branchLabPanelId ?? null,
            branchRadiologyTestId: i.branchRadiologyTestId ?? null,
            branchRadiologyPanelId: i.branchRadiologyPanelId ?? null,
            direct: i.direct ?? null,
            unitPrice: resolveUnitPrice(i),
            discount: i.discount ?? 0,
            discountMode: i.discountMode ?? null,
            discountValue: i.discountValue ?? null,
            outsourceCenterId: i.outsourceCenterId ?? null,
          })),
        });
      }

      // Section row + prescription documents.
      if (isDiag && dto.diagnostics) {
        await tx.orderDiagnostics.create({
          data: this.diagnosticsData(
            dto.diagnostics,
            tenantId,
            branchId,
            child.id,
          ),
        });
        const attachments = dto.diagnostics.prescriptionAttachments ?? [];
        if (attachments.length) {
          await this.patientService.createPatientDocumentsInTx(tx, {
            tenantId,
            branchId,
            patientId: dto.patientId,
            actorId: personId,
            docs: attachments.map((a) => ({
              name: a.name,
              documentUrl: a.url,
            })),
          });
        }
      }
      if (!isDiag && dto.radiology) {
        await tx.orderRadiology.create({
          data: this.radiologyData(dto.radiology, tenantId, branchId, child.id),
        });
      }
      if (!isDiag) {
        const radAttachments = dto.radiologyPrescriptionAttachments ?? [];
        if (radAttachments.length) {
          await this.patientService.createPatientDocumentsInTx(tx, {
            tenantId,
            branchId,
            patientId: dto.patientId,
            actorId: personId,
            docs: radAttachments.map((a) => ({
              name: a.name,
              documentUrl: a.url,
            })),
          });
        }
      }

      // Payments — this section's split rows.
      if (money.length) {
        await tx.paymentDetails.createMany({
          data: money.map((m, idx) => {
            const s = srcPayments[idx];
            return {
              tenantId,
              branchId,
              orderId: child.id,
              totalAmount: m.totalAmount,
              orderDiscount: m.orderDiscount,
              orderDiscountMode: m.orderDiscountMode,
              orderDiscountValue: m.orderDiscountValue,
              netDiscount: m.netDiscount,
              visitingCharges: m.visitingCharges,
              netAmount: m.netAmount,
              deductFromWallet: m.deductFromWallet,
              deductFromPoints: m.deductFromPoints,
              hasClearedPreviousDues: s?.hasClearedPreviousDues ?? false,
              tdsDeduction: m.tdsDeduction,
              payableAmount: m.payableAmount,
              paidAmount: m.paidAmount,
              remainingBalance: m.remainingBalance,
              paymentMode: s?.paymentMode ?? PaymentMode.CASH,
              paymentDate: s?.paymentDate ? new Date(s.paymentDate) : null,
              reference: s?.reference ?? null,
              notes: s?.notes ?? null,
              collectedBy: personId,
              ...(billNotGenerated
                ? {
                    orderDiscount: 0,
                    netDiscount: 0,
                    netAmount: 0,
                    payableAmount: 0,
                    paidAmount: 0,
                    remainingBalance: 0,
                    tdsDeduction: 0,
                  }
                : {}),
            };
          }),
        });
        // WALLET inline payments for this section's split rows — debit the
        // patient's wallet in this same tx (the split shares of one WALLET payment
        // sum to the amount entered). Skipped when no bill is generated.
        await this.debitWalletInlinePaymentsInTx(tx, {
          tenantId,
          patientId: dto.patientId,
          branchId,
          orderId: child.id,
          actorId: personId,
          skip: billNotGenerated,
          rows: money.map((m, idx) => ({
            paymentMode: srcPayments[idx]?.paymentMode ?? PaymentMode.CASH,
            paidAmount: m.paidAmount,
            reference: srcPayments[idx]?.reference ?? null,
            notes: srcPayments[idx]?.notes ?? null,
          })),
        });
      }

      // Cross-order previous-dues settlement — attributed to the diagnostic
      // child (it owns the diagnostic bill). Only on a finalized billed order.
      if (
        isDiag &&
        dto.status === OrderStatus.ORDER &&
        branchId &&
        !billNotGenerated &&
        (dto.previousDuesCleared ?? 0) > 0
      ) {
        await this.settlePreviousDuesInTx(
          tx,
          tenantId,
          dto.patientId,
          dto.previousDuesCleared ?? 0,
          child.id,
          childCode,
          this.settlementPaymentMode(dto.payments),
          new Date(dto.orderDate),
          personId,
          branchId,
        );
      }

      // Home-visit reservation + Collection Schedule — diagnostic child only.
      if (isDiag) {
        const reservation = this.homeVisitReservation(
          dto.status,
          branchId,
          dto.diagnostics,
        );
        if (reservation) {
          await this.slotReservation.reserveInTx(
            tx,
            tenantId,
            reservation.branchId,
            reservation.phlebotomistId,
            reservation.at,
          );
        }
      }

      // Accession samples (diagnostic child) / radiology studies (radiology child)
      // for a finalized order — each keyed off the child's own items.
      const isFinalized =
        dto.status === OrderStatus.ORDER ||
        dto.status === OrderStatus.APPOINTMENT;
      if (isDiag && isFinalized) {
        await this.orderSamples.generateForOrderInTx(
          tx,
          tenantId,
          branchId,
          personId,
          child.id,
        );
      }
      if (!isDiag && isFinalized) {
        await this.radiologyStudies?.generateStudiesForOrderInTx(
          tx,
          tenantId,
          branchId,
          personId,
          child.id,
        );
      }
      if (isDiag) {
        await this.homeVisitCollections.createForOrderInTx(
          tx,
          tenantId,
          branchId,
          personId,
          child.id,
        );
      }

      await recomputeBillStatusInTx(tx, tenantId, child.id);
    }

    // Parent billing = aggregate of its two children.
    await recomputeParentAggregateInTx(tx, tenantId, parent.id);
    return parent.id;
  }

  /**
   * The service section a single order item belongs to: RADIOLOGY for a radiology
   * test/panel line, DIAGNOSTICS for everything else (lab test/panel or a
   * free-text `direct` line). Mirrors the `itemSection` used in {@link create}.
   */
  private itemSectionOf(i: {
    branchRadiologyTestId?: string | null;
    branchRadiologyPanelId?: string | null;
  }): OrderSection {
    return i.branchRadiologyTestId || i.branchRadiologyPanelId
      ? OrderSection.RADIOLOGY
      : OrderSection.DIAGNOSTICS;
  }

  /** The ids of an order's whole combined family (parent + every child), or just
   *  the order itself when it is a standalone order. */
  private async crossSectionFamilyIds(
    tenantId: string,
    parentId: string,
    id: string,
  ): Promise<string[]> {
    const children = await this.prisma.order.findMany({
      where: { parentOrderId: parentId, tenantId, deletedAt: null },
      select: { id: true },
    });
    return [...new Set([parentId, id, ...children.map((c) => c.id)])];
  }

  /**
   * Decide whether an update is a **cross-section** edit — one that adds tests of
   * the OTHER service section to the edited order (a diagnostic test onto a
   * radiology order, or vice-versa) — and, if so, return the plan to re-partition
   * the order across its diagnostic + radiology sub-orders. Returns `null` for an
   * ordinary single-section edit (the overwhelmingly common case), which then
   * flows through the normal {@link update} path unchanged.
   *
   * A cross-section edit is only safe while the order is **unbilled** — no payment
   * collected, no refund, and no order-level discount — because the bill is
   * rebuilt from each sub-order's items (the edit form only ever loaded one
   * section, so its submitted totals can't be trusted for the whole order).
   * Otherwise it throws {@link CrossSectionEditNotAllowedException}.
   *
   * @param id the order being edited
   * @param tenantId tenant scope
   * @param dto the update payload (its `items` drive the decision)
   * @returns the normalization plan, or `null` when this is not a cross-section edit
   * @throws CrossSectionEditNotAllowedException when the order is already billed
   */
  private async planCrossSectionEdit(
    id: string,
    tenantId: string,
    current: OrderWithRelations,
    dto: UpdateOrderDto,
  ): Promise<{
    branchId: string | null;
    orderKind: OrderKind;
    parentOrderId: string | null;
    ownSection: OrderSection;
  } | null> {
    const incoming = dto.items;
    if (incoming === undefined || incoming.length === 0) {
      return null;
    }
    const incomingSections = new Set(
      incoming.map((i) => this.itemSectionOf(i)),
    );
    const spansBoth =
      incomingSections.has(OrderSection.DIAGNOSTICS) &&
      incomingSections.has(OrderSection.RADIOLOGY);

    // Everything the decision needs is already on the loaded `current` order —
    // keep this path query-free so an ordinary single-section edit (the common
    // case) returns null without touching the database.
    const orderKind = current.orderKind;
    // The section this order already represents: a CHILD's own `section`; else the
    // single section of its current items (a standalone that already mixes both,
    // or has none, defaults to DIAGNOSTICS — it becomes the diagnostic sub-order).
    const storedSections = new Set(
      (current.items ?? []).map((i) => this.itemSectionOf(i)),
    );
    const ownSection: OrderSection =
      orderKind === OrderKind.CHILD && current.section
        ? current.section
        : storedSections.size === 1
          ? [...storedSections][0]!
          : OrderSection.DIAGNOSTICS;

    // Cross-section when the incoming items would place the OTHER section onto the
    // edited order: a CHILD gaining a line outside its own section, or a standalone
    // order whose lines now span both sections.
    const isCrossSection =
      orderKind === OrderKind.CHILD
        ? [...incomingSections].some((s) => s !== ownSection)
        : spansBoth;
    if (!isCrossSection) {
      return null;
    }

    // Guard: re-partitioning is only safe on an unbilled order (the "drafts &
    // unpaid only" scope). Any collected payment / refund / order-level discount
    // on the order (or its combined family) would have to be re-split from the
    // edit form's partial view, which it cannot do — block with a clear message.
    // A standalone order's own ledger is already loaded; a combined family needs
    // its children's ledgers summed (one aggregate, cross-section path only).
    let paidSum: number;
    let refundSum: number;
    let storedDiscount: number;
    if (orderKind === OrderKind.STANDALONE) {
      const rows = current.payments ?? [];
      paidSum = roundToTwoDecimalPlaces(
        rows.reduce((s, p) => s + toNum(p.paidAmount), 0),
      );
      refundSum = roundToTwoDecimalPlaces(
        rows.reduce((s, p) => s + toNum(p.refundAmount), 0),
      );
      storedDiscount = roundToTwoDecimalPlaces(
        rows.reduce((s, p) => s + toNum(p.orderDiscount), 0),
      );
    } else {
      const parentId =
        orderKind === OrderKind.PARENT ? id : (current.parentOrderId ?? id);
      const familyIds = await this.crossSectionFamilyIds(
        tenantId,
        parentId,
        id,
      );
      const ledger = await this.prisma.paymentDetails.aggregate({
        where: { orderId: { in: familyIds }, tenantId, deletedAt: null },
        _sum: { paidAmount: true, refundAmount: true, orderDiscount: true },
      });
      paidSum = roundToTwoDecimalPlaces(toNum(ledger._sum.paidAmount));
      refundSum = roundToTwoDecimalPlaces(toNum(ledger._sum.refundAmount));
      storedDiscount = roundToTwoDecimalPlaces(
        toNum(ledger._sum.orderDiscount),
      );
    }
    const incomingDiscount = roundToTwoDecimalPlaces(
      (dto.payments ?? []).reduce((s, p) => s + (p.orderDiscount ?? 0), 0),
    );
    if (paidSum > 0) {
      throw new CrossSectionEditNotAllowedException(
        'a payment has already been collected on it',
      );
    }
    if (refundSum > 0) {
      throw new CrossSectionEditNotAllowedException(
        'it already carries a refund',
      );
    }
    if (storedDiscount > 0 || incomingDiscount > 0) {
      throw new CrossSectionEditNotAllowedException(
        'it carries an order-level discount',
      );
    }

    return {
      branchId: current.branchId,
      orderKind,
      parentOrderId: current.parentOrderId,
      ownSection,
    };
  }

  /**
   * Create an empty CHILD sub-order (no items) for `section` under `parentId`,
   * inheriting the parent's identity fields. A diagnostic child also claims a
   * `DIG-…` bill id. Returns the new child's id. Used both to fill a missing
   * sibling in an existing combined order and as the other-section child when
   * converting a standalone order (see {@link convertStandaloneToCombinedInTx}).
   */
  private async createEmptyChildInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    parentId: string,
    parentCode: string,
    section: OrderSection,
  ): Promise<string> {
    const parent = await tx.order.findUniqueOrThrow({
      where: { id: parentId },
      select: {
        patientId: true,
        status: true,
        orderDate: true,
        orderDateType: true,
        orderType: true,
        billingType: true,
        isUrgentBill: true,
        isBillGenerated: true,
        orderNotes: true,
        orderTime: true,
        billingDetails: true,
        referredByDoctorId: true,
        referralPanelId: true,
        b2bClient: true,
        internalReferralId: true,
        externalReferralId: true,
        branchLabTestListId: true,
        branchLabPanelListId: true,
        branchRadiologyTestListId: true,
        branchRadiologyPanelListId: true,
        createdBy: true,
      },
    });
    const isDiag = section === OrderSection.DIAGNOSTICS;
    let billId: string | null = null;
    if (isDiag) {
      const t = await tx.tenant.update({
        where: { id: tenantId },
        data: { diagnosticBillCounter: { increment: 1 } },
        select: { diagnosticBillCounter: true },
      });
      billId = `DIG-${String(t.diagnosticBillCounter).padStart(3, '0')}`;
    }
    const child = await tx.order.create({
      data: {
        tenantId,
        branchId,
        patientId: parent.patientId,
        orderKind: OrderKind.CHILD,
        parentOrderId: parentId,
        section,
        orderCode: `${parentCode}-${isDiag ? 'D' : 'R'}`,
        billId,
        status: parent.status,
        orderDate: parent.orderDate,
        orderDateType: parent.orderDateType,
        orderType: parent.orderType,
        billingType: parent.billingType,
        isUrgentBill: parent.isUrgentBill,
        isBillGenerated: parent.isBillGenerated,
        orderNotes: parent.orderNotes,
        orderTime: parent.orderTime,
        billingDetails:
          (parent.billingDetails as Prisma.InputJsonValue) ?? Prisma.JsonNull,
        referredByDoctorId: parent.referredByDoctorId,
        referralPanelId: parent.referralPanelId,
        b2bClient: parent.b2bClient,
        internalReferralId: parent.internalReferralId,
        externalReferralId: parent.externalReferralId,
        branchLabTestListId: parent.branchLabTestListId,
        branchLabPanelListId: parent.branchLabPanelListId,
        branchRadiologyTestListId: parent.branchRadiologyTestListId,
        branchRadiologyPanelListId: parent.branchRadiologyPanelListId,
        createdBy: parent.createdBy ?? personId,
        updatedBy: personId,
        paymentStatus: PaymentStatus.NOT_PAID,
      },
    });
    if (branchId) {
      const barcodeValue = await this.barcodeService.allocateOrderNumberInTx(
        tx,
        tenantId,
        branchId,
      );
      const barcodeImageUrl = await this.barcodeService.generateAndUpload(
        barcodeValue,
        tenantId,
      );
      await tx.order.update({
        where: { id: child.id },
        data: { orderIdBarcode: barcodeValue, orderIdQrCode: barcodeImageUrl },
      });
    }
    return child.id;
  }

  /**
   * Convert a standalone order into a combined (parent + two children) order in
   * place: the existing order is **kept as the child of its own section** (so its
   * items, section row, barcode and any generated samples/studies stay put — no
   * data is moved), a fresh PARENT is minted above it inheriting its order code +
   * external order id, and an empty child is created for the other section. Only
   * ever called for an unbilled order (see {@link planCrossSectionEdit}).
   *
   * @returns the parent id and each section's child id (the own-section child is
   *   the original order `id`)
   */
  private async convertStandaloneToCombinedInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    id: string,
    ownSection: OrderSection,
  ): Promise<{
    parentId: string;
    childIdBySection: Map<OrderSection, string>;
  }> {
    const o = await tx.order.findUniqueOrThrow({
      where: { id },
      select: {
        orderCode: true,
        externalOrderId: true,
        patientId: true,
        status: true,
        orderDate: true,
        orderDateType: true,
        orderType: true,
        billingType: true,
        isUrgentBill: true,
        isEmergencyPricing: true,
        isBillGenerated: true,
        isPregnant: true,
        orderNotes: true,
        orderTime: true,
        billingDetails: true,
        quotationStatus: true,
        quotationValidTill: true,
        sourceQuotationId: true,
        referredByDoctorId: true,
        referralPanelId: true,
        b2bClient: true,
        internalReferralId: true,
        externalReferralId: true,
        ptCategoryId: true,
        branchLabTestListId: true,
        branchLabPanelListId: true,
        branchRadiologyTestListId: true,
        branchRadiologyPanelListId: true,
        createdBy: true,
      },
    });
    const ownIsDiag = ownSection === OrderSection.DIAGNOSTICS;
    const parentCode = o.orderCode;

    // 1. Free the order's code + external id first so the PARENT can inherit them
    //    (both are unique), and demote it to the child of its own section.
    await tx.order.update({
      where: { id },
      data: {
        orderKind: OrderKind.CHILD,
        section: ownSection,
        orderCode: `${parentCode}-${ownIsDiag ? 'D' : 'R'}`,
        externalOrderId: null,
        // A radiology own-section child carries no DIG bill id; a diagnostic one
        // keeps whatever it already had.
        ...(ownIsDiag ? {} : { billId: null }),
      },
    });

    // 2. Mint the PARENT — identity + inherited code/external id, no items/ledger.
    const parent = await tx.order.create({
      data: {
        tenantId,
        branchId,
        patientId: o.patientId,
        orderKind: OrderKind.PARENT,
        orderCode: parentCode,
        externalOrderId: o.externalOrderId,
        billId: null,
        status: o.status,
        orderDate: o.orderDate,
        orderDateType: o.orderDateType,
        orderType: o.orderType,
        billingType: o.billingType,
        isUrgentBill: o.isUrgentBill,
        isEmergencyPricing: o.isEmergencyPricing,
        isBillGenerated: o.isBillGenerated,
        isPregnant: o.isPregnant,
        orderNotes: o.orderNotes,
        orderTime: o.orderTime,
        billingDetails:
          (o.billingDetails as Prisma.InputJsonValue) ?? Prisma.JsonNull,
        quotationStatus: o.quotationStatus,
        quotationValidTill: o.quotationValidTill,
        sourceQuotationId: o.sourceQuotationId,
        referredByDoctorId: o.referredByDoctorId,
        referralPanelId: o.referralPanelId,
        b2bClient: o.b2bClient,
        internalReferralId: o.internalReferralId,
        externalReferralId: o.externalReferralId,
        ptCategoryId: o.ptCategoryId,
        branchLabTestListId: o.branchLabTestListId,
        branchLabPanelListId: o.branchLabPanelListId,
        branchRadiologyTestListId: o.branchRadiologyTestListId,
        branchRadiologyPanelListId: o.branchRadiologyPanelListId,
        createdBy: o.createdBy ?? personId,
        updatedBy: personId,
        paymentStatus: PaymentStatus.NOT_PAID,
      },
    });

    // 3. Re-parent the original order under the new parent.
    await tx.order.update({
      where: { id },
      data: { parentOrderId: parent.id },
    });

    // 4. Create the empty other-section child (its items are routed in by the
    //    caller).
    const otherSection = ownIsDiag
      ? OrderSection.RADIOLOGY
      : OrderSection.DIAGNOSTICS;
    const otherChildId = await this.createEmptyChildInTx(
      tx,
      tenantId,
      branchId,
      personId,
      parent.id,
      parentCode,
      otherSection,
    );

    const childIdBySection = new Map<OrderSection, string>();
    childIdBySection.set(ownSection, id);
    childIdBySection.set(otherSection, otherChildId);
    return { parentId: parent.id, childIdBySection };
  }

  /**
   * Resolve the combined family for a cross-section edit: the parent id and a
   * section → child-order-id map, creating the structure as needed (a missing
   * sibling for an already-combined order, or the full parent + sibling when
   * converting a standalone order). The edited order is always mapped to its own
   * section.
   */
  private async ensureCombinedFamilyInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    id: string,
    plan: {
      orderKind: OrderKind;
      parentOrderId: string | null;
      ownSection: OrderSection;
    },
  ): Promise<{
    parentId: string;
    childIdBySection: Map<OrderSection, string>;
  }> {
    const bothSections = [OrderSection.DIAGNOSTICS, OrderSection.RADIOLOGY];

    if (plan.orderKind === OrderKind.STANDALONE) {
      return this.convertStandaloneToCombinedInTx(
        tx,
        tenantId,
        branchId,
        personId,
        id,
        plan.ownSection,
      );
    }

    // Already combined (editing a CHILD, or — defensively — a PARENT).
    const parentId =
      plan.orderKind === OrderKind.PARENT ? id : (plan.parentOrderId ?? id);
    const parent = await tx.order.findUniqueOrThrow({
      where: { id: parentId },
      select: { orderCode: true },
    });
    const children = await tx.order.findMany({
      where: { parentOrderId: parentId, tenantId, deletedAt: null },
      select: { id: true, section: true },
    });
    const childIdBySection = new Map<OrderSection, string>();
    for (const c of children) {
      if (c.section) childIdBySection.set(c.section, c.id);
    }
    // The edited CHILD owns its own section regardless of what the scan returned.
    if (plan.orderKind === OrderKind.CHILD) {
      childIdBySection.set(plan.ownSection, id);
    }
    for (const section of bothSections) {
      if (!childIdBySection.has(section)) {
        childIdBySection.set(
          section,
          await this.createEmptyChildInTx(
            tx,
            tenantId,
            branchId,
            personId,
            parentId,
            parent.orderCode,
            section,
          ),
        );
      }
    }
    return { parentId, childIdBySection };
  }

  /**
   * Rebuild an unbilled sub-order's payment snapshot from its own items: one
   * PAYMENT row carrying the section's gross / net (no order discount, nothing
   * paid). Replaces any existing PAYMENT rows (safe only because the order is
   * unbilled — see {@link planCrossSectionEdit}). The authoritative
   * {@link computeBillingTotals} reads the net off this snapshot, so each
   * sub-order's Billings amount reflects just its own section.
   */
  private async rebuildUnbilledLedgerFromItemsInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    orderId: string,
    personId: string | null,
  ): Promise<void> {
    const items = await tx.orderItem.findMany({
      where: { orderId, tenantId, deletedAt: null },
      select: { unitPrice: true, discount: true },
    });
    const gross = roundToTwoDecimalPlaces(
      items.reduce((s, i) => s + toNum(i.unitPrice), 0),
    );
    const lineDiscount = roundToTwoDecimalPlaces(
      items.reduce((s, i) => s + toNum(i.discount), 0),
    );
    const net = roundToTwoDecimalPlaces(gross - lineDiscount);
    await tx.paymentDetails.updateMany({
      where: {
        orderId,
        tenantId,
        deletedAt: null,
        entryType: PaymentEntryType.PAYMENT,
      },
      data: { deletedAt: new Date() },
    });
    await tx.paymentDetails.create({
      data: {
        tenantId,
        branchId,
        orderId,
        entryType: PaymentEntryType.PAYMENT,
        totalAmount: gross,
        orderDiscount: 0,
        orderDiscountMode: null,
        orderDiscountValue: null,
        netDiscount: 0,
        visitingCharges: 0,
        netAmount: net,
        payableAmount: net,
        tdsDeduction: 0,
        paidAmount: 0,
        remainingBalance: net,
        deductFromWallet: 0,
        deductFromPoints: 0,
        paymentMode: PaymentMode.CASH,
        collectedBy: personId,
      },
    });
    await tx.order.update({
      where: { id: orderId },
      data: { paymentStatus: derivePaymentStatus(net, 0) },
    });
  }

  /**
   * Apply a cross-section edit (see {@link planCrossSectionEdit}): route every
   * incoming line to its section's sub-order — own-section lines stay on the
   * edited order, other-section lines move to the sibling sub-order (created /
   * converted as needed) — then rebuild each sub-order's unbilled ledger from its
   * own items and re-aggregate the parent. The result is the combined
   * (parent + diagnostic + radiology) structure with each section's tests, and
   * its amount, under one main order — never a duplicate billing entry.
   */
  private async applyCrossSectionEditInTx(
    id: string,
    tenantId: string,
    personId: string | null,
    dto: UpdateOrderDto,
    current: OrderWithRelations,
    plan: {
      branchId: string | null;
      orderKind: OrderKind;
      parentOrderId: string | null;
      ownSection: OrderSection;
    },
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderWithRelations> {
    const branchId = plan.branchId;
    const incoming = dto.items ?? [];
    const effectiveStatus = dto.status ?? current.status;
    const isFinalized =
      effectiveStatus === OrderStatus.ORDER ||
      effectiveStatus === OrderStatus.APPOINTMENT;
    const { timezone } = await this.tenantService.getLocale(tenantId);

    await this.prisma.withTenant(tenantId, async (tx) => {
      const auditBefore = this.orderAuditTrail
        ? await this.lockedAuditSnapshot(tx, tenantId, id)
        : null;

      // 1. Resolve/establish the combined family + each section's child order.
      const { parentId, childIdBySection } =
        await this.ensureCombinedFamilyInTx(
          tx,
          tenantId,
          branchId,
          personId,
          id,
          plan,
        );
      const childId = (s: OrderSection): string => {
        const cid = childIdBySection.get(s);
        if (!cid) {
          throw new Error(`cross-section edit: no sub-order for ${s}`);
        }
        return cid;
      };

      // 2. Price every incoming line from the live lists (unbilled → no frozen
      //    prices) and snapshot the catalogue metadata.
      const prices = await this.loadItemUnitPrices(
        tenantId,
        branchId,
        incoming,
        current.isEmergencyPricing ?? false,
      );
      const snapshots = await this.loadCatalogSnapshots(
        tenantId,
        branchId,
        incoming,
      );
      const catalogKeyOf = (i: OrderItemDto): string =>
        i.branchLabTestId ??
        i.branchLabPanelId ??
        i.branchRadiologyTestId ??
        i.branchRadiologyPanelId ??
        '';
      const unitPriceOf = (i: OrderItemDto): number =>
        i.direct ? (i.unitPrice ?? 0) : (prices.get(catalogKeyOf(i)) ?? 0);

      // Items currently on the edited order — anything the patch drops is removed.
      const originalOnEdited = (
        await tx.orderItem.findMany({
          where: { orderId: id, tenantId, deletedAt: null },
          select: { id: true },
        })
      ).map((r) => r.id);
      const incomingIds = new Set(
        incoming.map((i) => (i as { id?: string }).id).filter(Boolean),
      );

      // 3. Route each incoming line to its section's sub-order. Lines carrying a
      //    stable id are updated in place and (re)assigned to that sub-order; new
      //    lines are created there.
      const addedDiagnostic: string[] = [];
      const addedRadiology: string[] = [];
      for (const i of incoming) {
        const section = this.itemSectionOf(i);
        const target = childId(section);
        const existingId = (i as { id?: string }).id;
        if (existingId && originalOnEdited.includes(existingId)) {
          await tx.orderItem.update({
            where: { id: existingId },
            data: {
              orderId: target,
              unitPrice: unitPriceOf(i),
              catalogSnapshot: this.snapshotJson(
                snapshots.get(catalogKeyOf(i)),
              ),
              discount: i.discount ?? 0,
              discountMode: i.discountMode ?? null,
              discountValue: i.discountValue ?? null,
              outsourceCenterId: i.outsourceCenterId ?? null,
            },
          });
        } else {
          const created = await tx.orderItem.create({
            select: { id: true },
            data: {
              tenantId,
              branchId,
              orderId: target,
              branchLabTestId: i.branchLabTestId ?? null,
              branchLabPanelId: i.branchLabPanelId ?? null,
              branchRadiologyTestId: i.branchRadiologyTestId ?? null,
              branchRadiologyPanelId: i.branchRadiologyPanelId ?? null,
              direct: i.direct ?? null,
              selectedMemberBranchLabTestIds: i.branchLabPanelId
                ? (i.selectedMemberBranchLabTestIds ?? [])
                : [],
              unitPrice: unitPriceOf(i),
              catalogSnapshot: this.snapshotJson(
                snapshots.get(catalogKeyOf(i)),
              ),
              discount: i.discount ?? 0,
              discountMode: i.discountMode ?? null,
              discountValue: i.discountValue ?? null,
              outsourceCenterId: i.outsourceCenterId ?? null,
            },
          });
          (section === OrderSection.DIAGNOSTICS
            ? addedDiagnostic
            : addedRadiology
          ).push(created.id);
        }
      }

      // 4. Remove the lines the patch genuinely dropped (present on the edited
      //    order before, absent now). Lines moved to the sibling keep their id and
      //    stay in `incomingIds`, so they are never swept here; the sibling's own
      //    pre-existing lines are never on the edited order, so they are untouched.
      const toRemove = originalOnEdited.filter(
        (itemId) => !incomingIds.has(itemId),
      );
      if (toRemove.length) {
        await tx.orderItem.updateMany({
          where: {
            id: { in: toRemove },
            orderId: id,
            tenantId,
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
      }

      // 5. Section rows land on the matching sub-order.
      if (dto.diagnostics) {
        const dId = childId(OrderSection.DIAGNOSTICS);
        const data = this.diagnosticsData(
          dto.diagnostics,
          tenantId,
          branchId,
          dId,
        );
        await tx.orderDiagnostics.upsert({
          where: { orderId: dId },
          create: data,
          update: this.stripKeys(data),
        });
      }
      if (dto.radiology) {
        const rId = childId(OrderSection.RADIOLOGY);
        const data = this.radiologyData(dto.radiology, tenantId, branchId, rId);
        await tx.orderRadiology.upsert({
          where: { orderId: rId },
          create: data,
          update: this.stripKeys(data),
        });
      }

      // 6. Mirror the order-level fields the patch changed onto the whole family
      //    (parent + both children all carry the same shared fields).
      const familyIds = [parentId, ...childIdBySection.values()];
      await tx.order.updateMany({
        where: { id: { in: familyIds }, tenantId },
        data: {
          status: dto.status,
          updatedBy: personId,
          orderType: dto.orderType,
          billingType: dto.billingType,
          isUrgentBill: dto.isUrgentBill,
          isBillGenerated: dto.isBillGenerated,
          isPregnant: dto.isPregnant,
          orderNotes: dto.orderNotes,
          orderTime: dto.orderTime,
          orderDate: dto.orderDate ? new Date(dto.orderDate) : undefined,
          orderDateType: dto.orderDate
            ? classifyOrderDate(dto.orderDate, timezone)
            : undefined,
          referredByDoctorId: dto.referredByDoctorId,
          referralPanelId: dto.referralPanelId,
          b2bClient: dto.b2bClient,
          internalReferralId: dto.internalReferralId,
          externalReferralId: dto.externalReferralId,
          ptCategoryId: dto.ptCategoryId,
        },
      });

      // 7. Rebuild each sub-order's unbilled ledger from its own items so the
      //    Billings amount per section is its own, and the parent aggregates them.
      for (const section of [
        OrderSection.DIAGNOSTICS,
        OrderSection.RADIOLOGY,
      ]) {
        await this.rebuildUnbilledLedgerFromItemsInTx(
          tx,
          tenantId,
          branchId,
          childId(section),
          personId,
        );
      }

      // 8. Accession samples (diagnostic child) / radiology studies (radiology
      //    child) for a finalized order — idempotent, so re-running over the
      //    reused child's existing items is a no-op and only the new lines spawn.
      if (isFinalized) {
        if (
          addedDiagnostic.length ||
          plan.ownSection === OrderSection.DIAGNOSTICS
        ) {
          await this.orderSamples.generateForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            childId(OrderSection.DIAGNOSTICS),
          );
        }
        await this.radiologyStudies?.generateStudiesForOrderInTx(
          tx,
          tenantId,
          branchId,
          personId,
          childId(OrderSection.RADIOLOGY),
        );
      }

      // 9. Recompute each sub-order's bill status + the parent aggregate.
      for (const section of [
        OrderSection.DIAGNOSTICS,
        OrderSection.RADIOLOGY,
      ]) {
        await recomputeBillStatusInTx(tx, tenantId, childId(section));
      }
      await recomputeParentAggregateInTx(tx, tenantId, parentId);

      if (auditBefore) {
        await this.orderAuditTrail?.recordDiffInTx(tx, {
          tenantId,
          actor: auditActor ?? { personId, branchId },
          orderId: id,
          before: auditBefore,
          event: 'ORDER_UPDATED',
        });
      }
    });

    return this.findById(id, tenantId);
  }

  /**
   * Whole-combined-order edit (Create Order screen, `combinedEdit` flag): the form
   * hydrated BOTH sub-orders of a combined (diagnostic + radiology) order and is
   * saving the whole order back. Reconcile the whole family in one transaction:
   *
   *  1. diff `items` **per section** against each sub-order's own live items
   *     (matched by stable `OrderItem.id` scoped to that sub-order) → route each
   *     line to its section's sub-order, so a kept line is NEVER duplicated onto
   *     its sibling (the bug the single-order path would hit here);
   *  2. re-price added/kept lines (a billed order keeps its kept lines at the
   *     price they were sold at) and re-split the billing per sub-order — collected
   *     money stays on the sub-order that collected it; only newly-collected money
   *     is appended (so removing a paid test leaves a refundable balance on that
   *     section's bill, exactly like a single-order edit);
   *  3. when a section is emptied AND carries no money, collapse the order back to
   *     a STANDALONE single-section order; a section emptied while still holding
   *     collected money is kept as a refund-pending sub-order (so its balance can
   *     be refunded from Billings).
   *
   * Only reached for an order that is already combined (PARENT/CHILD) with the
   * `combinedEdit` flag; the legacy single-section + cross-section paths are
   * untouched. The finalize-time registration gates (Previous-Dues / Partial
   * Billing / Discount / TDS) are enforced by the Create Order screen (as for the
   * cross-section path); this method trusts the whole-order totals it loaded.
   *
   * @returns the surviving order fully composed — the parent (still combined) or
   *   the promoted standalone order (after a collapse)
   */
  private async applyCombinedWholeOrderEditInTx(
    id: string,
    tenantId: string,
    personId: string | null,
    dto: UpdateOrderDto,
    current: OrderWithRelations,
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderWithRelations> {
    const branchId = current.branchId;
    const incoming = dto.items ?? [];
    const effectiveStatus = dto.status ?? current.status;
    const isFinalized =
      effectiveStatus === OrderStatus.ORDER ||
      effectiveStatus === OrderStatus.APPOINTMENT;
    const effectiveBillGenerated =
      dto.isBillGenerated ?? current.isBillGenerated ?? true;
    const isActive =
      effectiveStatus === OrderStatus.ORDER ||
      (effectiveStatus === OrderStatus.APPOINTMENT &&
        (!!current.checkedInAt || dto.checkIn === true));
    const deferAppointmentPayment =
      effectiveStatus === OrderStatus.APPOINTMENT &&
      !isActive &&
      effectiveBillGenerated;
    // Kept catalogue lines on an already-placed order keep the price they were
    // sold at (master-data edits/syncs must never alter a billed line); a
    // draft / quote / not-yet-checked-in appointment still follows the live list.
    const freezeKept = shouldFreezeKeptLines(
      current.status === OrderStatus.ORDER ||
        (current.status === OrderStatus.APPOINTMENT && !!current.checkedInAt),
    );
    const isEmergency = current.isEmergencyPricing ?? false;
    const { timezone } = await this.tenantService.getLocale(tenantId);
    const catalogKeyOf = (i: OrderItemDto): string =>
      i.branchLabTestId ??
      i.branchLabPanelId ??
      i.branchRadiologyTestId ??
      i.branchRadiologyPanelId ??
      '';

    let returnId = id;
    await this.prisma.withTenant(tenantId, async (tx) => {
      const auditBefore = this.orderAuditTrail
        ? await this.lockedAuditSnapshot(tx, tenantId, id)
        : null;

      // 1. Resolve the family: the parent id + a section → child-id map. Create a
      //    sub-order for a section that gained items but had none (a previously
      //    single-section order gaining its other section).
      const parentId =
        current.orderKind === OrderKind.PARENT
          ? id
          : (current.parentOrderId ?? id);
      const parent = await tx.order.findUniqueOrThrow({
        where: { id: parentId },
        select: { orderCode: true },
      });
      const children = await tx.order.findMany({
        where: { parentOrderId: parentId, tenantId, deletedAt: null },
        select: { id: true, section: true },
      });
      const childIdBySection = new Map<OrderSection, string>();
      for (const c of children) {
        if (c.section) childIdBySection.set(c.section, c.id);
      }
      const incomingSections = new Set(
        incoming.map((i) => this.itemSectionOf(i)),
      );
      for (const section of [
        OrderSection.DIAGNOSTICS,
        OrderSection.RADIOLOGY,
      ]) {
        if (incomingSections.has(section) && !childIdBySection.has(section)) {
          childIdBySection.set(
            section,
            await this.createEmptyChildInTx(
              tx,
              tenantId,
              branchId,
              personId,
              parentId,
              parent.orderCode,
              section,
            ),
          );
        }
      }

      // 2. Price every incoming line + snapshot its catalogue metadata. Kept
      //    lines on a billed order keep their stored (sold) price.
      const livePrices = await this.loadItemUnitPrices(
        tenantId,
        branchId,
        incoming,
        isEmergency,
      );
      const snapshots = await this.loadCatalogSnapshots(
        tenantId,
        branchId,
        incoming,
      );
      const keptFrozenPrice = new Map<string, number>();
      if (freezeKept) {
        const keptIds = incoming
          .map((i) => (i as { id?: string }).id)
          .filter((v): v is string => Boolean(v));
        if (keptIds.length) {
          const stored = await tx.orderItem.findMany({
            where: {
              id: { in: keptIds },
              tenantId,
              deletedAt: null,
              direct: null,
            },
            select: { id: true, unitPrice: true },
          });
          for (const s of stored) keptFrozenPrice.set(s.id, s.unitPrice);
        }
      }
      const unitPriceOf = (i: OrderItemDto): number => {
        const itemId = (i as { id?: string }).id;
        if (itemId && keptFrozenPrice.has(itemId)) {
          return keptFrozenPrice.get(itemId) as number;
        }
        return i.direct
          ? (i.unitPrice ?? 0)
          : (livePrices.get(catalogKeyOf(i)) ?? 0);
      };

      // 3. Per section: diff the incoming lines against that sub-order's own live
      //    items and apply keep/add/remove. Matching by id is scoped to the SAME
      //    sub-order, so a kept line is never duplicated onto its sibling.
      const removeIds: string[] = [];
      for (const [section, childId] of childIdBySection) {
        const existing = await tx.orderItem.findMany({
          where: { orderId: childId, tenantId, deletedAt: null },
          select: { id: true },
        });
        const sectionIncoming = incoming.filter(
          (i) => this.itemSectionOf(i) === section,
        );
        const diff = diffOrderItems(
          existing.map((e) => e.id),
          sectionIncoming as IncomingOrderItem[],
        );
        removeIds.push(...diff.removeIds);
        // keep: update the line (re-price unless it is a frozen billed line).
        for (const { id: itemId, incoming: raw } of diff.keep) {
          const i = raw as OrderItemDto;
          const frozen = keptFrozenPrice.has(itemId);
          await tx.orderItem.update({
            where: { id: itemId },
            data: {
              ...(frozen
                ? {}
                : {
                    unitPrice: unitPriceOf(i),
                    catalogSnapshot: this.snapshotJson(
                      snapshots.get(catalogKeyOf(i)),
                    ),
                  }),
              discount: i.discount ?? 0,
              discountMode: i.discountMode ?? null,
              discountValue: i.discountValue ?? null,
              outsourceCenterId: i.outsourceCenterId ?? null,
            },
          });
        }
        // add: create new lines on this sub-order.
        for (const raw of diff.add) {
          const i = raw as OrderItemDto;
          await tx.orderItem.create({
            select: { id: true },
            data: {
              tenantId,
              branchId,
              orderId: childId,
              branchLabTestId: i.branchLabTestId ?? null,
              branchLabPanelId: i.branchLabPanelId ?? null,
              branchRadiologyTestId: i.branchRadiologyTestId ?? null,
              branchRadiologyPanelId: i.branchRadiologyPanelId ?? null,
              direct: i.direct ?? null,
              selectedMemberBranchLabTestIds: i.branchLabPanelId
                ? (i.selectedMemberBranchLabTestIds ?? [])
                : [],
              unitPrice: unitPriceOf(i),
              catalogSnapshot: this.snapshotJson(
                snapshots.get(catalogKeyOf(i)),
              ),
              discount: i.discount ?? 0,
              discountMode: i.discountMode ?? null,
              discountValue: i.discountValue ?? null,
              outsourceCenterId: i.outsourceCenterId ?? null,
            },
          });
        }
      }

      // 4. Removal rule (a released report blocks removal): lock the removed
      //    lines' reports under a row lock, re-check, then soft-delete.
      if (removeIds.length) {
        await tx.$queryRaw`SELECT lr.id FROM lab_reports lr WHERE lr.order_item_id IN (${Prisma.join(removeIds)}) AND lr.tenant_id = ${tenantId} AND lr.deleted_at IS NULL FOR UPDATE OF lr`;
        await this.assertRemovedItemsDeletable(tx, tenantId, removeIds);
        await tx.orderItem.updateMany({
          where: { id: { in: removeIds }, tenantId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
      }

      // 5. Section rows land on their matching sub-order.
      const dChild = childIdBySection.get(OrderSection.DIAGNOSTICS);
      if (dto.diagnostics && dChild) {
        const data = this.diagnosticsData(
          dto.diagnostics,
          tenantId,
          branchId,
          dChild,
        );
        await tx.orderDiagnostics.upsert({
          where: { orderId: dChild },
          create: data,
          update: this.stripKeys(data),
        });
      }
      const rChild = childIdBySection.get(OrderSection.RADIOLOGY);
      if (dto.radiology && rChild) {
        const data = this.radiologyData(
          dto.radiology,
          tenantId,
          branchId,
          rChild,
        );
        await tx.orderRadiology.upsert({
          where: { orderId: rChild },
          create: data,
          update: this.stripKeys(data),
        });
      }

      // 6. Mirror the order-level fields the patch changed onto the whole family
      //    (parent + both children carry the same shared fields).
      const familyIds = [parentId, ...childIdBySection.values()];
      await tx.order.updateMany({
        where: { id: { in: familyIds }, tenantId },
        data: {
          status: dto.status,
          updatedBy: personId,
          orderType: dto.orderType,
          billingType: dto.billingType,
          isUrgentBill: dto.isUrgentBill,
          isBillGenerated: dto.isBillGenerated,
          isPregnant: dto.isPregnant,
          orderNotes: dto.orderNotes,
          orderTime: dto.orderTime,
          orderDate: dto.orderDate ? new Date(dto.orderDate) : undefined,
          orderDateType: dto.orderDate
            ? classifyOrderDate(dto.orderDate, timezone)
            : undefined,
          referredByDoctorId: dto.referredByDoctorId,
          referralPanelId: dto.referralPanelId,
          b2bClient: dto.b2bClient,
          internalReferralId: dto.internalReferralId,
          externalReferralId: dto.externalReferralId,
          ptCategoryId: dto.ptCategoryId,
        },
      });

      // 7. Re-split + reconcile each sub-order's billing ledger from its items —
      //    collected money stays put, only new money is appended.
      await this.reconcileCombinedLedgersInTx(tx, {
        tenantId,
        branchId,
        personId,
        childIdBySection,
        incoming,
        dto,
        unitPriceOf,
        effectiveBillGenerated,
        deferAppointmentPayment,
      });

      // 8. Accession samples (diagnostic) / radiology studies (radiology) for a
      //    finalized order — idempotent, so re-running only spawns the new lines.
      if (isFinalized) {
        if (dChild) {
          await this.orderSamples.generateForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            dChild,
          );
        }
        if (rChild) {
          await this.radiologyStudies?.generateStudiesForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            rChild,
          );
        }
      }

      // 9. Recompute each sub-order's bill status; record the audit diff while the
      //    edited id is still live; then collapse to a standalone order (a section
      //    emptied with no money) or re-aggregate the parent.
      for (const childId of childIdBySection.values()) {
        await recomputeBillStatusInTx(tx, tenantId, childId);
      }
      if (auditBefore) {
        await this.orderAuditTrail?.recordDiffInTx(tx, {
          tenantId,
          actor: auditActor ?? { personId, branchId },
          orderId: id,
          before: auditBefore,
          event: 'ORDER_UPDATED',
        });
      }
      const collapse = await this.collapseCombinedIfSingleSectionInTx(
        tx,
        tenantId,
        parentId,
        personId,
      );
      returnId = collapse.survivingId;
    });

    return this.findById(returnId, tenantId);
  }

  /**
   * Re-split a combined order's whole-order payment ledger across its sub-orders
   * and reconcile each one, for {@link applyCombinedWholeOrderEditInTx}. The
   * per-section NET snapshot is split from the whole-order payment rows exactly as
   * a fresh combined create would ({@link splitPaymentsBySection}) — the single
   * source of truth — while already-collected money is PRESERVED on the sub-order
   * that collected it: only the NEW money (whole target paid − whole stored paid)
   * is distributed across the sub-orders (by remaining balance, capped, or the
   * operator's manual split) and appended.
   */
  private async reconcileCombinedLedgersInTx(
    tx: Prisma.TransactionClient,
    ctx: {
      tenantId: string;
      branchId: string | null;
      personId: string | null;
      childIdBySection: Map<OrderSection, string>;
      incoming: OrderItemDto[];
      dto: UpdateOrderDto;
      unitPriceOf: (i: OrderItemDto) => number;
      effectiveBillGenerated: boolean;
      deferAppointmentPayment: boolean;
    },
  ): Promise<void> {
    const {
      tenantId,
      branchId,
      personId,
      childIdBySection,
      incoming,
      dto,
      unitPriceOf,
      effectiveBillGenerated,
      deferAppointmentPayment,
    } = ctx;
    const payments = dto.payments ?? [];

    // Per-section snapshot money, split from the whole-order rows (same math as
    // createCombinedInTx). Aggregate each section's per-row allocations into one
    // snapshot (only the first row carries net/discount; collected rows carry 0
    // there, so summing is safe and order-independent).
    const splitItems: SplitItemInput[] = incoming.map((i) => ({
      section: this.itemSectionOf(i),
      unitPrice: unitPriceOf(i),
      discount: i.discount ?? 0,
    }));
    const splits = splitPaymentsBySection(splitItems, payments);
    const snapshotBySection = new Map<OrderSection, SplitPaymentMoney>();
    for (const s of splits) {
      const agg: SplitPaymentMoney = {
        totalAmount: 0,
        orderDiscount: 0,
        orderDiscountMode: s.payments[0]?.orderDiscountMode ?? null,
        orderDiscountValue: s.payments[0]?.orderDiscountValue ?? null,
        netDiscount: 0,
        visitingCharges: 0,
        netAmount: 0,
        deductFromWallet: 0,
        deductFromPoints: 0,
        tdsDeduction: 0,
        payableAmount: 0,
        paidAmount: 0,
        remainingBalance: 0,
      };
      for (const p of s.payments) {
        agg.totalAmount += p.totalAmount;
        agg.orderDiscount += p.orderDiscount;
        agg.netDiscount += p.netDiscount;
        agg.visitingCharges += p.visitingCharges;
        agg.netAmount += p.netAmount;
        agg.deductFromWallet += p.deductFromWallet;
        agg.deductFromPoints += p.deductFromPoints;
        agg.tdsDeduction += p.tdsDeduction;
        agg.payableAmount += p.payableAmount;
        agg.remainingBalance += p.remainingBalance;
      }
      snapshotBySection.set(s.section, agg);
    }

    // Already-collected money per sub-order (preserved) + the whole order's
    // stored paid, so only the NEW money is distributed.
    const sectionList = [...childIdBySection.keys()];
    const storedPaidByChild = new Map<string, number>();
    let wholeStoredPaid = 0;
    for (const childId of childIdBySection.values()) {
      const agg = await tx.paymentDetails.aggregate({
        where: {
          orderId: childId,
          tenantId,
          deletedAt: null,
          entryType: PaymentEntryType.PAYMENT,
        },
        _sum: { paidAmount: true },
      });
      const p = roundToTwoDecimalPlaces(toNum(agg._sum.paidAmount));
      storedPaidByChild.set(childId, p);
      wholeStoredPaid += p;
    }
    wholeStoredPaid = roundToTwoDecimalPlaces(wholeStoredPaid);
    const wholeTargetPaid = effectiveBillGenerated
      ? roundToTwoDecimalPlaces(
          payments.reduce((s, p) => s + (p.paidAmount ?? 0), 0),
        )
      : 0;
    const newMoney = roundToTwoDecimalPlaces(
      Math.max(0, wholeTargetPaid - wholeStoredPaid),
    );

    // Distribute the new money by each sub-order's remaining balance (capped), or
    // by the operator's manual split when supplied. Already-collected money never
    // moves — removing a paid test simply leaves a refundable balance.
    const caps = sectionList.map((section) => {
      const childId = childIdBySection.get(section) as string;
      const net = snapshotBySection.get(section)?.netAmount ?? 0;
      return Math.max(
        0,
        roundToTwoDecimalPlaces(net - (storedPaidByChild.get(childId) ?? 0)),
      );
    });
    const weights = sectionList.map((section) => {
      if (dto.subOrderPaidSplit) {
        return section === OrderSection.DIAGNOSTICS
          ? dto.subOrderPaidSplit.diagnostics
          : dto.subOrderPaidSplit.radiology;
      }
      return snapshotBySection.get(section)?.netAmount ?? 0;
    });
    const newMoneyAlloc = distributeCappedByWeight(
      newMoney,
      sectionList.map((_, i) => ({
        weight: weights[i] ?? 0,
        cap: caps[i] ?? 0,
      })),
    );

    // Payment metadata for the appended collection — the first NEW (no-id) row,
    // else the first row.
    const newRow = payments.find((p) => !p.id) ?? payments[0];
    const meta = {
      paymentMode: newRow?.paymentMode ?? PaymentMode.CASH,
      reference: newRow?.reference ?? null,
      paymentDate: newRow?.paymentDate ? new Date(newRow.paymentDate) : null,
    };

    for (let i = 0; i < sectionList.length; i++) {
      const section = sectionList[i] as OrderSection;
      const childId = childIdBySection.get(section) as string;
      // A section with no incoming items (emptied) gets a ZERO snapshot (not
      // null), so its canonical net snapshot is driven to 0 — the sub-order reads
      // net 0 while its already-collected money stays (refund-pending), instead of
      // keeping its stale pre-edit net.
      const snapshot: SplitPaymentMoney = snapshotBySection.get(section) ?? {
        totalAmount: 0,
        orderDiscount: 0,
        orderDiscountMode: null,
        orderDiscountValue: null,
        netDiscount: 0,
        visitingCharges: 0,
        netAmount: 0,
        deductFromWallet: 0,
        deductFromPoints: 0,
        tdsDeduction: 0,
        payableAmount: 0,
        paidAmount: 0,
        remainingBalance: 0,
      };
      await this.reconcileSubOrderLedgerInTx(
        tx,
        tenantId,
        branchId,
        personId,
        childId,
        snapshot,
        newMoneyAlloc[i] ?? 0,
        meta,
        { effectiveBillGenerated, deferAppointmentPayment },
      );
    }
  }

  /**
   * Reconcile ONE combined sub-order's payment ledger: refresh its canonical
   * (oldest) PAYMENT row's financial snapshot in place (its paid amount / mode /
   * reference / date / collector are left untouched), preserve every collected
   * row, and append this sub-order's share of the newly-collected money. REFUND
   * rows are untouched. Mirrors the single-order ledger reconcile in
   * {@link update} so a combined edit records money exactly as a single-order edit
   * does. Then recomputes this sub-order's payment + refund status.
   */
  private async reconcileSubOrderLedgerInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    orderId: string,
    snapshot: SplitPaymentMoney | null,
    newMoney: number,
    meta: {
      paymentMode: PaymentMode;
      reference: string | null;
      paymentDate: Date | null;
    },
    opts: { effectiveBillGenerated: boolean; deferAppointmentPayment: boolean },
  ): Promise<void> {
    const { effectiveBillGenerated, deferAppointmentPayment } = opts;
    const noBillZero = effectiveBillGenerated
      ? {}
      : {
          orderDiscount: 0,
          netDiscount: 0,
          netAmount: 0,
          payableAmount: 0,
          remainingBalance: 0,
          tdsDeduction: 0,
          visitingCharges: 0,
          deductFromWallet: 0,
          deductFromPoints: 0,
        };
    const snapshotData = snapshot
      ? {
          totalAmount: snapshot.totalAmount,
          orderDiscount: snapshot.orderDiscount,
          orderDiscountMode: snapshot.orderDiscountMode,
          orderDiscountValue: snapshot.orderDiscountValue,
          netDiscount: snapshot.netDiscount,
          netAmount: snapshot.netAmount,
          payableAmount: snapshot.payableAmount,
          remainingBalance: snapshot.remainingBalance,
          visitingCharges: snapshot.visitingCharges,
          tdsDeduction: snapshot.tdsDeduction,
          deductFromWallet: snapshot.deductFromWallet,
          deductFromPoints: snapshot.deductFromPoints,
          ...noBillZero,
        }
      : null;
    const emptySnapshot = {
      totalAmount: 0,
      netAmount: 0,
      payableAmount: 0,
      remainingBalance: 0,
    };

    if (deferAppointmentPayment) {
      // Pre-check-in appointment: the ledger is still uncollected, so replace the
      // PAYMENT rows with a fresh draft carrying this section's snapshot
      // (remembered as `draftPaidAmount`, not collected).
      await tx.paymentDetails.updateMany({
        where: {
          orderId,
          tenantId,
          deletedAt: null,
          entryType: PaymentEntryType.PAYMENT,
        },
        data: { deletedAt: new Date() },
      });
      await tx.paymentDetails.create({
        data: {
          tenantId,
          branchId,
          orderId,
          entryType: PaymentEntryType.PAYMENT,
          ...(snapshotData ?? emptySnapshot),
          draftPaidAmount: roundToTwoDecimalPlaces(newMoney),
          paidAmount: 0,
          paymentMode: meta.paymentMode,
          paymentDate: meta.paymentDate,
          reference: meta.reference,
          collectedBy: null,
        },
      });
      await this.recomputeOrderMoneyStatusInTx(tx, tenantId, orderId);
      return;
    }

    // Collect path: drop draft rows, refresh the canonical snapshot in place,
    // append the new money.
    await tx.paymentDetails.updateMany({
      where: {
        orderId,
        tenantId,
        deletedAt: null,
        entryType: PaymentEntryType.PAYMENT,
        draftPaidAmount: { gt: 0 },
      },
      data: { deletedAt: new Date() },
    });
    const liveRows = await tx.paymentDetails.findMany({
      where: {
        orderId,
        tenantId,
        deletedAt: null,
        entryType: PaymentEntryType.PAYMENT,
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const canonicalId = liveRows[0]?.id ?? null;
    const appendPaid = effectiveBillGenerated
      ? roundToTwoDecimalPlaces(newMoney)
      : 0;
    if (canonicalId) {
      if (snapshotData) {
        await tx.paymentDetails.update({
          where: { id: canonicalId },
          data: snapshotData,
        });
      }
      if (appendPaid > 0) {
        await tx.paymentDetails.create({
          data: {
            tenantId,
            branchId,
            orderId,
            entryType: PaymentEntryType.PAYMENT,
            paidAmount: appendPaid,
            paymentMode: meta.paymentMode,
            paymentDate: meta.paymentDate,
            reference: meta.reference,
            collectedBy: personId,
          },
        });
      }
    } else {
      // No existing row to carry the snapshot (e.g. a newly-added section) — the
      // fresh row carries both the snapshot and this section's new money.
      await tx.paymentDetails.create({
        data: {
          tenantId,
          branchId,
          orderId,
          entryType: PaymentEntryType.PAYMENT,
          ...(snapshotData ?? emptySnapshot),
          paidAmount: appendPaid,
          paymentMode: meta.paymentMode,
          paymentDate: meta.paymentDate,
          reference: meta.reference,
          collectedBy: personId,
        },
      });
    }
    await this.recomputeOrderMoneyStatusInTx(tx, tenantId, orderId);
  }

  /**
   * Recompute and persist an order's `paymentStatus` + `refundStatus` from its
   * full (PAYMENT + REFUND) ledger. Mirrors the single-order ledger reconcile; the
   * denormalized money rollups + `billStatus` are set separately by
   * {@link recomputeBillStatusInTx}.
   */
  private async recomputeOrderMoneyStatusInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const ledger = await tx.paymentDetails.aggregate({
      where: { orderId, tenantId, deletedAt: null },
      _sum: {
        paidAmount: true,
        netAmount: true,
        refundAmount: true,
        refundCharge: true,
      },
    });
    const orderRow = await tx.order.findUnique({
      where: { id: orderId },
      select: { cancellationCharge: true },
    });
    const paidSum = toNum(ledger._sum.paidAmount);
    const netSum = toNum(ledger._sum.netAmount);
    const refundSum = toNum(ledger._sum.refundAmount);
    const refundChargeSum = toNum(ledger._sum.refundCharge);
    const cancellationCharge = toNum(orderRow?.cancellationCharge);
    const effectivePaid = computeEffectivePaid(
      paidSum,
      cancellationCharge,
      refundSum,
      refundChargeSum,
    );
    await tx.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: derivePaymentStatus(netSum, effectivePaid),
        refundStatus: deriveRefundStatus(
          paidSum,
          cancellationCharge,
          refundSum,
          refundChargeSum,
        ),
      },
    });
  }

  /**
   * Collapse a combined order back to a STANDALONE order when exactly ONE
   * sub-order still has tests and no emptied sub-order is holding money. The empty
   * (no-money) sub-order(s) + the parent are soft-deleted (freeing the main order
   * code — the unique index is partial on `deleted_at`) and the surviving
   * sub-order is promoted to STANDALONE, inheriting the parent's main order code +
   * external id. A sub-order emptied while still holding collected money is KEPT as
   * a refund-pending row (so it stays in its Billings panel until refunded); in
   * that case — or when both sections still have tests — the parent aggregate is
   * re-computed instead.
   *
   * @returns whether it collapsed, and the surviving order id (the standalone, or
   *   the parent when still combined)
   */
  private async collapseCombinedIfSingleSectionInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    parentId: string,
    personId: string | null,
  ): Promise<{ collapsed: boolean; survivingId: string }> {
    const children = await tx.order.findMany({
      where: { parentOrderId: parentId, tenantId, deletedAt: null },
      select: {
        id: true,
        items: {
          where: { deletedAt: null },
          select: { id: true },
          take: 1,
        },
        payments: {
          where: { deletedAt: null },
          select: { paidAmount: true, refundAmount: true },
        },
      },
    });
    const hasMoney = (c: (typeof children)[number]) =>
      c.payments.some(
        (p) => toNum(p.paidAmount) !== 0 || toNum(p.refundAmount) !== 0,
      );
    const withItems = children.filter((c) => c.items.length > 0);
    const emptyWithMoney = children.filter(
      (c) => c.items.length === 0 && hasMoney(c),
    );
    const emptyNoMoney = children.filter(
      (c) => c.items.length === 0 && !hasMoney(c),
    );

    if (withItems.length === 1 && emptyWithMoney.length === 0) {
      const survivor = withItems[0] as (typeof children)[number];
      // Soft-delete the empty (no-money) sibling(s) + their uncollected ledger.
      for (const c of emptyNoMoney) {
        await tx.paymentDetails.updateMany({
          where: { orderId: c.id, tenantId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        await tx.order.update({
          where: { id: c.id },
          data: { deletedAt: new Date(), updatedBy: personId },
        });
      }
      // Free the parent's main code first (soft-delete it — the unique index is
      // partial on deleted_at), then promote the survivor to STANDALONE and let
      // it inherit the main order code + external id.
      const parent = await tx.order.findUniqueOrThrow({
        where: { id: parentId },
        select: { orderCode: true, externalOrderId: true },
      });
      await tx.order.update({
        where: { id: parentId },
        data: { deletedAt: new Date(), updatedBy: personId },
      });
      await tx.order.update({
        where: { id: survivor.id },
        data: {
          orderKind: OrderKind.STANDALONE,
          parentOrderId: null,
          section: null,
          orderCode: parent.orderCode,
          externalOrderId: parent.externalOrderId,
          updatedBy: personId,
        },
      });
      await recomputeBillStatusInTx(tx, tenantId, survivor.id);
      return { collapsed: true, survivingId: survivor.id };
    }

    await recomputeParentAggregateInTx(tx, tenantId, parentId);
    return { collapsed: false, survivingId: parentId };
  }

  /**
   * Duplicate an EXPIRED quotation into a fresh DRAFT quote dated today, reusing
   * the source's patient, items (with per-line discounts), referrals, billing
   * sub-form and order-level totals. The new quote gets today's order date, so a
   * fresh validity window is computed at runtime from the current settings.
   *
   * Enforced server-side (independently of the UI): the source must have
   * originated as a quotation, must currently be expired (runtime-computed from
   * the branch's current validity window), and the branch's
   * `Quotation_AllowDuplicationOfExpiredQuotation` setting must be enabled.
   *
   * @param tenantId tenant scope (from the JWT).
   * @param branchId active branch (from the JWT profile) — scopes the settings
   *   read and the new quote.
   * @param personId the acting user (createdBy/updatedBy on the new quote).
   * @param id the source quotation's order id.
   * @returns the newly-created quotation, fully composed.
   * @throws OrderNotFoundException when the source order does not exist.
   * @throws NotAQuotationException when the source did not originate as a quote.
   * @throws QuotationNotExpiredException when the source is still within validity.
   * @throws QuotationDuplicationNotAllowedException when the setting is disabled.
   */
  async duplicateQuotation(
    tenantId: string,
    branchId: string | null,
    personId: string | null,
    id: string,
  ): Promise<OrderWithRelations> {
    const source = await this.findById(id, tenantId);

    // Must have originated as a quotation (any non-null quotationStatus).
    if (source.quotationStatus == null) {
      throw new NotAQuotationException(id);
    }

    // Runtime expiry + gate against the branch's CURRENT settings.
    const settings = await this.registrationSettingsService.getForBranch(
      tenantId,
      branchId ?? source.branchId ?? '',
    );
    const anchor = source.orderDate ?? source.createdAt;
    const expiryAt = addInterval(
      anchor,
      settings.Quotation_QuotationValidityValue,
      settings.Quotation_QuotationValidityUnit,
    );
    if (expiryAt >= new Date()) {
      throw new QuotationNotExpiredException(id);
    }
    if (!settings.Quotation_AllowDuplicationOfExpiredQuotation) {
      throw new QuotationDuplicationNotAllowedException(id);
    }

    // Rebuild a create payload from the source. Order date = today (its fresh
    // validity is then computed at runtime); status QUOTE / quotationStatus DRAFT.
    // Tenant-local "today" (not the server UTC day) so a quote duplicated between
    // local midnight and the UTC rollover is dated the business's current day.
    const { timezone } = await this.tenantService.getLocale(tenantId);
    const todayIso = toBranchLocalInstant(new Date(), timezone)
      .toISOString()
      .slice(0, 10);
    const items: OrderItemDto[] = source.items.map((i) => ({
      branchLabTestId: i.branchLabTestId ?? undefined,
      branchLabPanelId: i.branchLabPanelId ?? undefined,
      direct: i.direct ?? undefined,
      discount: toNum(i.discount),
      outsourceCenterId: i.outsourceCenterId ?? undefined,
    }));
    // Carry the source's order-level totals onto a single fresh (unpaid) ledger row.
    const src0 = source.payments[0];
    const payments: OrderPaymentDto[] = src0
      ? [
          {
            totalAmount: toNum(src0.totalAmount),
            orderDiscount: toNum(src0.orderDiscount),
            netAmount: toNum(src0.netAmount),
            payableAmount:
              src0.payableAmount != null
                ? toNum(src0.payableAmount)
                : toNum(src0.netAmount),
            paidAmount: 0,
          },
        ]
      : [];

    const dto: CreateOrderDto = {
      status: OrderStatus.QUOTE,
      quotationStatus: QuotationStatus.DRAFT,
      orderDate: todayIso,
      orderType: source.orderType,
      billingType: source.billingType,
      isUrgentBill: source.isUrgentBill,
      isBillGenerated: source.isBillGenerated,
      isPregnant: source.isPregnant,
      patientId: source.patientId,
      ...(source.orderNotes ? { orderNotes: source.orderNotes } : {}),
      ...(source.billingDetails
        ? {
            billingDetails:
              source.billingDetails as unknown as BillingDetailsDto,
          }
        : {}),
      ...(source.referredByDoctorId
        ? { referredByDoctorId: source.referredByDoctorId }
        : {}),
      ...(source.referralPanelId
        ? { referralPanelId: source.referralPanelId }
        : {}),
      ...(source.b2bClient ? { b2bClient: source.b2bClient } : {}),
      ...(source.internalReferralId
        ? { internalReferralId: source.internalReferralId }
        : {}),
      ...(source.externalReferralId
        ? { externalReferralId: source.externalReferralId }
        : {}),
      ...(source.branchLabTestListId
        ? { branchLabTestListId: source.branchLabTestListId }
        : {}),
      ...(source.branchLabPanelListId
        ? { branchLabPanelListId: source.branchLabPanelListId }
        : {}),
      ...(source.branchRadiologyTestListId
        ? { branchRadiologyTestListId: source.branchRadiologyTestListId }
        : {}),
      ...(source.branchRadiologyPanelListId
        ? { branchRadiologyPanelListId: source.branchRadiologyPanelListId }
        : {}),
      ...(items.length ? { items } : {}),
      ...(payments.length ? { payments } : {}),
    };

    return this.create(tenantId, branchId, personId, dto);
  }

  /**
   * Whether an order saved now (with `status` as its effective status) bills its
   * lab-test lines at Emergency Price — Registration Settings → Emergency
   * Pricing, resolved by {@link EmergencyPricingService} for the order's branch.
   * Quotations and branch-less orders are never emergency-priced.
   * @param tenantId tenant scope
   * @param branchId the order's branch (null → false)
   * @param status the order's effective status after this save
   */
  private async resolveEmergencyPricingNow(
    tenantId: string,
    branchId: string | null,
    status: OrderStatus | undefined,
  ): Promise<boolean> {
    if (!branchId || status === OrderStatus.QUOTE) return false;
    const resolved = await this.emergencyPricingService.resolve(
      tenantId,
      branchId,
    );
    return resolved.active;
  }

  /**
   * Reject a save whose client-side pricing used a different emergency-pricing
   * state than the server's decision (e.g. the branch closed while the form was
   * open). A no-op when the client did not send `emergencyPricing`.
   * @throws EmergencyPricingChangedException (409)
   */
  private assertEmergencyPricingExpectation(
    expected: boolean | undefined,
    actual: boolean,
  ): void {
    if (expected !== undefined && expected !== actual) {
      throw new EmergencyPricingChangedException(expected, actual);
    }
  }

  /**
   * Load the list unit price (`listPrice`) for each item's branch lab test/panel,
   * keyed by that row id, so order items can snapshot a stable `unitPrice`. Direct
   * (free-text) items and unknown ids resolve to 0. Branch-scoped.
   * @param tenantId tenant scope
   * @param branchId active branch (null → no prices resolved)
   * @param items the order items to price
   * @param emergency whether the order is emergency-priced — lab tests then bill
   *   at their `emergencyPrice` when it is set (> 0), else their `listPrice`
   *   ({@link effectiveLabTestPrice}); panels have no emergency price
   */
  private async loadItemUnitPrices(
    tenantId: string,
    branchId: string | null,
    items: Array<{
      branchLabTestId?: string;
      branchLabPanelId?: string;
      branchRadiologyTestId?: string;
      branchRadiologyPanelId?: string;
    }>,
    emergency = false,
  ): Promise<Map<string, number>> {
    const prices = new Map<string, number>();
    if (!branchId || !items.length) {
      return prices;
    }
    const testIds = items
      .map((i) => i.branchLabTestId)
      .filter((v): v is string => Boolean(v));
    const panelIds = items
      .map((i) => i.branchLabPanelId)
      .filter((v): v is string => Boolean(v));
    const radTestIds = items
      .map((i) => i.branchRadiologyTestId)
      .filter((v): v is string => Boolean(v));
    const radPanelIds = items
      .map((i) => i.branchRadiologyPanelId)
      .filter((v): v is string => Boolean(v));
    const [tests, panels, radTests, radPanels] = await Promise.all([
      testIds.length
        ? this.prisma.branchLabTest.findMany({
            where: { id: { in: testIds }, tenantId, branchId, deletedAt: null },
            select: { id: true, listPrice: true, emergencyPrice: true },
          })
        : Promise.resolve([]),
      panelIds.length
        ? this.prisma.branchLabPanel.findMany({
            where: {
              id: { in: panelIds },
              tenantId,
              branchId,
              deletedAt: null,
            },
            select: { id: true, listPrice: true },
          })
        : Promise.resolve([]),
      radTestIds.length
        ? this.prisma.branchRadiologyTest.findMany({
            where: {
              id: { in: radTestIds },
              tenantId,
              branchId,
              deletedAt: null,
            },
            select: { id: true, listPrice: true },
          })
        : Promise.resolve([]),
      radPanelIds.length
        ? this.prisma.branchRadiologyPanel.findMany({
            where: {
              id: { in: radPanelIds },
              tenantId,
              branchId,
              deletedAt: null,
            },
            select: { id: true, listPrice: true },
          })
        : Promise.resolve([]),
    ]);
    for (const t of tests) {
      prices.set(
        t.id,
        effectiveLabTestPrice(t.listPrice, t.emergencyPrice, emergency),
      );
    }
    for (const p of panels) {
      prices.set(p.id, p.listPrice);
    }
    for (const t of radTests) {
      prices.set(t.id, t.listPrice);
    }
    for (const p of radPanels) {
      prices.set(p.id, p.listPrice);
    }
    return prices;
  }

  /** Prisma JSON value for a snapshot (`undefined` = leave the column NULL). */
  private snapshotJson(
    snap: CatalogSnapshot | undefined,
  ): Prisma.InputJsonValue | undefined {
    return snap ? (snap as unknown as Prisma.InputJsonValue) : undefined;
  }

  /**
   * Snapshot the catalogue test/panel behind each non-direct line as it is right
   * now (see {@link CatalogSnapshot}). Keyed by test/panel id. Direct lines and
   * ids that no longer resolve are simply absent (their column stays NULL).
   */
  private async loadCatalogSnapshots(
    tenantId: string,
    branchId: string | null,
    items: Array<{ branchLabTestId?: string; branchLabPanelId?: string }>,
  ): Promise<Map<string, CatalogSnapshot>> {
    const out = new Map<string, CatalogSnapshot>();
    if (!branchId || !items.length) return out;
    const testIds = items
      .map((i) => i.branchLabTestId)
      .filter((v): v is string => Boolean(v));
    const panelIds = items
      .map((i) => i.branchLabPanelId)
      .filter((v): v is string => Boolean(v));
    const [tests, panels] = await Promise.all([
      testIds.length
        ? this.prisma.branchLabTest.findMany({
            where: { id: { in: testIds }, tenantId, branchId, deletedAt: null },
          })
        : Promise.resolve([]),
      panelIds.length
        ? this.prisma.branchLabPanel.findMany({
            where: {
              id: { in: panelIds },
              tenantId,
              branchId,
              deletedAt: null,
            },
          })
        : Promise.resolve([]),
    ]);
    const now = new Date();
    for (const t of tests) out.set(t.id, buildTestSnapshot(t, now));
    for (const p of panels) out.set(p.id, buildPanelSnapshot(p, now));
    return out;
  }

  /**
   * Sum a patient's outstanding previous dues — the positive
   * `netAmount − paidAmount` balance across their active, non-cancelled orders
   * (`ORDER`/`APPOINTMENT`). Overpaid orders never offset others (each order is
   * floored at 0). Only orders the patient is answerable for count: an order billed
   * to a referral panel, or one on an active invoice, is left out
   * ({@link PATIENT_DUE_ORDER_SCOPE}).
   *
   * Scoping: pass `branchId` to total only the dues owed **at that branch** — this
   * is what every *money* path uses (the Create Order "Clear Previous Dues" cap,
   * the previous-dues gate, the overpayment guard, and the oldest-first
   * settlement), because dues are collected and cleared branch-by-branch. Omit
   * `branchId` for the **business-wide** figure (every branch in the tenant), used
   * only for the informational cross-business total.
   * @param tenantId tenant scope (RLS also isolates to this tenant)
   * @param patientId the patient to total
   * @param excludeOrderId an order to exclude (e.g. the one being finalized)
   * @param branchId when set, restrict to dues owed at this branch
   */
  private async getPatientOutstanding(
    tenantId: string,
    patientId: string,
    excludeOrderId?: string,
    branchId?: string | null,
  ): Promise<number> {
    const orders = await this.prisma.order.findMany({
      where: {
        tenantId,
        patientId,
        deletedAt: null,
        // Only finalized ORDER-status orders are "previous dues". An APPOINTMENT
        // is a draft booking whose payment is not yet collected, so its balance
        // must never count as a due (and never as its OWN due on check-in).
        status: OrderStatus.ORDER,
        // Only orders the patient is answerable for: not a panel's order, not an invoiced order.
        ...PATIENT_DUE_ORDER_SCOPE,
        ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
        ...(branchId ? { branchId } : {}),
      },
      select: {
        payments: {
          where: { deletedAt: null },
          select: {
            netAmount: true,
            paidAmount: true,
            refundAmount: true,
            refundCharge: true,
          },
        },
      },
    });
    let outstanding = 0;
    // What each order owes counts money already refunded as unpaid (`ledgerDue`).
    for (const o of orders) outstanding += ledgerDue(o.payments);
    return roundToTwoDecimalPlaces(outstanding);
  }

  /**
   * Public read for the Create Order screen: a patient's outstanding previous
   * dues, resolved both **at the active branch** (the figure that drives the
   * "Clear Previous Dues" cap and the previous-dues gate — dues are collected and
   * cleared per branch) and **business-wide** (an informational total across all
   * branches), plus a per-branch breakdown for the cross-branch dues modal.
   *
   * Cross-branch visibility is gated: when `includeAllBranches` is false (the
   * caller lacks `View cross-branch results`), the business-wide total collapses
   * to the active-branch figure and the breakdown contains only the active
   * branch, so other branches' dues are never leaked.
   * @param tenantId tenant scope (from JWT)
   * @param patientId the patient to total
   * @param currentBranchId the caller's active branch (dues collectable here)
   * @param includeAllBranches whether the caller may see other branches' dues
   * @param excludeOrderId an order to leave out (the one open on the Update Order screen),
   *   so its own balance is not shown as "previous dues"
   * @returns {@link PatientDuesResult} (amounts in the payment-ledger units)
   * @throws OrderPatientNotFoundException if the patient is not in the tenant
   */
  async getPatientDues(
    tenantId: string,
    patientId: string,
    currentBranchId: string | null,
    includeAllBranches: boolean,
    excludeOrderId?: string,
  ): Promise<PatientDuesResult> {
    await this.assertPatient(tenantId, patientId);

    // One pass over the patient's active, non-cancelled orders; group the
    // per-order balance (floored at 0) by branch. Only finalized ORDER-status
    // orders are dues — an APPOINTMENT is a draft booking (its payment is
    // collected at check-in, not at creation), so its balance is never a due.
    // The order being edited is excluded so its OWN unpaid balance is never
    // counted as the patient's "previous dues" — exactly what the finalize-time
    // previous-dues gate does (`assertBillingRules` passes the same
    // `excludeOrderId`), so the Create screen's figure and the gate always agree.
    const orders = await this.prisma.order.findMany({
      where: {
        tenantId,
        patientId,
        deletedAt: null,
        status: OrderStatus.ORDER,
        // Only orders the patient is answerable for: not a panel's order, not an invoiced order.
        ...PATIENT_DUE_ORDER_SCOPE,
        // The order being edited is not one of the patient's "previous" dues.
        ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
      },
      select: {
        branchId: true,
        orderDate: true,
        createdAt: true,
        payments: {
          where: { deletedAt: null },
          select: {
            netAmount: true,
            paidAmount: true,
            refundAmount: true,
            refundCharge: true,
          },
        },
      },
    });

    interface BranchAgg {
      totalDue: number;
      orderCount: number;
      oldestDueOrderDate: Date | null;
    }
    const byBranch = new Map<string, BranchAgg>();
    let businessWide = 0;
    let currentBranchDue = 0;
    for (const o of orders) {
      const due = ledgerDue(o.payments);
      if (due <= 0) continue;
      businessWide += due;
      if (o.branchId === currentBranchId) currentBranchDue += due;
      // Null-branch dues (tenant-level, not collectable at any location) count
      // toward the business-wide total but have no branch row in the breakdown.
      if (!o.branchId) continue;
      const anchor = o.orderDate ?? o.createdAt;
      const agg = byBranch.get(o.branchId) ?? {
        totalDue: 0,
        orderCount: 0,
        oldestDueOrderDate: null,
      };
      agg.totalDue += due;
      agg.orderCount += 1;
      if (!agg.oldestDueOrderDate || anchor < agg.oldestDueOrderDate) {
        agg.oldestDueOrderDate = anchor;
      }
      byBranch.set(o.branchId, agg);
    }

    const outstanding = roundToTwoDecimalPlaces(currentBranchDue);
    const businessWideOutstanding = roundToTwoDecimalPlaces(businessWide);

    // Resolve the branches to display. Without the cross-branch permission, only
    // the active branch is ever shown.
    const branchIds = includeAllBranches
      ? [...byBranch.keys()]
      : [...byBranch.keys()].filter((id) => id === currentBranchId);
    const branchMeta =
      branchIds.length > 0
        ? await this.prisma.branch.findMany({
            where: { tenantId, id: { in: branchIds } },
            select: { id: true, name: true, status: true, deletedAt: true },
          })
        : [];
    const metaById = new Map(branchMeta.map((b) => [b.id, b]));

    const branches: BranchDueRow[] = branchIds.map((id) => {
      const agg = byBranch.get(id) as BranchAgg;
      const meta = metaById.get(id);
      const isActive =
        meta != null && meta.status === BranchStatus.ACTIVE && !meta.deletedAt;
      return {
        branchId: id,
        branchName: meta?.name ?? 'Unknown branch',
        isActive,
        isCurrentBranch: id === currentBranchId,
        orderCount: agg.orderCount,
        totalDue: roundToTwoDecimalPlaces(agg.totalDue),
        oldestDueOrderDate: agg.oldestDueOrderDate,
      };
    });
    // Active branch pinned to the top; the rest by descending due amount.
    branches.sort((a, b) => {
      if (a.isCurrentBranch !== b.isCurrentBranch)
        return a.isCurrentBranch ? -1 : 1;
      return b.totalDue - a.totalDue;
    });

    return {
      outstanding,
      businessWideOutstanding: includeAllBranches
        ? businessWideOutstanding
        : outstanding,
      branches,
    };
  }

  /**
   * Enforce the branch's **Previous Dues & Partial Billing** rules (Registration
   * Settings → Charges & Deductions) when an order is finalized. A no-op unless
   * `status = ORDER` and a branch is in context.
   *
   * Previous dues: when the patient still owes money and the branch does NOT
   * allow ordering without clearing dues, at least
   * `ceil(outstanding × MinimumPreviousDuesPercentToClear%)` must be cleared on
   * this order (a configured percentage of 0 falls back to the full outstanding).
   *
   * Partial billing: when partial billing is disabled the full `netAmount` must
   * be collected; when enabled, at least `MinimumPercentOfNetAmountToProceed`%
   * of the net must be collected.
   *
   * @throws PreviousDuesNotClearedException if the dues gate is not satisfied
   * @throws FullPaymentRequiredException if full payment is required but missing
   * @throws PartialPaymentBelowMinimumException if the paid amount is below the
   *   configured minimum percentage of the net amount
   */
  private async assertBillingRules(params: {
    tenantId: string;
    branchId: string | null;
    status: OrderStatus | undefined;
    patientId: string;
    payments:
      | Array<{ netAmount?: number | null; paidAmount?: number | null }>
      | undefined;
    previousDuesCleared: number;
    excludeOrderId?: string;
    /** Pre-fetched branch settings — supplied by the caller to avoid a second
     *  fetch (falls back to loading them when omitted). */
    settings?: RegistrationSetting | null;
    /** Whether the order carries any discount (order-level or per-line) — gates
     *  the "Allow Partial Billing of Discounted Order" rule. */
    hasDiscount?: boolean;
  }): Promise<void> {
    const {
      tenantId,
      branchId,
      status,
      patientId,
      payments,
      previousDuesCleared,
      excludeOrderId,
      hasDiscount = false,
    } = params;
    if (status !== OrderStatus.ORDER || !branchId) return;

    // A deactivated branch is never an eligible location for finalizing an order
    // or collecting/clearing dues — hard-block it here (the single chokepoint for
    // ORDER finalization, which is also where previous-dues clearing happens).
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, tenantId },
      select: { status: true, deletedAt: true },
    });
    if (!branch || branch.deletedAt || branch.status !== BranchStatus.ACTIVE) {
      throw new BranchInactiveException(branchId);
    }

    const settings =
      params.settings ??
      (await this.registrationSettingsService.getForBranch(tenantId, branchId));

    // ── Previous-dues gate ──
    // Compute the outstanding balance whenever it could matter — either the
    // branch enforces clearing, or the caller is clearing something (which we
    // must bound against what's actually owed).
    const duesGateActive =
      !settings.ChargesAndDeductions_AllowOrderWithoutClearingPreviousDues;
    if (duesGateActive || previousDuesCleared > 0) {
      // Branch-scoped: the gate and the clear-dues cap consider ONLY dues owed at
      // this branch. Dues at other branches never block an order here and must be
      // collected at the branch that owns them.
      const outstanding = await this.getPatientOutstanding(
        tenantId,
        patientId,
        excludeOrderId,
        branchId,
      );
      // Can't clear more dues than are owed (settlement is capped at the balance).
      if (previousDuesCleared > outstanding) {
        throw new PreviousDuesOverpaymentException(
          outstanding,
          previousDuesCleared,
        );
      }
      if (duesGateActive && outstanding > 0) {
        const minPercent =
          settings.ChargesAndDeductions_MinimumPreviousDuesPercentToClear;
        // Toggle OFF ⇒ the full outstanding must be cleared by default; a
        // positive configured percentage relaxes it to that share of the
        // outstanding balance (e.g. 50% of ₹1000 ⇒ ₹500, rounded up and capped
        // at what's owed). A percentage of 0 means "no explicit minimum" — not
        // "clear nothing" — so it falls back to full clearance.
        const required =
          minPercent > 0
            ? Math.min(outstanding, Math.ceil((outstanding * minPercent) / 100))
            : outstanding;
        if (previousDuesCleared < required) {
          throw new PreviousDuesNotClearedException(
            outstanding,
            required,
            previousDuesCleared,
          );
        }
      }
    }

    // ── Partial-billing gate ──
    const net = (payments ?? []).reduce((s, p) => s + (p.netAmount ?? 0), 0);
    const paid = (payments ?? []).reduce((s, p) => s + (p.paidAmount ?? 0), 0);
    if (net > 0) {
      if (!settings.ChargesAndDeductions_AllowPartialBilling) {
        if (paid < net) {
          throw new FullPaymentRequiredException(net, paid);
        }
      } else if (
        hasDiscount &&
        !settings.ChargesAndDeductions_AllowPartialBillingOfDiscountedOrder
      ) {
        // Partial billing is on, but not for discounted orders — a discounted
        // order must still be paid in full.
        if (paid < net) {
          throw new PartialBillingNotAllowedForDiscountedOrderException(
            net,
            paid,
          );
        }
      } else {
        const minPercent =
          settings.ChargesAndDeductions_MinimumPercentOfNetAmountToProceed;
        const minRequired = Math.ceil((net * minPercent) / 100);
        if (paid < minRequired) {
          throw new PartialPaymentBelowMinimumException(
            net,
            paid,
            minPercent,
            minRequired,
          );
        }
      }
    }
  }

  /**
   * Whether an order carries any discount — an order-level discount (on the
   * first payment row) or any per-line item discount. Used to gate the
   * "Allow Partial Billing of Discounted Order" rule.
   */
  private orderHasDiscount(
    items: OrderItemDto[],
    payments: DiscountTdsPaymentRow[] | undefined,
  ): boolean {
    const lineDiscount = items.reduce((s, i) => s + (i.discount ?? 0), 0);
    const orderDiscount = payments?.[0]?.orderDiscount ?? 0;
    return lineDiscount > 0 || orderDiscount > 0;
  }

  /**
   * The current money aggregate for an order — total discount (order-level +
   * per-line), TDS, and paid amount — read from the stored order. Used by the
   * controller to diff against an incoming update so a money-field permission is
   * only enforced when the caller actually raises a discount/TDS or changes the
   * paid amount (resending an unchanged value is never blocked).
   */
  async getMoneyAggregate(
    id: string,
    tenantId: string,
  ): Promise<{ discount: number; tds: number; paid: number }> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        items: { where: { deletedAt: null }, select: { discount: true } },
        payments: {
          where: { deletedAt: null },
          select: { orderDiscount: true, tdsDeduction: true, paidAmount: true },
        },
      },
    });
    if (!order) return { discount: 0, tds: 0, paid: 0 };
    const lineDiscount = order.items.reduce((s, i) => s + toNum(i.discount), 0);
    const orderDiscount = toNum(order.payments[0]?.orderDiscount);
    const tds = toNum(order.payments[0]?.tdsDeduction);
    const paid = order.payments.reduce((s, p) => s + toNum(p.paidAmount), 0);
    return { discount: lineDiscount + orderDiscount, tds, paid };
  }

  /**
   * Read the stored external order id (the editable "Order ID" field) so the
   * controller can diff it against an incoming update and enforce the
   * `Update order ID` permission only when the value actually changes. Returns
   * `null` when the order has no external id or does not exist.
   */
  async getExternalOrderId(
    id: string,
    tenantId: string,
  ): Promise<string | null> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { externalOrderId: true },
    });
    return order?.externalOrderId ?? null;
  }

  /**
   * Enforce the branch's **TDS & Discount** rules (Registration Settings →
   * Charges & Deductions) when finalizing a real order (`status = ORDER`) at a
   * branch. Everything is computed from the server-side `itemPrices` (never a
   * client-supplied net), mirroring the frontend gating so the API is secure
   * even if the UI is bypassed. DRAFT/QUOTE/APPOINTMENT are exempt.
   *
   * - **Order discount** (first payment row's `orderDiscount`): rejected when
   *   order-level discounts are disabled (Allow Discounts off, or the active
   *   discount mode is Line-only); otherwise its effective percentage of the
   *   items subtotal must fall within `[Minimum, Maximum] Discount %`.
   * - **Line-item discount** (per item): rejected when line discounts are
   *   disabled; otherwise each item's effective percentage of its price must
   *   fall within `[Minimum, Maximum] Line Item Discount %`.
   * - **TDS** (first payment row's `tdsDeduction`): rejected when TDS is not
   *   applicable; otherwise its effective percentage of the net amount must
   *   fall within `[Minimum, Maximum] TDS %`.
   *
   * A percentage bound applies only when a discount/TDS is actually applied
   * (amount > 0); a zero value is always allowed.
   *
   * @throws OrderDiscountNotAllowedException / OrderDiscountOutOfRangeException
   * @throws LineItemDiscountNotAllowedException / LineItemDiscountOutOfRangeException
   * @throws TdsNotApplicableException / TdsOutOfRangeException
   */
  assertDiscountAndTdsRules(params: {
    status: OrderStatus | undefined;
    branchId: string | null;
    settings: RegistrationSetting | null;
    items: OrderItemDto[];
    payments: DiscountTdsPaymentRow[] | undefined;
    itemPrices: Map<string, number>;
  }): void {
    const { status, branchId, settings, items, payments, itemPrices } = params;
    if (status !== OrderStatus.ORDER || !branchId || !settings) return;

    // Small tolerance so a legitimately at-the-boundary percentage isn't
    // rejected by floating-point noise (e.g. 20.0000001% for a 20% max).
    const EPS = 0.01;

    // Resolve capabilities from the settings (mirror of the frontend logic).
    const anyModeSet =
      settings.ChargesAndDeductions_AllowOrderDiscountOnly ||
      settings.ChargesAndDeductions_AllowLineDiscountOnly ||
      settings.ChargesAndDeductions_AllowBothOrderAndLineDiscount;
    const orderModeOk =
      settings.ChargesAndDeductions_AllowBothOrderAndLineDiscount ||
      settings.ChargesAndDeductions_AllowOrderDiscountOnly ||
      !anyModeSet;
    const lineModeOk =
      settings.ChargesAndDeductions_AllowBothOrderAndLineDiscount ||
      settings.ChargesAndDeductions_AllowLineDiscountOnly ||
      !anyModeSet;
    const orderDiscountEnabled =
      settings.ChargesAndDeductions_AllowDiscounts && orderModeOk;
    const lineDiscountEnabled =
      settings.ChargesAndDeductions_AllowLineItemDiscount && lineModeOk;

    // ── Line-item discounts (also accumulates the items subtotal + line total
    //    used by the order-discount / TDS bases below). ──
    const minLine =
      settings.ChargesAndDeductions_MinimumLineItemDiscountPercent;
    const maxLine =
      settings.ChargesAndDeductions_MaximumLineItemDiscountPercent;
    let itemsGross = 0;
    let lineDiscountTotal = 0;
    for (const item of items) {
      const key = item.branchLabTestId ?? item.branchLabPanelId ?? '';
      const price = item.direct
        ? (item.unitPrice ?? 0)
        : (itemPrices.get(key) ?? 0);
      itemsGross += price;
      const discount = item.discount ?? 0;
      lineDiscountTotal += discount;
      if (discount <= 0) continue;
      // NOTE: the per-test "Allow Discounts" flag is enforced in the FRONTEND
      // only (the per-item discount input is hidden for a non-discountable test).
      // There is intentionally no server-side per-test discount gate here, so an
      // order-level discount never trips a per-test rule.
      if (!lineDiscountEnabled) throw new LineItemDiscountNotAllowedException();
      // Effective percentage: use the typed PERCENT value directly, else derive
      // it from the amount and the line's price. A discount on a zero-price
      // line (e.g. a direct entry with no unitPrice) with an AMOUNT mode can't
      // be expressed as a %, so the range check is skipped (the allow-flag
      // above still applies).
      let pct: number | null = null;
      if (
        item.discountMode === DiscountMode.PERCENT &&
        item.discountValue != null
      ) {
        pct = item.discountValue;
      } else if (price > 0) {
        pct = (discount / price) * 100;
      }
      if (pct != null && (pct < minLine - EPS || pct > maxLine + EPS)) {
        throw new LineItemDiscountOutOfRangeException(
          minLine,
          maxLine,
          Math.round(pct * 100) / 100,
          key || item.direct || 'item',
        );
      }
    }

    // ── Order-level discount (first payment row) ──
    const orderDiscount = payments?.[0]?.orderDiscount ?? 0;
    if (orderDiscount > 0) {
      if (!orderDiscountEnabled) throw new OrderDiscountNotAllowedException();
      const minOrder = settings.ChargesAndDeductions_MinimumDiscountPercent;
      const maxOrder = settings.ChargesAndDeductions_MaximumDiscountPercent;
      // No positive base to compute a percentage against ⇒ a discount can't be
      // valid.
      if (itemsGross <= 0) throw new OrderDiscountNotAllowedException();
      const pct = (orderDiscount / itemsGross) * 100;
      if (pct < minOrder - EPS || pct > maxOrder + EPS) {
        throw new OrderDiscountOutOfRangeException(
          minOrder,
          maxOrder,
          Math.round(pct * 100) / 100,
        );
      }
    }

    // ── TDS (first payment row), computed against the net amount ──
    const tds = payments?.[0]?.tdsDeduction ?? 0;
    if (tds > 0) {
      if (!settings.ChargesAndDeductions_TdsApplicable) {
        throw new TdsNotApplicableException();
      }
      const minTds = settings.ChargesAndDeductions_MinimumTdsPercent;
      const maxTds = settings.ChargesAndDeductions_MaximumTdsPercent;
      const net = Math.max(itemsGross - lineDiscountTotal - orderDiscount, 0);
      if (net <= 0) throw new TdsOutOfRangeException(minTds, maxTds, 0);
      const pct = (tds / net) * 100;
      if (pct < minTds - EPS || pct > maxTds + EPS) {
        throw new TdsOutOfRangeException(
          minTds,
          maxTds,
          Math.round(pct * 100) / 100,
        );
      }
    }
  }

  /**
   * Apply an amount collected toward a patient's **previous dues** across their
   * outstanding orders, **oldest first**, inside the given transaction. For each
   * order with a positive balance (from oldest `orderDate`, then `createdAt`), a
   * settlement `PaymentDetails` row is written (a pure payment: `paidAmount =
   * applied`, no net) referencing the new order, and the settled order's
   * `paymentStatus` is recomputed — so the patient's outstanding drops
   * immediately. Runs in the same transaction as the new order so settlement and
   * the order commit (or roll back) together.
   *
   * The caller has already validated (`assertBillingRules`) that `amount` never
   * exceeds the outstanding balance, so any tiny rounding remainder is a no-op. That check
   * ran BEFORE the lock below: if another save cleared some of the same dues in between,
   * the part of `amount` that finds nothing to pay is refused (422
   * `PREVIOUS_DUES_OVERPAYMENT`, which rolls back the whole save), never dropped silently.
   *
   * Settlement is **branch-scoped**: the cleared amount pays down only the
   * patient's oldest outstanding orders **at `branchId`** (the branch collecting
   * the dues), matching the branch-scoped gate/cap that bounded `amount`. Dues at
   * other branches are left for those branches to collect.
   *
   * @param tx active transaction client
   * @param tenantId tenant scope
   * @param patientId the patient whose dues are being settled
   * @param amount amount to apply (same integer units as the ledger)
   * @param newOrderId the order driving the settlement (excluded from allocation)
   * @param newOrderCode the new order's code, recorded as the settlement reference
   * @param paymentMode mode the dues were collected under (the new order's mode)
   * @param paymentDate when the dues were collected
   * @param personId the staff person recording the settlement
   * @param branchId the branch collecting the dues (settlement is scoped to it)
   */
  private async settlePreviousDuesInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    patientId: string,
    amount: number,
    newOrderId: string,
    newOrderCode: string,
    paymentMode: PaymentMode,
    paymentDate: Date,
    personId: string | null,
    branchId: string,
  ): Promise<void> {
    if (amount <= 0) return;
    // Lock the orders this payment can land on (those still owing something) BEFORE reading their balances,
    // always in the same order so two settlements never wait on each other in a circle. Two orders cleared
    // at the same moment would otherwise both read the same balance and both pay it: more than is owed.
    // Only orders with a balance are locked: they are exactly the ones written below, so this adds no wait
    // on orders that are merely the patient's other paid orders.
    // The same orders as the dues total: a panel's order and an invoiced order are never paid from the patient's dues.
    await tx.$queryRaw`SELECT o.id FROM orders o WHERE o.tenant_id = ${tenantId} AND o.patient_id = ${patientId} AND o.branch_id = ${branchId} AND o.id <> ${newOrderId} AND o.status::text = 'ORDER' AND o.deleted_at IS NULL ${patientDueScopeSql(tenantId)} AND COALESCE((SELECT SUM(p.net_amount) - GREATEST(SUM(p.paid_amount) - SUM(p.refund_amount) - SUM(p.refund_charge), 0) FROM payment_details p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) > 0 ORDER BY o.order_date ASC, o.created_at ASC, o.id ASC FOR UPDATE OF o`;
    const orders = await tx.order.findMany({
      where: {
        tenantId,
        patientId,
        deletedAt: null,
        id: { not: newOrderId },
        // Settlement is branch-scoped: the cleared amount only pays down the
        // patient's outstanding orders AT THIS BRANCH (matching the gate/cap that
        // bounded what could be cleared). Other branches' dues are untouched.
        branchId,
        // Only finalized ORDER-status orders carry dues to settle — appointments
        // are draft bookings and are never paid down via previous-dues clearing.
        status: OrderStatus.ORDER,
        // A panel's order and an invoiced order are never paid from the patient's dues.
        ...PATIENT_DUE_ORDER_SCOPE,
      },
      orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        branchId: true,
        payments: {
          where: { deletedAt: null },
          select: {
            netAmount: true,
            paidAmount: true,
            refundAmount: true,
            refundCharge: true,
          },
        },
      },
    });

    let remaining = amount;
    for (const o of orders) {
      if (remaining <= 0) break;
      const net = o.payments.reduce((s, p) => s + toNum(p.netAmount), 0);
      // What is still paid after refunds (the same rule as the dues total), so a refunded payment is owed again.
      const paid = Math.max(
        0,
        o.payments.reduce((s, p) => s + toNum(p.paidAmount), 0) -
          o.payments.reduce((s, p) => s + toNum(p.refundAmount), 0) -
          o.payments.reduce((s, p) => s + toNum(p.refundCharge), 0),
      );
      const balance = net - paid;
      if (balance <= 0) continue;
      const applied = Math.min(balance, remaining);
      await tx.paymentDetails.create({
        data: {
          tenantId,
          // Tag the settlement row with the SETTLED order's own branch, not the
          // new order's — the payment belongs to that order at that location.
          branchId: o.branchId,
          orderId: o.id,
          paidAmount: applied,
          remainingBalance: Math.max(balance - applied, 0),
          hasClearedPreviousDues: true,
          paymentMode,
          paymentDate,
          collectedBy: personId,
          reference: newOrderCode,
          notes: `Previous dues settled via order ${newOrderCode}`,
          // Settling an already-finalized order's outstanding balance is a later
          // bill payment (the settled order is status ORDER, never an appointment).
          transactionType: TransactionType.BILL,
        },
      });
      await tx.order.update({
        where: { id: o.id },
        data: { paymentStatus: derivePaymentStatus(net, paid + applied) },
      });
      await recomputeBillStatusInTx(tx, tenantId, o.id);
      remaining -= applied;
    }
    // The caller checked `amount` against what was owed BEFORE this lock. If another save cleared some of it in the meantime,
    // part of this amount found nothing to pay. Never drop it silently (the money would be on no order): refuse, which rolls
    // back the whole save so staff can look again. Only a rounding crumb is allowed to remain.
    if (remaining > 0.009) {
      throw new PreviousDuesOverpaymentException(
        roundToTwoDecimalPlaces(amount - remaining),
        amount,
      );
    }
  }

  /**
   * The payment mode a previous-dues settlement should be recorded under —
   * the new order's primary (first) payment mode, defaulting to CASH.
   */
  private settlementPaymentMode(
    payments: OrderPaymentDto[] | undefined,
  ): PaymentMode {
    return (
      payments?.find((p) => p.paymentMode)?.paymentMode ?? PaymentMode.CASH
    );
  }

  /**
   * Fetch one order fully composed (patient, items, sections, payments), scoped
   * to the caller's tenant.
   * @param id order id
   * @param tenantId tenant scope
   * @throws OrderNotFoundException if missing/soft-deleted/other tenant
   */
  /**
   * Lock the order row (`FOR UPDATE`) and return its Order Audit Trail snapshot,
   * so the diff written at the end of the caller's transaction starts from a
   * state no concurrent save can change underneath it.
   */
  private async lockedAuditSnapshot(
    tx: Prisma.TransactionClient,
    tenantId: string,
    id: string,
  ) {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${id} AND tenant_id = ${tenantId} FOR UPDATE`;
    return (await this.orderAuditTrail?.snapshot(tx, tenantId, id)) ?? null;
  }

  /**
   * An order's Audit Trail (every recorded change, newest first). Same access
   * rule as reading the order: tenant scope + B2B panel isolation.
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   * @throws ReferralPanelAccessDeniedException for another panel's order
   */
  async getAuditTrail(
    id: string,
    tenantId: string,
  ): Promise<OrderAuditTrailResponse> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        id: true,
        orderCode: true,
        referralPanelId: true,
        patient: {
          select: { firstName: true, middleName: true, lastName: true },
        },
      },
    });
    if (!order) {
      throw new OrderNotFoundException(id);
    }
    assertOrderPanelOwnership(order, getReferralPanelId());
    const patientName =
      [
        order.patient?.firstName,
        order.patient?.middleName,
        order.patient?.lastName,
      ]
        .filter((p) => p?.trim())
        .join(' ') || null;
    const summary = { id: order.id, orderCode: order.orderCode, patientName };
    if (!this.orderAuditTrail) return { order: summary, entries: [] };
    return this.orderAuditTrail.list(tenantId, summary);
  }

  async findById(id: string, tenantId: string): Promise<OrderWithRelations> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      include: ORDER_INCLUDE,
    });
    if (!order) {
      throw new OrderNotFoundException(id);
    }
    // B2B Referral Panel isolation: block reading another panel's order by id.
    assertOrderPanelOwnership(order, getReferralPanelId());
    // Invoice-lock status: exposed on every composed-order response (get-one,
    // create, update, cancel, …), all of which funnel through here.
    const invoiceCodes = await this.invoicedOrderCodes(tenantId, [id]);
    const cancelBlocked = await this.cancelBlockedReasons(tenantId, [id]);
    const removeBlockedItemIds = await this.removeBlockedItemIds(
      tenantId,
      order.items.filter((i) => !i.deletedAt).map((i) => i.id),
    );
    // Authoritative billing rollups — the SAME derivation the Billings list uses
    // (`findAll` → `billingRollups`), so the detail response (and thus the Order
    // Overview) always matches the list. Without these, consumers fall back to a
    // raw Σ of the payment ledger, which goes stale relative to the items after a
    // test is added/removed.
    const { grossAmount, discountAmount, netAmount, paidAmount } =
      this.billingRollups(order.payments, order.items);
    // "Prices not synced" notice: some priced line was last reconciled against a
    // different list than the order's current one (a Referral Panel change left it on
    // the old list until Sync price is run). Derived from stored data, no flag.
    const priceSyncPending = order.items.some((i) => {
      const kind = i.branchLabTestId
        ? 'TEST'
        : i.branchLabPanelId
          ? 'PANEL'
          : 'DIRECT';
      return !isLineSynced({
        kind,
        priceReviewedListId: i.priceReviewedListId,
        rateListId: i.rateListId,
        rowListId: i.branchLabTest?.listId ?? i.branchLabPanel?.listId ?? null,
        orderListId:
          kind === 'PANEL'
            ? order.branchLabPanelListId
            : order.branchLabTestListId,
      });
    });
    // The Patient Category the order was priced with (a logical ref, no relation): its
    // name, so the edit form can show it and re-resolve the lists with the same category.
    const ptCategory = order.ptCategoryId
      ? await this.prisma.ptCategory.findFirst({
          where: { id: order.ptCategoryId, tenantId, deletedAt: null },
          select: { id: true, categoryName: true },
        })
      : null;
    return {
      ...order,
      grossAmount,
      discountAmount,
      netAmount,
      paidAmount,
      hasInvoice: invoiceCodes.has(id),
      invoiceCode: invoiceCodes.get(id) ?? null,
      // Item-derived module sections — same classification as the list, so the
      // Billing detail view / Order Overview label the module consistently.
      sections: deriveOrderSections(order.items, order.opd != null),
      cancelBlockedReason: cancelBlocked.get(id) ?? null,
      removeBlockedItemIds,
      priceSyncPending,
      ptCategory,
    };
  }

  /**
   * Resolve a combined order's CHILD sub-orders as fully-composed orders. The
   * `id` may be the PARENT order or either CHILD — both resolve to the same
   * parent, and all of its active children are returned (DIAGNOSTICS first, then
   * RADIOLOGY), each via {@link findById} so the combined Order Overview gets the
   * same rich shape (items, sections, billing rollups, payments) it uses for a
   * standalone order. Returns an empty array for a STANDALONE order.
   * @param id a parent or child order id
   * @param tenantId tenant scope (from JWT)
   * @returns the parent's child sub-orders, fully composed
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   */
  async findSubOrders(
    id: string,
    tenantId: string,
  ): Promise<OrderWithRelations[]> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, orderKind: true, parentOrderId: true },
    });
    if (!order) {
      throw new OrderNotFoundException(id);
    }
    const parentId =
      order.orderKind === OrderKind.CHILD && order.parentOrderId
        ? order.parentOrderId
        : order.id;
    const children = await this.prisma.order.findMany({
      where: {
        parentOrderId: parentId,
        tenantId,
        deletedAt: null,
      },
      select: { id: true, section: true },
      orderBy: { section: 'asc' }, // DIAGNOSTICS before RADIOLOGY
    });
    return Promise.all(children.map((c) => this.findById(c.id, tenantId)));
  }

  // ── Order Overview notes (Order / Sample / Tech tabs) ───────────────────────
  //
  // Append-only note history keyed to the order. Mirrors the lab-report notes
  // feature (LABORATORY.docx §4.2) but attached to the order, so notes can be
  // added from the Order Overview page the moment an order is created. The
  // SAMPLE stream additionally merges the order's accession sample notes
  // (read-only) so the two histories connect.

  /**
   * Add a note to an order (Order Overview → Order / Sample / Tech tab). Creates
   * one append-only `OrderNote` row — existing notes are never overwritten.
   * @param id order id
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from the active profile), stored on the note
   * @param actorId author `Person.id` (from JWT)
   * @param dto category + body
   * @returns the created note in the unified `OrderNoteView` shape
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   */
  async createNote(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: CreateOrderNoteDto,
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderNoteView> {
    await this.assertOrderExists(id, tenantId);
    // The note and its Order Audit Trail row are written together.
    const note = await this.prisma.withTenant(tenantId, async (tx) => {
      const created = await tx.orderNote.create({
        data: {
          tenantId,
          branchId,
          orderId: id,
          category: dto.category,
          body: dto.body,
          createdBy: actorId,
        },
      });
      const order = await tx.order.findFirst({
        where: { id, tenantId },
        select: { orderCode: true },
      });
      if (order) {
        await this.orderAuditTrail?.recordInTx(tx, {
          tenantId,
          actor: auditActor ?? { personId: actorId, branchId },
          orderId: id,
          orderCode: order.orderCode,
          event: 'NOTE_ADDED',
          changes: [noteAuditChange(dto.category, dto.body)],
        });
      }
      return created;
    });
    const nameById = await this.resolveActorNames([note.createdBy]);
    return {
      id: note.id,
      category: note.category,
      body: note.body,
      createdByName: nameById.get(note.createdBy) ?? note.createdBy,
      createdAt: note.createdAt,
      source: 'ORDER',
      readonly: false,
    };
  }

  /**
   * The order's notification history — the Share & Inform popup's "Past
   * Notifications": every Email / SMS / WhatsApp sent about this order (manual
   * shares of the report / bill / TRF / quote / appointment and the automatic
   * order notifications), newest first, without attachment payloads.
   * @param id order id
   * @param tenantId tenant scope (from JWT)
   * @param query offset pagination
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   * @throws ReferralPanelAccessDeniedException if a B2B panel session asks for
   *   another panel's order
   */
  async findNotifications(
    id: string,
    tenantId: string,
    query: PaginationQueryDto,
  ): Promise<PaginatedResult<OrderNotificationView>> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, referralPanelId: true },
    });
    if (!order) {
      throw new OrderNotFoundException(id);
    }
    // B2B Referral Panel isolation: same rule as reading the order itself.
    assertOrderPanelOwnership(order, getReferralPanelId());
    return this.shareService.listOrderNotifications(tenantId, id, query);
  }

  /**
   * List an order's notes, newest-first. Without `category`, returns all three
   * tabs' notes together. Each stream also merges, read-only, the notes the
   * Technician Reporting screen saved on the order's reports in the same category
   * (`LabReportNote`), and the SAMPLE stream (requested explicitly or as part of
   * the unfiltered set) the order's accession sample notes, so every tab shows the
   * order's complete history wherever a note was written. `noteCountsByOrder`
   * counts exactly these rows (the Order Console's notes icons).
   *
   * With `sampleId` (the In-House list's per-sample notes icons) the list is
   * narrowed to that sample: the Technician notes of the reports that use it,
   * its own accession notes, and every Order Overview note - those are saved
   * against the whole order (no sample), so they belong to every sample of it.
   * `noteCountsBySample` counts exactly these rows. A sample that is not a live
   * sample of this order gets an empty list.
   * @param id order id
   * @param tenantId tenant scope (from JWT)
   * @param query optional category and sample filters
   * @returns notes in the unified `OrderNoteView` shape, `createdAt` descending
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   */
  async findNotes(
    id: string,
    tenantId: string,
    query: ListOrderNotesDto,
  ): Promise<OrderNoteView[]> {
    await this.assertOrderExists(id, tenantId);
    if (
      query.sampleId &&
      !(await this.isLiveOrderSample(id, tenantId, query.sampleId))
    ) {
      return [];
    }
    const rows = await this.prisma.orderNote.findMany({
      where: {
        orderId: id,
        tenantId,
        ...(query.category ? { category: query.category } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
    const nameById = await this.resolveActorNames(rows.map((r) => r.createdBy));
    const notes: OrderNoteView[] = rows.map((r) => ({
      id: r.id,
      category: r.category,
      body: r.body,
      createdByName: nameById.get(r.createdBy) ?? r.createdBy,
      createdAt: r.createdAt,
      source: 'ORDER',
      readonly: false,
    }));

    notes.push(
      ...(await this.loadOrderLabReportNotes(
        id,
        tenantId,
        query.category,
        query.sampleId,
      )),
    );
    if (!query.category || query.category === 'SAMPLE') {
      notes.push(
        ...(await this.loadOrderSampleNotes(id, tenantId, query.sampleId)),
      );
    }

    notes.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return notes;
  }

  /** Whether `sampleId` is a live sample of the order (the `sampleId` notes filter). */
  private async isLiveOrderSample(
    orderId: string,
    tenantId: string,
    sampleId: string,
  ): Promise<boolean> {
    const sample = await this.prisma.orderSample.findFirst({
      where: { id: sampleId, orderId, tenantId, deletedAt: null },
      select: { id: true },
    });
    return sample !== null;
  }

  /**
   * The read-only Technician Reporting notes (Order / Sample / Tech Notes,
   * `POST /lab-reports/:id/notes`) on any live report of the order, in the
   * `OrderNoteView` shape. Each is tagged with the test (and its sample) it was
   * written on, since the stream is order-wide. With `sampleId`, only the notes
   * of the reports that use that sample (`reportSampleLinks`).
   */
  private async loadOrderLabReportNotes(
    orderId: string,
    tenantId: string,
    category?: OrderNoteCategoryValue,
    sampleId?: string,
  ): Promise<OrderNoteView[]> {
    const allRows = await this.prisma.labReportNote.findMany({
      where: labReportNotesForOrdersWhere(tenantId, [orderId], category),
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        category: true,
        body: true,
        createdBy: true,
        createdAt: true,
        labReportId: true,
      },
    });
    let rows = allRows;
    if (sampleId && rows.length > 0) {
      const links = await reportSampleLinks(
        this.prisma,
        tenantId,
        rows.map((r) => r.labReportId),
      );
      rows = rows.filter((r) => links.get(r.labReportId)?.has(sampleId));
    }
    if (rows.length === 0) return [];

    const [nameById, labelByReport] = await Promise.all([
      this.resolveActorNames(rows.map((r) => r.createdBy)),
      resolveReportLabels(
        this.prisma,
        tenantId,
        rows.map((r) => r.labReportId),
      ),
    ]);
    return rows.map((r) => ({
      id: r.id,
      category: r.category as OrderNoteCategoryValue,
      body: r.body,
      createdByName: nameById.get(r.createdBy) ?? r.createdBy,
      createdAt: r.createdAt,
      source: 'LAB_REPORT' as const,
      readonly: true,
      testName: labelByReport.get(r.labReportId)?.testName ?? null,
      sampleLabel: labelByReport.get(r.labReportId)?.sampleLabel ?? null,
    }));
  }

  /**
   * Per-order counts of what {@link findNotes} lists for each category - the
   * Order Console's notes icons (`GET /orders?includeNoteCounts=true`). Three
   * queries for the whole page: Order Overview notes, Technician Reporting notes
   * and (SAMPLE only) accession sample notes.
   * @param tenantId tenant scope
   * @param orderIds the page's order ids (may be empty)
   * @returns map orderId → counts; every requested id is present
   */
  private async noteCountsByOrder(
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, NoteCounts>> {
    const result = new Map<string, NoteCounts>(
      orderIds.map((id) => [id, emptyNoteCounts()]),
    );
    if (orderIds.length === 0) return result;

    const [orderNotes, labReportNotes, accessionNotes] = await Promise.all([
      this.prisma.orderNote.groupBy({
        by: ['orderId', 'category'],
        where: { tenantId, orderId: { in: orderIds } },
        _count: { _all: true },
      }),
      this.prisma.labReportNote.findMany({
        where: labReportNotesForOrdersWhere(tenantId, orderIds),
        select: {
          category: true,
          labReport: { select: { orderItem: { select: { orderId: true } } } },
        },
      }),
      this.prisma.orderSampleStatusHistory.findMany({
        where: accessionSampleNotesWhere(tenantId, orderIds),
        select: { sample: { select: { orderId: true } } },
      }),
    ]);

    const add = (orderId: string, category: string, n = 1) => {
      const counts = result.get(orderId);
      if (counts && category in counts) {
        counts[category as keyof NoteCounts] += n;
      }
    };
    for (const g of orderNotes) add(g.orderId, g.category, g._count._all);
    for (const n of labReportNotes) {
      add(n.labReport.orderItem.orderId, n.category);
    }
    for (const h of accessionNotes) add(h.sample.orderId, 'SAMPLE');
    return result;
  }

  /**
   * Loads the read-only accession sample notes for an order — every
   * `OrderSampleStatusHistory` row (with a note) across the order's samples, mapped
   * into the SAMPLE `OrderNoteView` shape. These come from the accession page's
   * Collect Sample / status-update actions (CLAUDE.md §4 accession flow). With
   * `sampleId`, only that sample's notes.
   */
  private async loadOrderSampleNotes(
    orderId: string,
    tenantId: string,
    sampleId?: string,
  ): Promise<OrderNoteView[]> {
    const history = await this.prisma.orderSampleStatusHistory.findMany({
      where: accessionSampleNotesWhere(tenantId, [orderId], sampleId),
      orderBy: { createdAt: 'desc' },
      include: { sample: { select: { sampleName: true, barcode: true } } },
    });
    if (history.length === 0) return [];

    const nameById = await this.resolveActorNames(
      history.map((h) => h.changedBy),
    );
    return history.map((h) => ({
      id: h.id,
      category: 'SAMPLE' as const,
      body: h.notes as string,
      createdByName: h.changedBy
        ? (nameById.get(h.changedBy) ?? h.changedBy)
        : null,
      createdAt: h.createdAt,
      source: 'ACCESSION' as const,
      readonly: true,
      action: h.action,
      sampleLabel: formatSampleLabel(h.sample.sampleName, h.sample.barcode),
    }));
  }

  /**
   * Lightweight existence guard for note reads/writes — asserts the order belongs
   * to the caller's tenant and is active, without loading its full graph.
   * @throws OrderNotFoundException if missing/soft-deleted/other tenant
   */
  /**
   * Assemble an order's Timeline: its creation, every recorded update (with the
   * 1-based iteration from `Order.updateHistory`), and every ORDER-level note —
   * merged chronologically, with actor names resolved and the update/note totals.
   * Uses only real persisted data (creation timestamp, the update-history array,
   * and OrderNote rows) — nothing is fabricated.
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   */
  async getTimeline(id: string, tenantId: string): Promise<OrderTimeline> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        id: true,
        createdAt: true,
        createdBy: true,
        updateHistory: true,
      },
    });
    if (!order) {
      throw new OrderNotFoundException(id);
    }
    // Only ORDER-level notes belong on the order timeline (sample/tech notes live
    // in their own streams).
    const notes = await this.prisma.orderNote.findMany({
      where: { orderId: id, tenantId, category: 'ORDER' },
      orderBy: { createdAt: 'asc' },
    });
    const updates = Array.isArray(order.updateHistory)
      ? (order.updateHistory as Array<{
          iteration?: number;
          at?: string;
          by?: string | null;
        }>)
      : [];

    // Radiology report lifecycle for this order's studies — each `report` (fill)
    // and `publish` action is a separate `RadiologyStudyStatusHistory` row written
    // when that transition succeeded, so every occurrence (including re-reports and
    // re-publishes) surfaces independently.
    const studies = await this.prisma.radiologyStudy.findMany({
      where: { orderId: id, tenantId, deletedAt: null },
      select: { id: true, studyNo: true },
    });
    const studyNoById = new Map(studies.map((s) => [s.id, s.studyNo]));
    const studyHistory = studies.length
      ? await this.prisma.radiologyStudyStatusHistory.findMany({
          where: {
            tenantId,
            studyId: { in: studies.map((s) => s.id) },
            action: { in: ['report', 'approve', 'publish'] },
            deletedAt: null,
          },
          orderBy: { createdAt: 'asc' },
          select: {
            studyId: true,
            action: true,
            changedBy: true,
            createdAt: true,
          },
        })
      : [];
    const reportFills = studyHistory.filter((h) => h.action === 'report');
    const approvals = studyHistory.filter((h) => h.action === 'approve');
    const publishes = studyHistory.filter((h) => h.action === 'publish');

    // One batched name lookup for the creator + every updater + reporter/publisher
    // + note author.
    const nameById = await this.resolveActorNames([
      order.createdBy,
      ...updates.map((u) => u.by ?? null),
      ...studyHistory.map((h) => h.changedBy),
      ...notes.map((n) => n.createdBy),
    ]);
    const nameOf = (pid?: string | null): string | null =>
      pid ? (nameById.get(pid) ?? pid) : null;

    const events: OrderTimelineEvent[] = [
      {
        type: 'CREATED' as const,
        at: order.createdAt,
        actorName: nameOf(order.createdBy),
      },
      ...updates.map((u, i) => ({
        type: 'UPDATED' as const,
        at: u.at ? new Date(u.at) : order.createdAt,
        actorName: nameOf(u.by),
        iteration: u.iteration ?? i + 1,
      })),
      ...reportFills.map((r) => ({
        type: 'REPORT_FILLED' as const,
        at: r.createdAt,
        actorName: nameOf(r.changedBy),
        studyNo: studyNoById.get(r.studyId) ?? undefined,
      })),
      ...approvals.map((a) => ({
        type: 'REPORT_APPROVED' as const,
        at: a.createdAt,
        actorName: nameOf(a.changedBy),
        studyNo: studyNoById.get(a.studyId) ?? undefined,
      })),
      ...publishes.map((p) => ({
        type: 'REPORT_PUBLISHED' as const,
        at: p.createdAt,
        actorName: nameOf(p.changedBy),
        studyNo: studyNoById.get(p.studyId) ?? undefined,
      })),
      ...notes.map((n) => ({
        type: 'NOTE' as const,
        at: n.createdAt,
        actorName: nameOf(n.createdBy),
        body: n.body,
      })),
    ].sort((a, b) => a.at.getTime() - b.at.getTime());

    return {
      orderId: order.id,
      createdAt: order.createdAt,
      createdByName: nameOf(order.createdBy),
      updateCount: updates.length,
      reportFillCount: reportFills.length,
      approveCount: approvals.length,
      publishCount: publishes.length,
      noteCount: notes.length,
      events,
    };
  }

  private async assertOrderExists(id: string, tenantId: string): Promise<void> {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!order) {
      throw new OrderNotFoundException(id);
    }
  }

  /**
   * Resolves logical `Person.id` actor references (an OrderNote's `createdBy`, an
   * accession history's `changedBy`) to display names, one batched lookup —
   * same unenforced-reference convention as the lab-report notes, falling back to
   * the raw id when a person can't be resolved.
   */
  private async resolveActorNames(
    actorIds: Array<string | null | undefined>,
  ): Promise<Map<string, string>> {
    const ids = [...new Set(actorIds.filter((x): x is string => Boolean(x)))];
    const nameById = new Map<string, string>();
    if (ids.length === 0) return nameById;

    const persons = await this.prisma.person.findMany({
      where: { id: { in: ids } },
      select: { id: true, firstName: true, middleName: true, lastName: true },
    });
    for (const p of persons) {
      const name = [p.firstName, p.middleName, p.lastName]
        .filter(Boolean)
        .join(' ')
        .trim();
      nameById.set(p.id, name || p.id);
    }
    return nameById;
  }

  // ── Print (template-driven PDF) ─────────────────────────────────────────────
  //
  // Bridges an order's real data into the `GeneratePdfDto` shape
  // `PdfReportTemplateService.generatePdf` already expects, so a user-authored
  // classic template (Old Templates → Print) is rendered against the order. One
  // endpoint (`POST /orders/:id/print`) serves the four order-scoped documents;
  // the `type` selects the context builder. Mirrors `LabReportService.print`.

  /**
   * Enforce the branch's "print paid bills only" rule for a bill document. When
   * `BillingMenu_AllowBillCopyPrintForPaidBillingsOnly` is on, a bill copy may be
   * produced only once the order's billing Status is `PAID` — exactly the status
   * the Billings list shows (cancellation + refunds folded in), so a Cancelled /
   * Require-Refund / Partially-Refunded / Fully-Refunded / unpaid order is barred
   * identically whether the user clicks Print Bill or Share Bill. No branch → no
   * settings → allowed.
   * @param order the fully-composed order (carries the authoritative rollups)
   * @param tenantId tenant scope
   * @throws BillCopyPrintNotAllowedForUnpaidException when barred
   */
  private async assertBillPrintable(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<void> {
    if (!order.branchId) return;
    const settings = await this.registrationSettingsService.getForBranch(
      tenantId,
      order.branchId,
    );
    if (!settings.BillingMenu_AllowBillCopyPrintForPaidBillingsOnly) return;
    const refunded = order.payments.reduce(
      (s, p) => s + toNum(p.refundAmount),
      0,
    );
    const effectivePaid = computeEffectivePaid(
      order.paidAmount,
      toNum(order.cancellationCharge),
      refunded,
      order.payments.reduce((s, p) => s + toNum(p.refundCharge), 0),
    );
    const status = deriveBillStatus(
      order.status,
      order.netAmount,
      effectivePaid,
      refunded,
    );
    if (status !== BillStatus.PAID) {
      throw new BillCopyPrintNotAllowedForUnpaidException(order.id);
    }
  }

  /**
   * Render one of an order's documents (order slip / bill / TRF / quotation) to a
   * PDF using the selected (or the tenant's single active) template of that type.
   * @param id order id
   * @param tenantId tenant scope (from JWT)
   * @param type which order document to render
   * @param templateId explicit template to use (the picker always sends one)
   * @param options per-type extras — `testKeys` narrows an `order_envelope_print`
   * to the tests the user selected (ignored by every other type)
   * @returns the rendered PDF bytes
   * @throws NoActiveOrderPrintTemplateException if no active template of `type` exists
   * @throws AmbiguousOrderPrintTemplateException if several exist and no `templateId` was given
   * @throws OrderEnvelopeNoTestsException if an envelope would list no tests
   */
  async print(
    id: string,
    tenantId: string,
    type: OrderPrintType,
    templateId?: string,
    options?: { testKeys?: string[] },
  ): Promise<Buffer> {
    const order = await this.findById(id, tenantId);
    // Bill copies may be restricted to fully-paid orders (branch setting). Guards
    // every bill document — the patient bill, the accounts/B2B bill (also the
    // Share Bill PDF) and the referral patient bill — so Print and Share obey the
    // same rule; TRF / order slip / quotation / barcode are unaffected.
    if (BILL_DOCUMENT_PRINT_TYPES.has(type)) {
      await this.assertBillPrintable(order, tenantId);
    }
    const context = await this.buildPrintContext(
      order,
      type,
      tenantId,
      options,
    );
    const resolvedTemplateId =
      templateId ?? (await this.resolvePrintTemplateId(tenantId, type));
    return this.pdfReportTemplateService.generatePdf(
      resolvedTemplateId,
      tenantId,
      context,
    );
  }

  /**
   * Resolve the tenant's single active template for a print `type` when the caller
   * did not pass an explicit id.
   * @throws NoActiveOrderPrintTemplateException / AmbiguousOrderPrintTemplateException
   */
  private async resolvePrintTemplateId(
    tenantId: string,
    type: OrderPrintType,
  ): Promise<string> {
    const { data } = await this.pdfReportTemplateService.findAllForTenant(
      tenantId,
      1,
      10,
      { type, status: 'ACTIVE' },
    );
    if (data.length === 0) {
      throw new NoActiveOrderPrintTemplateException(tenantId, type);
    }
    if (data.length > 1) {
      throw new AmbiguousOrderPrintTemplateException(
        tenantId,
        type,
        data.map((t) => t.id),
      );
    }
    return data[0]!.id;
  }

  /** Dispatch to the per-type render-context builder. */
  private async buildPrintContext(
    order: OrderWithRelations,
    type: OrderPrintType,
    tenantId: string,
    options?: { testKeys?: string[] },
  ): Promise<GeneratePdfDto> {
    switch (type) {
      case 'order_print':
        return this.buildOrderPrintContext(order, tenantId);
      case 'bill_print':
        return this.buildBillContext(order, tenantId);
      case 'accounts_biling':
        return this.buildAccountsBillingContext(order, tenantId);
      case 'referral_patient_bill_print':
        return this.buildReferralPatientBillContext(order, tenantId);
      case 'trf_print':
        return this.buildTrfContext(order, tenantId);
      case 'lab_quotation_print':
        return this.buildQuotationContext(order, tenantId);
      case 'order_barcode_print':
        return this.buildOrderBarcodeContext(order, tenantId);
      case 'order_envelope_print':
        return this.buildOrderEnvelopeContext(
          order,
          tenantId,
          options?.testKeys,
        );
    }
  }

  /**
   * Common patient `{variables}` shared by every order document.
   * @param dateFormat the tenant's configured date format, for `patient_dob`
   * — the caller already has this from its own `tenantService.getLocale`
   * call, so it's passed in rather than re-fetched here.
   */
  private patientVariables(
    order: OrderWithRelations,
    dateFormat: string,
  ): Record<string, unknown> {
    const p = order.patient;
    return {
      patient_name: [p.firstName, p.middleName, p.lastName]
        .filter(Boolean)
        .join(' '),
      patient_salutation: salutationLabel(p.salutation),
      // `client_salutation` is a legacy-template alias for the patient's
      // salutation — "client" and "patient" are the same party on order
      // documents. Kept as a distinct key so authors of pre-existing templates
      // that used `{client_salutation}` don't have to re-author them.
      client_salutation: salutationLabel(p.salutation),
      // Single leading-unit age from DOB — Years at ≥12 months, Months at
      // 1–11 months, Days under a month; stored age/ageType fallback otherwise.
      // The one shared `patientPrintAgeDisplay` rule every print template uses,
      // so `{patient_age}` reads the same on the bill, TRF, quotation, order
      // slip, sample label and lab report.
      patient_age: patientPrintAgeDisplay(
        p.dateOfBirth ?? null,
        p.age,
        p.ageType,
      ),
      patient_gender: genderLabel(p.gender),
      patient_um_id: p.umId ?? '',
      patient_mobile: p.mobile ?? '',
      patient_email: p.email ?? '',
      patient_blood_group: p.bloodGroup ?? '',
      patient_address1: p.addressLine1 ?? '',
      // `dateOfBirth` is `@db.Date` (no time component) — same treatment as
      // `order_date`, no timezone conversion needed.
      patient_dob: p.dateOfBirth
        ? formatTenantDate(p.dateOfBirth, dateFormat)
        : '',
    };
  }

  /**
   * Common referral `{variables}` shared by every order document.
   *
   * Both fields fall back to a sensible walk-in default rather than an empty
   * string, matching the legacy print behaviour: a direct patient with no
   * referring doctor reads as `Self`, and no referring panel reads as
   * `Walk-in`. This keeps `{referred_by}`/`{referral_panel}` meaningful on
   * every order document instead of rendering blank.
   */
  private referralVariables(
    order: OrderWithRelations,
  ): Record<string, unknown> {
    const referredBy = order.referredByDoctor
      ? [order.referredByDoctor.firstName, order.referredByDoctor.lastName]
          .filter(Boolean)
          .join(' ')
          .trim()
      : '';
    return {
      referred_by: referredBy || 'Self',
      referral_panel: order.referralPanel?.name ?? 'Walk-in',
    };
  }

  /**
   * Home-visit / sample-collection `{variables}` from the order's Diagnostics
   * section (the same source as the Order Overview's Billing & Payment card).
   * `home_visit` is `Yes`/`No`; `home_visit_charge` only applies while Home
   * Visit is on — pricing ignores it otherwise, and an update that turns Home
   * Visit off leaves the stored value in place; `sample_charge` is the
   * sample-collection charge, independent of Home Visit. An order with no
   * Diagnostics section reads as `No` / `0`.
   */
  private diagnosticsVariables(order: OrderWithRelations) {
    const d = order.diagnostics;
    const isHomeVisit = d?.isHomeVisit ?? false;
    return {
      home_visit: isHomeVisit ? 'Yes' : 'No',
      home_visit_charge: isHomeVisit ? (d?.visitCharges ?? 0) : 0,
      sample_charge: d?.sampleCollectionCharges ?? 0,
    };
  }

  /** One `sections.items` row per active order item (test / panel / direct). */
  private itemRows(order: OrderWithRelations): Array<Record<string, unknown>> {
    return order.items.map((it, i) => {
      const test = it.branchLabTest;
      const panel = it.branchLabPanel;
      return {
        sr_no: i + 1,
        name: test?.testName ?? panel?.panelName ?? it.direct ?? '',
        code: test?.testCode ?? panel?.panelCode ?? '',
        type: test ? 'Test' : panel ? 'Panel' : 'Direct',
        price: it.unitPrice,
        discount: toNum(it.discount),
      };
    });
  }

  /**
   * Same shape as {@link itemRows}, plus `panel_tests_name` on panel rows — a
   * comma-joined list of the panel's constituent test names (empty string for
   * Test/Direct rows). `BranchLabPanelTest.branchLabPanelId`/`branchLabTestId`
   * are raw FKs (no Prisma relation field on either model, mirroring the same
   * pattern already used in `LabReportService.getResultParams`), so the
   * member test names are batch-resolved with two extra queries rather than
   * joined via `include`.
   */
  private async itemRowsWithPanelTests(
    order: OrderWithRelations,
  ): Promise<Array<Record<string, unknown>>> {
    const panelIds = [
      ...new Set(
        order.items
          .map((it) => it.branchLabPanel?.id)
          .filter((id): id is string => id != null),
      ),
    ];
    const testNamesByPanelId = new Map<string, string>();
    if (panelIds.length > 0) {
      const memberRows = await this.prisma.branchLabPanelTest.findMany({
        where: { branchLabPanelId: { in: panelIds }, deletedAt: null },
        select: { branchLabPanelId: true, branchLabTestId: true },
        orderBy: { sortOrder: 'asc' },
      });
      const branchLabTestIds = [
        ...new Set(memberRows.map((r) => r.branchLabTestId)),
      ];
      const branchLabTests = await this.prisma.branchLabTest.findMany({
        where: { id: { in: branchLabTestIds } },
        select: { id: true, testName: true },
      });
      const testNameById = new Map(
        branchLabTests.map((t) => [t.id, t.testName]),
      );
      for (const panelId of panelIds) {
        const names = memberRows
          .filter((r) => r.branchLabPanelId === panelId)
          .map((r) => testNameById.get(r.branchLabTestId))
          .filter((name): name is string => Boolean(name));
        testNamesByPanelId.set(panelId, names.join(', '));
      }
    }

    return this.itemRows(order).map((row, i) => {
      const panelId = order.items[i]?.branchLabPanel?.id;
      return {
        ...row,
        panel_tests_name: panelId
          ? (testNamesByPanelId.get(panelId) ?? '')
          : '',
      };
    });
  }

  /**
   * Each panel's member tests (id + name, in the panel's own order), for the Order Console's panel hover
   * and the public order page's per-test Report Status. `BranchLabPanelTest` carries raw FKs (no Prisma
   * relation), so the names are batch-resolved with two queries for the whole page — the same pattern as
   * {@link panelMemberCounts}. Must run inside the tenant's RLS context.
   */
  async panelMemberTests(
    tenantId: string,
    panelIds: string[],
  ): Promise<Map<string, { id: string; name: string }[]>> {
    const byPanel = new Map<string, { id: string; name: string }[]>();
    if (panelIds.length === 0) return byPanel;
    const junctions = await this.prisma.branchLabPanelTest.findMany({
      where: { tenantId, branchLabPanelId: { in: panelIds }, deletedAt: null },
      select: { branchLabPanelId: true, branchLabTestId: true },
      orderBy: { sortOrder: 'asc' },
    });
    const tests = await this.prisma.branchLabTest.findMany({
      where: {
        tenantId,
        id: { in: [...new Set(junctions.map((j) => j.branchLabTestId))] },
      },
      select: { id: true, testName: true },
    });
    const nameById = new Map(tests.map((t) => [t.id, t.testName]));
    for (const j of junctions) {
      const name = nameById.get(j.branchLabTestId);
      if (!name) continue;
      const list = byPanel.get(j.branchLabPanelId) ?? [];
      list.push({ id: j.branchLabTestId, name });
      byPanel.set(j.branchLabPanelId, list);
    }
    return byPanel;
  }

  /**
   * An order-item condition matching a PANEL line that includes one of `testIds` among the tests it was
   * ordered with: a panel ordered in full (empty `selectedMemberBranchLabTestIds`) counts all of its
   * members, a partially ordered one only the tests actually ordered. `null` when no panel contains any
   * of the tests (so the caller adds nothing). The junction has no Prisma relation, hence the lookup.
   */
  private async panelLineIncludingTests(
    tenantId: string,
    testIds: string[],
  ): Promise<Prisma.OrderItemWhereInput | null> {
    if (testIds.length === 0) return null;
    const junctions = await this.prisma.branchLabPanelTest.findMany({
      where: { tenantId, deletedAt: null, branchLabTestId: { in: testIds } },
      select: { branchLabPanelId: true },
      distinct: ['branchLabPanelId'],
    });
    if (junctions.length === 0) return null;
    return {
      branchLabPanelId: { in: junctions.map((j) => j.branchLabPanelId) },
      OR: [
        { selectedMemberBranchLabTestIds: { isEmpty: true } },
        { selectedMemberBranchLabTestIds: { hasSome: testIds } },
      ],
    };
  }

  /**
   * The Order Console "Lab Test" filter: an order matches when the chosen test was ordered on its own, or
   * is among the ordered tests of a panel on the order. The same master test is copied into every pricing
   * list as its own `BranchLabTest` row, so a panel's member row is matched by the chosen row OR any copy
   * sharing its `sourceLabTestId`.
   */
  private async labTestFilterClause(
    tenantId: string,
    branchLabTestId: string,
  ): Promise<Prisma.OrderItemWhereInput> {
    const chosen = await this.prisma.branchLabTest.findFirst({
      where: { id: branchLabTestId, tenantId },
      select: { sourceLabTestId: true },
    });
    const copies = chosen?.sourceLabTestId
      ? await this.prisma.branchLabTest.findMany({
          where: { tenantId, sourceLabTestId: chosen.sourceLabTestId },
          select: { id: true },
        })
      : [];
    const testIds = [...new Set([branchLabTestId, ...copies.map((c) => c.id)])];
    const viaPanel = await this.panelLineIncludingTests(tenantId, testIds);
    return viaPanel
      ? { OR: [{ branchLabTestId }, viaPanel] }
      : { branchLabTestId };
  }

  /**
   * The Order Console "Department" filter: an order matches when it has a test whose department is the
   * chosen one, or a panel with at least one such test among the tests ordered. A test's department is
   * its own branch value, else its source master test's (the Accession rule). A panel's own department
   * label is not used - it is a free field that can disagree with its members.
   */
  private async departmentFilterClause(
    tenantId: string,
    departmentId: string,
  ): Promise<Prisma.OrderItemWhereInput> {
    const masterTests = await this.prisma.labTest.findMany({
      where: { tenantId, departmentId, deletedAt: null },
      select: { id: true },
    });
    const inDepartment: Prisma.BranchLabTestWhereInput = {
      OR: [
        { departmentId },
        ...(masterTests.length > 0
          ? [
              {
                departmentId: null,
                sourceLabTestId: { in: masterTests.map((t) => t.id) },
              },
            ]
          : []),
      ],
    };
    const branchTests = await this.prisma.branchLabTest.findMany({
      where: { tenantId, deletedAt: null, ...inDepartment },
      select: { id: true },
    });
    const viaPanel = await this.panelLineIncludingTests(
      tenantId,
      branchTests.map((t) => t.id),
    );
    const ownTest: Prisma.OrderItemWhereInput = {
      branchLabTest: { is: inDepartment },
    };
    return viaPanel ? { OR: [ownTest, viaPanel] } : ownTest;
  }

  /**
   * Each referenced panel's true, current member-test count (`branchLabPanelId`
   * -> count), for {@link deriveReportStatus}'s expected-unit denominator.
   * `BranchLabPanel`/`BranchLabPanelTest` have no Prisma relation (raw FK
   * only), so this is batch-resolved with a second query rather than joined
   * via `include` — same pattern as {@link itemRowsWithPanelTests} above.
   */
  private async panelMemberCounts(
    panelIds: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (panelIds.length === 0) return counts;
    const memberRows = await this.prisma.branchLabPanelTest.findMany({
      where: { branchLabPanelId: { in: panelIds }, deletedAt: null },
      select: { branchLabPanelId: true },
    });
    for (const row of memberRows) {
      counts.set(
        row.branchLabPanelId,
        (counts.get(row.branchLabPanelId) ?? 0) + 1,
      );
    }
    return counts;
  }

  /**
   * Flat `{panel_tests_name}` token — every panel's constituent sub-tests
   * across the whole order, comma-joined into one string (empty when the order
   * has no panels). Derived from {@link itemRowsWithPanelTests} rows so the
   * flat token and the per-row `sections.items[].panel_tests_name` stay in
   * sync. Shared by every order document that lists items.
   */
  private panelTestsNameFlat(rows: Array<Record<string, unknown>>): string {
    return rows
      .map((row) => row.panel_tests_name)
      .filter((name): name is string => Boolean(name))
      .join(', ');
  }

  /**
   * Authoritative billing rollups for one order — the SINGLE derivation shared
   * by the Billings list (`findAll`) and every composed get/create/update/cancel
   * response (`findById`), so the list row and the detail response can never
   * diverge. `gross`/`discount`/`net` come from {@link computeBillingTotals},
   * which recomputes a PERCENT order-discount against the *current* item total
   * (correcting a net frozen on a now-stale ledger after tests are added/removed);
   * `paidAmount` is the money actually collected across the ledger.
   * @param payments the order's active payment rows (Decimal money fields)
   * @param items the order's active item rows (Decimal money fields)
   */
  private billingRollups(
    payments: Array<{
      totalAmount: Prisma.Decimal;
      orderDiscount: Prisma.Decimal;
      netAmount: Prisma.Decimal;
      orderDiscountMode: DiscountMode | null;
      orderDiscountValue: number | null;
      paidAmount: Prisma.Decimal;
    }>,
    items: Array<{ unitPrice: number; discount: Prisma.Decimal }>,
  ): {
    grossAmount: number;
    discountAmount: number;
    netAmount: number;
    paidAmount: number;
  } {
    const { gross, discount, net } = computeBillingTotals(
      payments.map((p) => ({
        totalAmount: toNum(p.totalAmount),
        orderDiscount: toNum(p.orderDiscount),
        netAmount: toNum(p.netAmount),
        orderDiscountMode: p.orderDiscountMode ?? null,
        orderDiscountValue:
          p.orderDiscountValue != null ? toNum(p.orderDiscountValue) : null,
      })),
      items.map((it) => ({
        unitPrice: toNum(it.unitPrice),
        discount: toNum(it.discount),
      })),
    );
    const paidAmount = payments.reduce((s, p) => s + toNum(p.paidAmount), 0);
    return {
      grossAmount: gross,
      discountAmount: discount,
      netAmount: net,
      paidAmount,
    };
  }

  /** `order_print` — order slip: header, patient, referral, item list. */
  private async buildOrderPrintContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    const { dateFormat } = await this.tenantService.getLocale(tenantId);
    const itemRows = await this.itemRowsWithPanelTests(order);
    return {
      variables: {
        order_code: order.orderCode,
        bill_id: order.billId ?? '',
        order_date: formatTenantDate(order.orderDate, dateFormat),
        order_time: order.orderTime ?? '',
        status: order.status,
        branch_name: order.branch?.name ?? '',
        item_count: order.items.length,
        panel_tests_name: this.panelTestsNameFlat(itemRows),
        ...this.patientVariables(order, dateFormat),
        ...this.referralVariables(order),
      },
      sections: { items: itemRows },
    };
  }

  /** `bill_print` — patient bill: amounts + item list + payment history. */
  private async buildBillContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    // All money comes from the SINGLE authoritative rollup `findById` attaches
    // (`computeBillingTotals`) — the exact gross/discount/net the Billings list
    // and Order Overview show — so the printed bill can never disagree with the
    // screen. The Discount is per-line + order-level; its percentage is taken
    // against the items' pre-discount total (the base discounts apply to), not
    // the ledger gross, which also carries the non-discountable sample-collection
    // / visit charges.
    const itemsTotal = order.items.reduce(
      (s, it) => s + toNum(it.unitPrice),
      0,
    );
    const discountPercentage =
      itemsTotal > 0
        ? roundToTwoDecimalPlaces((order.discountAmount / itemsTotal) * 100)
        : 0;
    // Refunds, retained refund charges and the cancellation charge — exposed as
    // their own bill tags, and folded into the retained (effective) paid amount
    // so the printed Balance reflects money returned instead of the old
    // `net − gross paid` that ignored them.
    const refunded = order.payments.reduce(
      (s, p) => s + toNum(p.refundAmount),
      0,
    );
    const refundChargeTotal = order.payments.reduce(
      (s, p) => s + toNum(p.refundCharge),
      0,
    );
    const cancellationCharge = toNum(order.cancellationCharge);
    const effectivePaid = computeEffectivePaid(
      order.paidAmount,
      cancellationCharge,
      refunded,
      refundChargeTotal,
    );
    const balanceAmount = roundToTwoDecimalPlaces(
      order.netAmount - effectivePaid,
    );
    // Same Status label the Billings list shows (cancellation + refunds folded
    // in). Deliberately NOT the stored `order.paymentStatus` (which only holds
    // NOT_PAID / PARTIALLY_PAID / PAID against the retained amount).
    const billStatus = billStatusLabel(
      order.status,
      order.netAmount,
      effectivePaid,
      refunded,
    );
    const { timezone, dateFormat, timeFormat } =
      await this.tenantService.getLocale(tenantId);
    // The bill's own date/time is when it was generated — the bill id is
    // assigned in the same transaction that creates the order, so that's the
    // order row's `createdAt` (also what the Billings list shows as the bill's
    // Date/Time). Not the ledger's `paymentDate`: the Create Order form sends it
    // date-only, so it's stored at UTC midnight and would always print 05:30 AM.
    const billDateTime = formatTenantDateTime(
      toBranchLocalInstant(order.createdAt, timezone),
      dateFormat,
      timeFormat,
    );
    // Who collected the bill — the first payment-ledger row that actually
    // recorded a collector (rows written before `collectedBy` existed, or the
    // zero-value rows of a "Generate Bill = No" order, carry null, so scanning
    // for the first non-null is more reliable than blindly reading
    // `payments[0]`). Falls back to the order's creator so the tag still
    // resolves for older orders whose payments never captured a collector.
    const collectorId =
      order.payments.find((p) => p.collectedBy)?.collectedBy ??
      order.createdBy ??
      null;
    const collectorNameById = await this.resolveActorNames([collectorId]);
    const paymentCollectedBy = collectorId
      ? (collectorNameById.get(collectorId) ?? '')
      : '';
    // Item rows resolved once — reused for the flat `{panel_tests_name}` token
    // (a comma-joined list of every panel's constituent sub-tests across the
    // order) and for the `sections.items` repeat block below.
    const itemRows = await this.itemRowsWithPanelTests(order);
    const panelTestsName = this.panelTestsNameFlat(itemRows);
    // `{public_order_qr_code}` — QR to the patient's public order page
    // (`/public/{tenant}/{branch}/{order}`), so scanning the printed bill opens
    // it. Blank when the frontend base URL (`FRONTEND_URL`) or branch is unknown.
    const publicOrderQr = await publicOrderQrCode(
      this.config.get<string>('exchange.frontendUrl'),
      tenantId,
      order.branchId,
      order.id,
    );
    return {
      variables: {
        bill_id: order.billId ?? order.orderCode,
        order_code: order.orderCode,
        // Public patient-order page QR (URL-valued). Renders as an image whether
        // written `{public_order_qr_code}`, `{{image:public_order_qr_code}}` or
        // `<img src="{public_order_qr_code}">` (see BARE_IMAGE_TAG_KEYS + images).
        public_order_qr_code: publicOrderQr,
        order_date: formatTenantDate(order.orderDate, dateFormat),
        // Order date + operator-entered order time, e.g. `21/09/2026 01:30 PM`
        // (distinct from `bill_date_time`, which is when the bill was generated).
        order_date_time: formatOrderDateTime(
          order.orderDate,
          order.orderTime,
          dateFormat,
          timeFormat,
        ),
        bill_date_time: billDateTime,
        payment_collected_by: paymentCollectedBy,
        panel_tests_name: panelTestsName,
        status: order.status,
        payment_status: billStatus,
        // Alias for the classic old-template tag name (`{bill_status}`) —
        // same value as `payment_status`, kept separate so authors of
        // pre-existing bill_print templates don't need to re-author them.
        bill_status: billStatus,
        branch_name: order.branch?.name ?? '',
        gross_amount: order.grossAmount,
        discount_amount: order.discountAmount,
        discount_percentage: discountPercentage,
        ...this.diagnosticsVariables(order),
        net_amount: order.netAmount,
        total_amount_in_words: amountInWords(order.netAmount),
        // Gross money collected (the Billings "Paid" column); refunds/charges are
        // their own tags below so the template can present them explicitly.
        paid_amount: order.paidAmount,
        balance_amount: balanceAmount,
        refund_total: refunded,
        refund_charge_total: refundChargeTotal,
        cancellation_charge: cancellationCharge,
        // Money the lab actually retained (paid − cancellation − refunds − refund
        // charges), i.e. the base the Balance is derived from.
        effective_paid: effectivePaid,
        ...this.patientVariables(order, dateFormat),
        ...this.referralVariables(order),
      },
      // Backs `{{image:public_order_qr_code}}` and the bare `{public_order_qr_code}`
      // image tag — image-valued keys resolve against this map, not `variables`.
      images: {
        public_order_qr_code: publicOrderQr,
      },
      sections: {
        items: itemRows,
        payments: order.payments.map((pd) => {
          const isRefund = pd.entryType === PaymentEntryType.REFUND;
          return {
            date: formatTenantDateTime(
              toBranchLocalInstant(pd.paymentDate ?? order.createdAt, timezone),
              dateFormat,
              timeFormat,
            ),
            // Canonical label (CARD → Debit Card, CREDIT → Credit Card) so the
            // printed bill matches the Finance Collection report and the UI.
            mode: paymentModeLabel(pd.paymentMode),
            reference: pd.reference ?? '',
            // `type` discriminates a collection from a refund so the template can
            // label/style them; `amount` is the row's own money (paid for a
            // PAYMENT, refunded for a REFUND) so a refund no longer prints as ₹0.
            type: isRefund ? 'Refund' : 'Payment',
            amount: isRefund ? toNum(pd.refundAmount) : toNum(pd.paidAmount),
            refund_charge: toNum(pd.refundCharge),
          };
        }),
      },
    };
  }

  /**
   * Public reuse hook for the **flat bill `{variables}`** of an order — the exact
   * gross/discount/net/paid/balance/refund money tags (plus patient + referral
   * tags) the `bill_print` document exposes, built off the same authoritative
   * `findById` rollup. Used by the radiology report/all-report print paths
   * (RadiologyPrintService / RadiologyAllReportService) so a radiology template
   * can carry the same billing figures a lab bill does, without duplicating the
   * money math. Returns only the flat `variables` map (the bill's `sections`
   * item/payment rows are not relevant to a radiology report).
   * @param orderId the order whose bill figures are wanted
   * @param tenantId tenant scope (from JWT)
   * @returns the flat `{tag → value}` billing map (empty object if the order has
   *   no billing context)
   */
  async getBillVariables(
    orderId: string,
    tenantId: string,
  ): Promise<Record<string, unknown>> {
    const order = await this.findById(orderId, tenantId);
    const ctx = await this.buildBillContext(order, tenantId);
    return ctx.variables ?? {};
  }

  /**
   * `accounts_biling` — the accounts / B2B billing document. A superset of the
   * patient bill context (amounts + item list + payment history) plus the
   * referral panel's accounts-person contact block, for the B2B billing party.
   */
  private async buildAccountsBillingContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    const bill = await this.buildBillContext(order, tenantId);
    const panel = order.referralPanel;
    return {
      variables: {
        ...bill.variables,
        panel_name: panel?.name ?? '',
        panel_code: panel?.code ?? '',
        panel_accounts_person: panel?.accountsPersonName ?? '',
        panel_accounts_email: panel?.accountsPersonEmail ?? '',
        panel_accounts_mobile: panel?.accountsPersonMobile ?? '',
      },
      sections: bill.sections,
    };
  }

  /**
   * `referral_patient_bill_print` — the patient bill for an order billed to a
   * referral (B2B) panel. Same amounts, item list and payment history as the
   * patient bill (a superset of {@link buildBillContext}, like
   * `accounts_biling`), plus the legacy referral-bill tags:
   *  - `signature_name` — the staff user who registered the order. Legacy
   *    signed this bill with the order's technician, which defaulted to the
   *    registering user; the new order model has no per-order technician, so
   *    `createdBy` is the equivalent. Blank when the creator can't be resolved.
   *  - `order.date` — a flat alias of `order_date` so a legacy `{ORDER.DATE}`
   *    tag resolves. `TemplateRenderService` matches a dotted token as one
   *    literal key (case-insensitively), not as a nested path, so the alias
   *    lives on this type only rather than changing the shared engine.
   */
  private async buildReferralPatientBillContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    const bill = await this.buildBillContext(order, tenantId);
    const signerNameById = await this.resolveActorNames([order.createdBy]);
    return {
      variables: {
        ...bill.variables,
        signature_name: order.createdBy
          ? (signerNameById.get(order.createdBy) ?? '')
          : '',
        'order.date': bill.variables?.order_date ?? '',
      },
      sections: bill.sections,
    };
  }

  /** `trf_print` — Test Requisition Form: requested tests + clinical notes. */
  private async buildTrfContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    const testRows = await this.itemRowsWithPanelTests(order);
    const { dateFormat, timeFormat } =
      await this.tenantService.getLocale(tenantId);
    return {
      variables: {
        trf_ref: order.billId ?? order.orderCode,
        order_code: order.orderCode,
        order_date: formatTenantDate(order.orderDate, dateFormat),
        // Order date + operator-entered order time, e.g. `21/09/2026 01:30 PM`.
        order_date_time: formatOrderDateTime(
          order.orderDate,
          order.orderTime,
          dateFormat,
          timeFormat,
        ),
        clinical_notes: order.orderNotes ?? '',
        branch_name: order.branch?.name ?? '',
        panel_tests_name: this.panelTestsNameFlat(testRows),
        // Diagnostics tags: Home Visit flag, visit charge (0 unless Home Visit
        // is on), sample-collection charge.
        ...this.diagnosticsVariables(order),
        ...this.patientVariables(order, dateFormat),
        ...this.referralVariables(order),
      },
      sections: {
        tests: testRows.map((row) => ({ ...row, status: 'REQUESTED' })),
      },
    };
  }

  /**
   * The tests the Order Envelope Print popup lists for an order (a panel expanded
   * into the member tests it was ordered with), each with its selection `key`.
   * @param id order id
   * @param tenantId tenant scope (from JWT)
   * @returns the envelope rows, in order-item order
   * @throws OrderNotFoundException / ReferralPanelAccessDeniedException via `findById`
   */
  async getEnvelopeTests(
    id: string,
    tenantId: string,
  ): Promise<EnvelopeTestRow[]> {
    const order = await this.findById(id, tenantId);
    return this.loadEnvelopeTestRows(order, tenantId);
  }

  /**
   * Build an order's envelope rows. `ORDER_INCLUDE` carries neither the display
   * name nor the AKA, and panel members are raw FKs (no Prisma relation), so the
   * panels' members and every involved test's name / display name / AKA are
   * batch-loaded here — two queries per order, never one per item.
   */
  private async loadEnvelopeTestRows(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<EnvelopeTestRow[]> {
    const panelIds = [
      ...new Set(
        order.items
          .map((it) => it.branchLabPanel?.id)
          .filter((id): id is string => id != null),
      ),
    ];
    const membersByPanel = new Map<string, string[]>();
    if (panelIds.length > 0) {
      const junctions = await this.prisma.branchLabPanelTest.findMany({
        where: {
          tenantId,
          branchLabPanelId: { in: panelIds },
          deletedAt: null,
        },
        select: { branchLabPanelId: true, branchLabTestId: true },
        orderBy: { sortOrder: 'asc' },
      });
      for (const j of junctions) {
        const list = membersByPanel.get(j.branchLabPanelId) ?? [];
        if (!list.includes(j.branchLabTestId)) list.push(j.branchLabTestId);
        membersByPanel.set(j.branchLabPanelId, list);
      }
    }
    const testIds = [
      ...new Set([
        ...order.items
          .map((it) => it.branchLabTest?.id)
          .filter((id): id is string => id != null),
        ...[...membersByPanel.values()].flat(),
      ]),
    ];
    const tests =
      testIds.length > 0
        ? await this.prisma.branchLabTest.findMany({
            where: { tenantId, id: { in: testIds } },
            select: {
              id: true,
              testName: true,
              testDisplayName: true,
              aka: true,
            },
          })
        : [];
    const testInfoById = new Map<string, EnvelopeTestInfo>(
      tests.map((t) => [t.id, t]),
    );
    return buildEnvelopeTestRows(order.items, membersByPanel, testInfoById);
  }

  /**
   * `order_envelope_print` — the envelope a report is handed over in. Patient,
   * order and Ref By tags, plus the selected tests: `sections.tests` for a
   * `{{#each tests}}` loop (`sr_no`, `lab_test_name`, `lab_test_display_name`,
   * `lab_test_aka_name`, `lab_panel_name`) and the same four tags at order level
   * as comma-joined distinct values; `sections.panels` for a `{{#each panels}}`
   * loop (`sr_no`, `lab_panel_name`, `lab_panel_test_names`, `lab_panel_tests` =
   * "Panel Name : Test1, Test2") and `{lab_panel_tests}` at order level (every
   * selected panel's line, joined with "; "). Missing values print blank — including Ref
   * By, unlike the TRF's `Self` default (user decision for the envelope).
   * @param testKeys the selected rows' keys; omitted = every test of the order
   * @throws OrderEnvelopeNoTestsException if no test is left to print
   */
  private async buildOrderEnvelopeContext(
    order: OrderWithRelations,
    tenantId: string,
    testKeys?: string[],
  ): Promise<GeneratePdfDto> {
    const rows = selectEnvelopeRows(
      await this.loadEnvelopeTestRows(order, tenantId),
      testKeys,
    );
    if (rows.length === 0) {
      throw new OrderEnvelopeNoTestsException(order.id, testKeys);
    }
    const [{ dateFormat, timeFormat }, address] = await Promise.all([
      this.tenantService.getLocale(tenantId),
      this.prisma.patient.findFirst({
        where: { id: order.patient.id, tenantId },
        select: {
          addressLine1: true,
          addressLine2: true,
          area: true,
          city: true,
          state: true,
          pincode: true,
        },
      }),
    ]);
    const doctor = order.referredByDoctor;
    return {
      variables: {
        ...this.patientVariables(order, dateFormat),
        // Blank, not the shared `genderLabel` '—', when the gender was never set.
        patient_gender: order.patient.gender
          ? genderLabel(order.patient.gender)
          : '',
        patient_address: address ? formatPatientAddress(address) : '',
        order_code: order.orderCode,
        order_date: formatTenantDate(order.orderDate, dateFormat),
        order_date_time: formatOrderDateTime(
          order.orderDate,
          order.orderTime,
          dateFormat,
          timeFormat,
        ),
        referred_by: doctor
          ? [doctor.firstName, doctor.lastName].filter(Boolean).join(' ').trim()
          : '',
        ...envelopeTestVariables(rows),
      },
      sections: {
        tests: envelopeTestSectionRows(rows),
        panels: envelopePanelSectionRows(rows),
      },
    };
  }

  /**
   * `lab_quotation_print` — the quotation: items + totals + validity, plus the
   * legacy quotation tags:
   *  - `ext_quote_id` — the quote's external id (`externalOrderId`, generated
   *    from the branch's QUOTATION format at create, or typed manually). Blank
   *    when the quote has none.
   *  - `patient.full_name` / `order.referring_doctor` / `order.referring_panel`
   *    / `bill.total` — flat aliases of `patient_name` / `referred_by` /
   *    `referral_panel` / `net_amount`, so the legacy dotted tags resolve.
   *    `TemplateRenderService` matches a dotted token as one literal key
   *    (case-insensitively), not as a nested path, so the aliases live on this
   *    type only rather than changing the shared engine.
   *  - `item.index` / `item.name` / `item.price` — per-row aliases of `sr_no` /
   *    `name` / `price` on each `sections.items` row. They must be row keys: a
   *    `{{#each items}}` block resolves `{col}` against the row first, whereas a
   *    top-level key would print the same value on every row.
   */
  private async buildQuotationContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    const { dateFormat } = await this.tenantService.getLocale(tenantId);
    const itemRows = await this.itemRowsWithPanelTests(order);
    const patient = this.patientVariables(order, dateFormat);
    const referral = this.referralVariables(order);
    return {
      variables: {
        quote_id: order.orderCode,
        ext_quote_id: order.externalOrderId ?? '',
        quote_date: formatTenantDate(order.orderDate, dateFormat),
        valid_till: order.quotationValidTill
          ? formatTenantDate(order.quotationValidTill, dateFormat)
          : '',
        status: order.quotationStatus ?? '',
        branch_name: order.branch?.name ?? '',
        // Authoritative rollups (`computeBillingTotals`, via findById) — same
        // figures the Quotations list shows.
        gross_amount: order.grossAmount,
        discount_amount: order.discountAmount,
        net_amount: order.netAmount,
        panel_tests_name: this.panelTestsNameFlat(itemRows),
        ...patient,
        ...referral,
        'patient.full_name': patient.patient_name,
        'order.referring_doctor': referral.referred_by,
        'order.referring_panel': referral.referral_panel,
        'bill.total': order.netAmount,
      },
      sections: {
        items: itemRows.map((row) => ({
          ...row,
          'item.index': row.sr_no,
          'item.name': row.name,
          'item.price': row.price,
        })),
      },
    };
  }

  /**
   * `order_barcode_print` — order-level barcode label: the order's own
   * identifier (`orderCode`) plus a short patient/test summary. Variable names
   * (`barcode`, `order_code`, `patient_name`, `test_names`) intentionally mirror
   * `OrderSampleService.buildLabelVariables` so template authors reuse
   * familiar merge fields; this is a distinct type from that per-sample label
   * (see `ORDER_PRINT_TYPES` doc comment).
   */
  private async buildOrderBarcodeContext(
    order: OrderWithRelations,
    tenantId: string,
  ): Promise<GeneratePdfDto> {
    const { dateFormat } = await this.tenantService.getLocale(tenantId);
    return {
      variables: {
        order_code: order.orderCode,
        barcode: order.orderCode,
        order_date: formatTenantDate(order.orderDate, dateFormat),
        branch_name: order.branch?.name ?? '',
        test_names: order.items
          .map(
            (it) =>
              it.branchLabTest?.testName ??
              it.branchLabPanel?.panelName ??
              it.direct ??
              '',
          )
          .filter(Boolean)
          .join(', '),
        ...this.patientVariables(order, dateFormat),
      },
    };
  }

  // ── Share and Inform (order documents) ──────────────────────────────────────

  /**
   * Order + patient/panel contacts + IAM-target ids for any share, or throws if
   * the order isn't in the tenant. A dedicated lean select — the `whatsappNumber`,
   * panel accounts-person contacts and appointment slot the shares need aren't
   * all on `ORDER_INCLUDE`.
   */
  private async loadOrderForShareCtx(orderId: string, tenantId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: {
        id: true,
        orderCode: true,
        billId: true,
        createdBy: true,
        patient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            mobile: true,
            whatsappNumber: true,
          },
        },
        referralPanel: {
          select: {
            id: true,
            name: true,
            accountsPersonName: true,
            accountsPersonEmail: true,
            accountsPersonMobile: true,
          },
        },
        internalReferral: { select: { id: true, employeeId: true } },
        appointmentAt: true,
      },
    });
    if (!order) {
      throw new OrderNotFoundException(orderId);
    }
    const patientName = [order.patient?.firstName, order.patient?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    return {
      ...order,
      patientName,
    };
  }

  /**
   * What an order share is about, for the GLOBAL notification tags — the
   * order, plus its appointment slot as `{date}`/`{time}` for kinds that share
   * an appointment.
   */
  private shareTagContext(
    cfg: ShareKindConfig,
    ctx: ShareOrderCtx,
  ): ShareTagContext {
    return {
      orderId: ctx.id,
      ...(cfg.dateIsAppointment && ctx.appointmentAt
        ? { at: ctx.appointmentAt }
        : {}),
    };
  }

  /** A memoized base64 render of an order print `type` (rendered once, reused). */
  private makePrintPdfProvider(
    orderId: string,
    tenantId: string,
    type: OrderPrintType,
  ): () => Promise<string> {
    let cache: string | null = null;
    return async (): Promise<string> => {
      if (cache === null) {
        const pdf = await this.print(orderId, tenantId, type);
        cache = pdf.toString('base64');
      }
      return cache;
    };
  }

  /** The patient `ShareRecipient` (Email→email, WhatsApp→whatsapp||mobile, SMS→mobile). */
  private sharePatientRecipient(ctx: ShareOrderCtx): ShareRecipient {
    const patient = ctx.patient;
    return {
      recipientId: patient?.id ?? null,
      recipientName: ctx.patientName || null,
      type: RecipientType.PATIENT,
      email: patient?.email ?? null,
      sms: patient?.mobile ?? null,
      whatsapp: patient?.whatsappNumber ?? patient?.mobile ?? null,
    };
  }

  /** The referral-panel `ShareRecipient` (the panel's Accounts Person contact). */
  private sharePanelRecipient(ctx: ShareOrderCtx): ShareRecipient {
    const panel = ctx.referralPanel;
    return {
      recipientId: panel?.id ?? null,
      recipientName: panel?.accountsPersonName ?? panel?.name ?? null,
      type: RecipientType.CUSTOM,
      email: panel?.accountsPersonEmail ?? null,
      sms: panel?.accountsPersonMobile ?? null,
      whatsapp: panel?.accountsPersonMobile ?? null,
    };
  }

  /** The patient or panel recipient by type. */
  private shareRecipientOf(
    recipientType: ShareRecipientType,
    ctx: ShareOrderCtx,
  ): ShareRecipient {
    return recipientType === 'PANEL'
      ? this.sharePanelRecipient(ctx)
      : this.sharePatientRecipient(ctx);
  }

  /** A `ShareRecipient` → the popup's default-contact block. */
  private shareContacts(r: ShareRecipient): ShareRecipientContacts {
    return {
      name: r.recipientName ?? null,
      email: r.email ?? null,
      whatsapp: r.whatsapp ?? null,
      sms: r.sms ?? null,
    };
  }

  /**
   * IAM targets for a share: the order **creator** and any referral party that
   * resolves to a person (the internal referral's linked employee). Panels /
   * external referrals are B2B contacts with no in-app user, so they receive the
   * document over Email/WhatsApp, not IAM. Addressed as `STAFF` (matching the
   * notification bell's `{ person_id, STAFF }` identity); deduped.
   */
  private shareIamTargets(
    ctx: ShareOrderCtx,
  ): { entityId: string; entityType: string }[] {
    const ids = [
      ...new Set(
        [ctx.createdBy, ctx.internalReferral?.employeeId].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
    return ids.map((id) => ({ entityId: id, entityType: 'STAFF' }));
  }

  /** Collapse a channel's per-recipient outcomes into one result for the summary. */
  private aggregateChannel(
    channel: MessagingChannel,
    outcomes: ShareChannelResult[],
  ): ShareChannelResult {
    const queued = outcomes.find((o) => o.status === 'QUEUED');
    if (queued) return { channel, status: 'QUEUED', logId: queued.logId };
    const failed = outcomes.find((o) => o.status === 'FAILED');
    if (failed) return { channel, status: 'FAILED', reason: failed.reason };
    return {
      channel,
      status: 'SKIPPED',
      reason: outcomes[0]?.reason ?? 'Skipped',
    };
  }

  /**
   * Preload for a share popup: patient (+ panel) contacts and which of the kind's
   * deliverable channels (+ IAM) the tenant has ACTIVATED a template for. One call
   * drives the popup (recipient selector + channel enablement).
   * @throws OrderNotFoundException if the order isn't in the tenant
   */
  private async getShareInfoFor(
    kind: ShareKind,
    orderId: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<ShareOrderInfo> {
    const cfg = SHARE_KINDS[kind];
    const ctx = await this.loadOrderForShareCtx(orderId, tenantId);
    const info = await this.shareService.getChannelInfo(
      tenantId,
      branchId,
      cfg.feature,
      [...cfg.channels, MessagingChannel.IAM],
      () => null,
    );
    const iamActivated =
      info.find((c) => c.channel === MessagingChannel.IAM)?.activated ?? false;
    const panel =
      cfg.allowPanel && ctx.referralPanel
        ? this.shareContacts(this.sharePanelRecipient(ctx))
        : null;
    return {
      orderId: ctx.id,
      orderCode: ctx.orderCode,
      billId: ctx.billId,
      patientName: ctx.patientName,
      channels: info
        .filter((c) => c.channel !== MessagingChannel.IAM)
        .map((c) => ({ channel: c.channel, activated: c.activated })),
      iamActivated,
      recipients: {
        patient: this.shareContacts(this.sharePatientRecipient(ctx)),
        panel,
      },
    };
  }

  /**
   * Gate a bill share against the order's referral communication policy
   * (Referral Panel Settings → Send Bills to Patient / Send Bills to B2B). A
   * no-op for orders with no referral setting (the policy allows everything).
   * @throws CommunicationRecipientNotAllowedException when that recipient is disabled
   */
  private async assertBillRecipientAllowed(
    tenantId: string,
    orderId: string,
    recipientType: ShareRecipientType,
  ): Promise<void> {
    const policy = await this.referralCredit.resolveOrderCommunicationPolicy(
      tenantId,
      orderId,
    );
    const allowed =
      recipientType === 'PANEL' ? policy.billToB2b : policy.billToPatient;
    if (!allowed) {
      throw new CommunicationRecipientNotAllowedException(
        'bill',
        recipientType === 'PANEL' ? 'B2B panel' : 'patient',
      );
    }
  }

  /**
   * Single-channel share: queue the kind's document to one recipient over one
   * deliverable channel, using the tenant's ACTIVATED template for the kind's
   * feature. Email/WhatsApp attach the kind's PDF (if any); SMS is text-only.
   * @throws OrderNotFoundException / ShareTemplateNotActivatedException / ShareRecipientMissingException
   */
  private async shareOneFor(
    kind: ShareKind,
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderChannelDto,
    actorId: string,
  ) {
    const cfg = SHARE_KINDS[kind];
    const ctx = await this.loadOrderForShareCtx(orderId, tenantId);

    // In-app (IAM) — no address/PDF: raise the notification to the order creator
    // + referral parties (same targets as "Send All"). Returns an empty log array
    // (IAM lives in the notifications table, not communication_logs).
    if (dto.channel === MessagingChannel.IAM) {
      await this.shareService.dispatchIam(
        tenantId,
        branchId,
        cfg.feature,
        this.shareIamTargets(ctx),
        actorId,
        cfg.variables(ctx),
        {
          verb: cfg.iamVerb,
          subject: cfg.iamSubject,
          actorEntityType: 'STAFF',
        },
        this.shareTagContext(cfg, ctx),
      );
      return [];
    }

    // Referral Panel Settings — honor Send Bills to Patient / B2B on bill shares.
    if (kind === 'bill') {
      await this.assertBillRecipientAllowed(
        tenantId,
        orderId,
        dto.recipientType ?? 'PATIENT',
      );
      // Share Bill obeys the SAME "paid bills only" branch rule as Print Bill, so
      // the two can't diverge. Checked up front (covers text-only SMS, which
      // never renders the gated PDF, and fails before any dispatch).
      await this.assertBillPrintable(
        await this.findById(orderId, tenantId),
        tenantId,
      );
    }

    const recipient = cfg.allowPanel
      ? this.shareRecipientOf(dto.recipientType ?? 'PATIENT', ctx)
      : this.sharePatientRecipient(ctx);
    const getPdf = cfg.printType
      ? this.makePrintPdfProvider(orderId, tenantId, cfg.printType)
      : undefined;
    return this.shareService.dispatchDeliverable(
      tenantId,
      branchId,
      cfg.feature,
      dto.channel,
      recipient,
      dto.toAddress,
      actorId,
      getPdf,
      cfg.variables(ctx),
      cfg.attachmentName?.(ctx),
      this.shareTagContext(cfg, ctx),
    );
  }

  /**
   * "Send All": deliver the kind's document over every deliverable channel AND
   * raise the in-app (IAM) notification to the order creator + referral parties.
   * For a `sendBothOnAll` kind (quotation) each channel goes to the patient AND
   * the referral panel; otherwise to the single selected recipient. Each channel
   * is attempted independently and never aborts the others; the per-recipient
   * outcomes are collapsed into one result per channel. Any PDF is rendered once.
   * @throws OrderNotFoundException if the order isn't in the tenant
   */
  private async shareAllFor(
    kind: ShareKind,
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderAllDto,
    actorId: string,
  ): Promise<ShareOrderAllResult> {
    const cfg = SHARE_KINDS[kind];
    const ctx = await this.loadOrderForShareCtx(orderId, tenantId);
    const getPdf = cfg.printType
      ? this.makePrintPdfProvider(orderId, tenantId, cfg.printType)
      : undefined;
    const variables = cfg.variables(ctx);
    const tagContext = this.shareTagContext(cfg, ctx);
    const attachmentName = cfg.attachmentName?.(ctx);
    const selected = dto.recipientType ?? 'PATIENT';

    // Referral Panel Settings — honor Send Bills to Patient / B2B on bill shares.
    if (kind === 'bill') {
      await this.assertBillRecipientAllowed(tenantId, orderId, selected);
      // Share Bill obeys the SAME "paid bills only" branch rule as Print Bill.
      await this.assertBillPrintable(
        await this.findById(orderId, tenantId),
        tenantId,
      );
    }

    // Which recipient(s) each channel is sent to (and which one edits apply to).
    const targets: { recipient: ShareRecipient; matches: boolean }[] = [];
    if (cfg.sendBothOnAll && cfg.allowPanel) {
      targets.push({
        recipient: this.sharePatientRecipient(ctx),
        matches: selected === 'PATIENT',
      });
      if (ctx.referralPanel) {
        targets.push({
          recipient: this.sharePanelRecipient(ctx),
          matches: selected === 'PANEL',
        });
      }
    } else {
      targets.push({
        recipient: cfg.allowPanel
          ? this.shareRecipientOf(selected, ctx)
          : this.sharePatientRecipient(ctx),
        matches: true,
      });
    }

    const overrideFor = (
      channel: MessagingChannel,
      matches: boolean,
    ): string | undefined => {
      if (!matches) return undefined;
      return channel === MessagingChannel.EMAIL
        ? dto.email
        : channel === MessagingChannel.WHATSAPP
          ? dto.whatsapp
          : channel === MessagingChannel.SMS
            ? dto.sms
            : undefined;
    };

    const results: ShareChannelResult[] = [];
    for (const channel of cfg.channels) {
      const outcomes: ShareChannelResult[] = [];
      for (const t of targets) {
        try {
          const logs = await this.shareService.dispatchDeliverable(
            tenantId,
            branchId,
            cfg.feature,
            channel,
            t.recipient,
            overrideFor(channel, t.matches),
            actorId,
            getPdf,
            variables,
            attachmentName,
            tagContext,
          );
          outcomes.push({ channel, status: 'QUEUED', logId: logs[0]?.id });
        } catch (err) {
          outcomes.push(this.shareService.classifyError(channel, err));
        }
      }
      results.push(this.aggregateChannel(channel, outcomes));
    }

    // In-app (IAM) — order creator + referral parties (not the patient).
    try {
      const notificationId = await this.shareService.dispatchIam(
        tenantId,
        branchId,
        cfg.feature,
        this.shareIamTargets(ctx),
        actorId,
        variables,
        {
          verb: cfg.iamVerb,
          subject: cfg.iamSubject,
          actorEntityType: 'STAFF',
        },
        tagContext,
      );
      results.push({
        channel: MessagingChannel.IAM,
        status: 'QUEUED',
        logId: notificationId,
      });
    } catch (err) {
      results.push(this.shareService.classifyError(MessagingChannel.IAM, err));
    }

    return { orderId: ctx.id, results };
  }

  // ── Public per-kind share wrappers (called by OrderController) ──

  /** Order-bill share preload (feature `order_bill_as_attachment`, accounts_biling PDF). */
  getBillShareInfo(orderId: string, tenantId: string, branchId: string | null) {
    return this.getShareInfoFor('bill', orderId, tenantId, branchId);
  }
  shareBill(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderChannelDto,
    actorId: string,
  ) {
    return this.shareOneFor('bill', orderId, tenantId, branchId, dto, actorId);
  }
  shareBillAll(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderAllDto,
    actorId: string,
  ) {
    return this.shareAllFor('bill', orderId, tenantId, branchId, dto, actorId);
  }

  /** Quotation share preload (feature `lab_quotation_as_attachment`, lab_quotation_print PDF; Send All → patient + panel). */
  getQuoteShareInfo(
    orderId: string,
    tenantId: string,
    branchId: string | null,
  ) {
    return this.getShareInfoFor('quote', orderId, tenantId, branchId);
  }
  shareQuote(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderChannelDto,
    actorId: string,
  ) {
    return this.shareOneFor('quote', orderId, tenantId, branchId, dto, actorId);
  }
  shareQuoteAll(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderAllDto,
    actorId: string,
  ) {
    return this.shareAllFor('quote', orderId, tenantId, branchId, dto, actorId);
  }

  /** Appointment-confirmation share preload (feature `lab_create_appointment_inform_patient`, no PDF; patient only). */
  getAppointmentShareInfo(
    orderId: string,
    tenantId: string,
    branchId: string | null,
  ) {
    return this.getShareInfoFor('appointment', orderId, tenantId, branchId);
  }
  shareAppointment(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderChannelDto,
    actorId: string,
  ) {
    return this.shareOneFor(
      'appointment',
      orderId,
      tenantId,
      branchId,
      dto,
      actorId,
    );
  }
  shareAppointmentAll(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderAllDto,
    actorId: string,
  ) {
    return this.shareAllFor(
      'appointment',
      orderId,
      tenantId,
      branchId,
      dto,
      actorId,
    );
  }

  /** TRF share preload (Accession pages; feature `order_invoice_as_attachment`, `trf_print` PDF). */
  getTrfShareInfo(orderId: string, tenantId: string, branchId: string | null) {
    return this.getShareInfoFor('trf', orderId, tenantId, branchId);
  }
  shareTrf(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderChannelDto,
    actorId: string,
  ) {
    return this.shareOneFor('trf', orderId, tenantId, branchId, dto, actorId);
  }
  shareTrfAll(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderAllDto,
    actorId: string,
  ) {
    return this.shareAllFor('trf', orderId, tenantId, branchId, dto, actorId);
  }

  /**
   * List orders in the caller's tenant (offset pagination) with the patient ref,
   * referral refs, payment rollups (gross/discount/net) and active-item count.
   * Supports `search` (order code OR patient name/mobile/UMID)/`quoteId`
   * (`orderCode`), status/type/billing filters, patient id/name/mobile filters,
   * the four referral filters, `isBillGenerated`, an `orderDate` range, a
   * `quotationStatus` filter (EXPIRED derived from `quotationValidTill`), a
   * `section` scope, department/lab-test/lab-panel item filters, a derived
   * `sampleStatus` (PENDING/PARTIAL/COLLECTED), and the diagnostics flags
   * `isHomeVisit`/`isOutsource`/`isUrgent`. Defaults branch scope to the active branch;
   * an explicit `query.branchId` overrides it (SiteAdmin/cross-branch tooling).
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from JWT profile; may be null)
   * @param query search + filters + pagination
   */
  /**
   * Build the Prisma `where` for an order listing/aggregation from the shared
   * {@link ListOrdersDto} filter set. Extracted from {@link findAll} so the
   * detailed list, the Billing metric-card summary, and the user-wise summary
   * all filter identically (the cards must match the table). Also returns the
   * runtime quotation-validity context {@link findAll} needs to compute per-row
   * expiry (inert for non-quotation callers such as Billing).
   * @param query the filter DTO
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from the JWT profile); `query.branchId` wins
   * @returns the composed `where` plus the quotation validity value/unit/cutoff
   */
  private async buildOrderWhere(
    query: ListOrdersDto,
    tenantId: string,
    activeBranchId: string | null,
    opts?: {
      classificationCoarse?: boolean;
      departmentScopeIds?: string[];
      groupCombinedParents?: boolean;
    },
  ): Promise<{
    where: Prisma.OrderWhereInput;
    quotationValidityValue: number | null;
    quotationValidityUnit: RepeatIntervalUnit | null;
    quotationExpiryCutoff: Date | null;
  }> {
    const where: Prisma.OrderWhereInput = { tenantId, deletedAt: null };
    // A combined order is a PARENT aggregate container with no items/payments of
    // its own + two CHILD sub-orders that hold the real rows. Two list shapes:
    //  • Section-scoped tabs (Diagnostics/Radiology/OPD) AND every money
    //    AGGREGATION (Billing summary cards, Finance reports) operate on the real
    //    ledger, so they exclude PARENTs → CHILD + STANDALONE show/aggregate.
    //  • The unscoped Billings "All" list groups each combined order into a SINGLE
    //    PARENT row (its aggregated figures), so it excludes CHILDren →
    //    PARENT + STANDALONE show. `groupCombinedParents` (set only by the list,
    //    only when no `section` filter is active) selects that grouped view.
    where.orderKind =
      opts?.groupCombinedParents && !query.section
        ? { not: OrderKind.CHILD }
        : { not: OrderKind.PARENT };
    // Extra clauses are pushed here so independent filters compose (never
    // clobber each other by re-assigning `where.AND`).
    const and: Prisma.OrderWhereInput[] = [];

    // Branch scope: an explicit MULTI-branch selection wins (Finance reports'
    // branch multi-select); else a single `query.branchId`; else the active branch
    // (null active branch = tenant-wide for tenant-level profiles). Every branch is
    // ANDed with `tenantId` (+ RLS) below, so a client-supplied id can only ever
    // narrow WITHIN the caller's tenant — a foreign id just matches no rows.
    // `branchId` (the single resolved branch) is also used by the per-branch
    // quotation-expiry settings further down; the multi-select is never used on the
    // Quotations screen, so the active branch is the right single value there.
    const branchId = query.branchId ?? activeBranchId;
    if (query.branchIds && query.branchIds.length > 0) {
      where.branchId = { in: query.branchIds };
    } else if (branchId) {
      where.branchId = branchId;
    }

    // B2B Referral Panel isolation: force the panel filter for B2B sessions.
    applyB2bOrderScope(where, getReferralPanelId());

    // Department visibility scope (Order Console) — mirrors the Accession
    // In-House (`OrderSampleService.departmentScopeForSamples`) and Technician
    // Reporting (`LabReportService.buildListWhere`) rule, applied here at the
    // ORDER level: a staff user assigned to one or more departments sees only
    // orders that contain at least ONE item whose test/panel is visible to them,
    // where an item is visible when its department is unassigned (NULL →
    // everyone) OR one of the caller's departments. An order with multiple items
    // still appears when a single item matches (`some`). A user with NO
    // department assignment is UNRESTRICTED (empty `departmentScopeIds` → no
    // clause added), seeing every order. Opt-in per request via
    // `scopeByDepartment` so other `GET /orders` consumers (Billing, Quotations,
    // patient history) are never department-filtered. Pushed before the
    // `reportStatus` candidate scan so that scan honours the same visible set.
    const departmentScopeIds = opts?.departmentScopeIds ?? [];
    if (departmentScopeIds.length > 0) {
      const deptVisible = {
        OR: [
          { departmentId: null },
          { departmentId: { in: departmentScopeIds } },
        ],
      };
      // An item is visible when its test/panel department is unassigned (NULL →
      // everyone) OR one of the caller's departments — across BOTH service lines.
      // Radiology items MUST be included: a radiology sub-order (or a
      // radiology-only order) has no lab items, so a lab-only clause would hide
      // every radiology order from a department-scoped user. Radiology tests/
      // panels carry the same `departmentId` taxonomy, so the same rule applies.
      const itemDeptVisible: Prisma.OrderItemWhereInput = {
        deletedAt: null,
        OR: [
          { branchLabTest: { is: deptVisible } },
          { branchLabPanel: { is: deptVisible } },
          { branchRadiologyTest: { is: deptVisible } },
          { branchRadiologyPanel: { is: deptVisible } },
        ],
      };
      // A combined order's PARENT aggregate row holds NO items of its own — they
      // live on its CHILD sub-orders — so in the grouped ("All") view it is
      // visible when ANY child has a visible item. STANDALONE / CHILD rows match
      // on their own items (their `childOrders` is empty, so that arm is a
      // harmless no-op for them). Without this, combined orders would vanish from
      // the department-scoped "All" console.
      and.push({
        OR: [
          { items: { some: itemDeptVisible } },
          {
            childOrders: {
              some: { deletedAt: null, items: { some: itemDeptVisible } },
            },
          },
        ],
      });
    }

    // Quote ID takes precedence over the generic search. A bare `search` matches
    // the order code, the user-facing Order ID or the bill id, OR any of the
    // patient's name (parts or full) / mobile / UMID. It is matched literally: a
    // typed `%` or `_` is not a wildcard.
    const quoteId = query.quoteId?.trim();
    const search = escapeLike(query.search?.trim() ?? '');
    if (quoteId) {
      // The Quotations "Quote ID" box matches the internal order code AND the
      // user-facing Quote ID (`externalOrderId`, the create form's "Quote ID",
      // shown under the code in the list) — matching the code alone meant the ID
      // the user typed on the quote could never be found.
      and.push({
        OR: [
          { orderCode: { contains: quoteId, mode: 'insensitive' } },
          { externalOrderId: { contains: quoteId, mode: 'insensitive' } },
        ],
      });
    } else if (search) {
      where.OR = [
        { orderCode: { contains: search, mode: 'insensitive' } },
        // The user-facing Order ID: when set, it is what the lists show.
        { externalOrderId: { contains: search, mode: 'insensitive' } },
        { billId: { contains: search, mode: 'insensitive' } },
        // The linked appointment's code (APT-#####): the Appointments list shows it.
        {
          appointment: {
            is: { code: { contains: search, mode: 'insensitive' } },
          },
        },
        {
          patient: {
            is: {
              OR: [
                { firstName: { contains: search, mode: 'insensitive' } },
                { middleName: { contains: search, mode: 'insensitive' } },
                { lastName: { contains: search, mode: 'insensitive' } },
                { mobile: { contains: search, mode: 'insensitive' } },
                { umId: { contains: search, mode: 'insensitive' } },
                // A full name ("Asha Sharma") spans two columns, so each of its
                // words must match one of the name parts.
                {
                  AND: search.split(/\s+/).map((word) => ({
                    OR: [
                      { firstName: { contains: word, mode: 'insensitive' } },
                      { middleName: { contains: word, mode: 'insensitive' } },
                      { lastName: { contains: word, mode: 'insensitive' } },
                    ],
                  })),
                },
              ],
            },
          },
        },
      ];
    }

    // Multi-status filter (Billing scope) wins over the single-status filter.
    if (query.includeCheckedInAppointments && query.statuses?.length) {
      // Order Console: show the requested statuses PLUS checked-in appointments
      // (which stay `status = APPOINTMENT`). OR-ed into `and[]` so the two clauses
      // compose without one clobbering the other, and not-yet-checked-in
      // appointments are left out.
      and.push({
        OR: [
          { status: { in: query.statuses } },
          {
            status: OrderStatus.APPOINTMENT,
            appointment: {
              is: { status: { in: CHECKED_IN_APPOINTMENT_STATUSES } },
            },
          },
        ],
      });
    } else if (query.statuses?.length) {
      where.status = { in: query.statuses };
    } else if (query.status) {
      where.status = query.status;
    }
    // Scope to quotation-origin records (any non-null quotationStatus) so
    // converted quotes (now status = ORDER) stay on the Quotations screen. A
    // specific quotationStatus filter below overrides this broader scope.
    if (query.isQuotation && !query.quotationStatus) {
      where.quotationStatus = { not: null };
    }
    if (query.paymentStatus) where.paymentStatus = query.paymentStatus;
    if (query.billStatus) where.billStatus = query.billStatus;
    // Payment-mode filter: the order has a collected payment (PAYMENT entry) via
    // this mode. Pushed to `and[]` so it composes with other payment filters.
    if (query.paymentMode) {
      and.push({
        payments: {
          some: {
            deletedAt: null,
            entryType: PaymentEntryType.PAYMENT,
            paymentMode: query.paymentMode,
          },
        },
      });
    }
    if (query.appointmentStatus) {
      where.appointment = { is: { status: query.appointmentStatus } };
    }
    // Billing scope: drop appointment-only orders on which nothing has actually
    // been collected, so a freshly-created, unpaid appointment does not appear as
    // a bill. "Nothing paid" is keyed on the payment ledger (no PAYMENT entry
    // with a positive amount), NOT on `paymentStatus`: an appointment saved
    // without generating a bill is forced to `paymentStatus = PAID` (the no-bill
    // rule) even though ₹0 was collected, so a `paymentStatus`-based test would
    // wrongly keep it. Only the exact pair (status = APPOINTMENT AND paid = 0) is
    // excluded; a paid appointment (any positive PAYMENT entry) and every
    // non-appointment order stay visible. Pushed to `and[]` so it composes with
    // any status/payment filter without clobbering it.
    if (query.hideUnpaidAppointments) {
      and.push({
        NOT: {
          status: OrderStatus.APPOINTMENT,
          // Checked-in appointments (the patient has arrived) are billable
          // regardless of payment, so they are NOT hidden — only not-yet-checked-in
          // appointments qualify for the unpaid-hide rule.
          appointment: {
            is: { status: { notIn: CHECKED_IN_APPOINTMENT_STATUSES } },
          },
          payments: {
            none: {
              deletedAt: null,
              entryType: PaymentEntryType.PAYMENT,
              paidAmount: { gt: 0 },
            },
          },
        },
      });
      // Billing scope also excludes drafts and quotations outright — the Billings
      // screen must never show them (a DRAFT/QUOTE could otherwise surface as a
      // "Not Paid" bill with a Make Payment action). `hideUnpaidAppointments` is
      // sent only by the Billings list, so this is scoped to that screen and
      // leaves the Quotations/Drafts screens untouched. Enforced server-side so it
      // holds even if the client omits the explicit status filter. Pushed to
      // `and[]` so it composes with (never clobbers) any status filter.
      and.push({ status: { notIn: [OrderStatus.DRAFT, OrderStatus.QUOTE] } });
    }
    if (query.orderType) where.orderType = query.orderType;
    if (query.billingType) where.billingType = query.billingType;
    if (query.patientId) where.patientId = query.patientId;
    if (query.userId) where.createdBy = query.userId;
    if (query.referredByDoctorId) {
      where.referredByDoctorId = query.referredByDoctorId;
    }
    if (query.referralPanelId) where.referralPanelId = query.referralPanelId;
    // B2B filter: presence (or absence) of a referral panel. Pushed to `and[]`
    // so it never clobbers an explicit `referralPanelId` filter.
    if (query.isB2b !== undefined) {
      and.push({ referralPanelId: query.isB2b ? { not: null } : null });
    }
    if (query.internalReferralId) {
      where.internalReferralId = query.internalReferralId;
    }
    if (query.externalReferralId) {
      where.externalReferralId = query.externalReferralId;
    }
    if (query.isBillGenerated !== undefined) {
      where.isBillGenerated = query.isBillGenerated;
    }
    if (query.orderDateType) where.orderDateType = query.orderDateType;
    if (query.isUrgent !== undefined) where.isUrgentBill = query.isUrgent;
    if (query.dateFrom || query.dateTo) {
      where.orderDate = {};
      if (query.dateFrom) where.orderDate.gte = new Date(query.dateFrom);
      if (query.dateTo) where.orderDate.lte = new Date(query.dateTo);
    }
    // Appointment-date range (filters `appointmentAt`, which carries a time, so
    // the upper bound is stretched to the end of that day to stay inclusive).
    if (query.appointmentDateFrom || query.appointmentDateTo) {
      // `appointmentAt` is a true UTC instant; the filter bounds are business-local
      // calendar days, so convert each day boundary (local 00:00 … 23:59:59.999)
      // to its UTC equivalent via the tenant zone — otherwise a "today" filter is
      // offset by the tenant's UTC offset.
      const { timezone } = await this.tenantService.getLocale(tenantId);
      const appointmentAt: Prisma.DateTimeFilter = {};
      if (query.appointmentDateFrom) {
        appointmentAt.gte = fromBranchLocalInstant(
          new Date(`${query.appointmentDateFrom.slice(0, 10)}T00:00:00.000Z`),
          timezone,
        );
      }
      if (query.appointmentDateTo) {
        appointmentAt.lte = fromBranchLocalInstant(
          new Date(`${query.appointmentDateTo.slice(0, 10)}T23:59:59.999Z`),
          timezone,
        );
      }
      where.appointmentAt = appointmentAt;
    }

    // Diagnostics-only flags (home visit / outsource) scope to the diagnostics
    // relation. These are independent of the `section` scope below — an order can
    // carry a diagnostics relation (home-visit/sample-source metadata) whether or
    // not it also has lab items, so they stay a relation filter.
    const diagnosticsWhere: Prisma.OrderDiagnosticsWhereInput = {};
    let hasDiagnosticsRelationFilter = false;
    if (query.isHomeVisit !== undefined) {
      diagnosticsWhere.isHomeVisit = query.isHomeVisit;
      hasDiagnosticsRelationFilter = true;
    }
    if (query.isOutsource !== undefined) {
      diagnosticsWhere.sampleSource = query.isOutsource
        ? SampleSource.SUPPLIED
        : SampleSource.IN_HOUSE;
      hasDiagnosticsRelationFilter = true;
    }
    if (hasDiagnosticsRelationFilter)
      where.diagnostics = { is: diagnosticsWhere };
    if (query.section === 'OPD') where.opd = { is: {} };
    if (query.section === 'DIAGNOSTICS') {
      // A combined CHILD sub-order is pinned to ONE section (its `section` field),
      // so it is matched by that field ALONE — never by its items. This keeps the
      // two children of a combined order mutually exclusive even when a stray
      // cross-section item lands on one of them (a radiology child carrying a lab
      // line would otherwise surface here too), so Radiology + Diagnostics
      // reconcile to All. It also keeps a refund-pending child (emptied of items
      // but still holding collected money) in its own section until refunded.
      // A non-CHILD order (STANDALONE; PARENT is already excluded) has no `section`,
      // so it is classified by its ITEMS: a lab test/panel or a free-text `direct`
      // line. Matching on items — not the `OrderDiagnostics` relation, which is
      // created whenever the Diagnostics service is enabled on the form even for a
      // radiology order — keeps a radiology-only standalone out of this panel.
      and.push({
        OR: [
          { orderKind: OrderKind.CHILD, section: OrderSection.DIAGNOSTICS },
          {
            orderKind: { not: OrderKind.CHILD },
            items: {
              some: {
                deletedAt: null,
                OR: [
                  { branchLabTestId: { not: null } },
                  { branchLabPanelId: { not: null } },
                  { direct: { not: null } },
                ],
              },
            },
          },
        ],
      });
    }
    if (query.section === 'RADIOLOGY') {
      // Mirror of DIAGNOSTICS: a CHILD is matched by its `section` field ALONE
      // (mutually exclusive across a combined order's two children → reconciliation
      // holds; refund-pending children stay put). A non-CHILD (STANDALONE) order is
      // classified by its radiology ITEMS — the `OrderRadiology` metadata row is
      // optional (only written when a radiologist/department/technician is filled),
      // so matching the relation would miss plain radiology orders.
      and.push({
        OR: [
          { orderKind: OrderKind.CHILD, section: OrderSection.RADIOLOGY },
          {
            orderKind: { not: OrderKind.CHILD },
            items: {
              some: {
                deletedAt: null,
                OR: [
                  { branchRadiologyTestId: { not: null } },
                  { branchRadiologyPanelId: { not: null } },
                ],
              },
            },
          },
        ],
      });
    }

    // Item-relation filters (department / test / panel / sample status) are
    // pushed as separate AND clauses so several can co-exist without a single
    // `items` key overwriting the others.
    // Classification filters (department / category / sub-category). The exact id
    // frequently lives on the MASTER catalogue, not the branch copy, so a precise
    // Prisma match on the branch scalar alone would silently drop master-
    // classified orders. The billing/report path passes `classificationCoarse`:
    // the DB clause is relaxed to "has a classifiable line" (a superset) and the
    // exact, master-aware match is re-applied in-app in `loadBillingOrders`, so a
    // filtered report still reconciles (cards = Σ records = Σ groups). Other
    // callers (the order list) keep the precise branch-scalar match.
    const classificationCoarse = opts?.classificationCoarse ?? false;
    if (query.departmentId) {
      and.push(
        classificationCoarse
          ? {
              items: {
                some: {
                  deletedAt: null,
                  OR: [
                    { branchLabTestId: { not: null } },
                    { branchLabPanelId: { not: null } },
                  ],
                },
              },
            }
          : {
              items: {
                some: {
                  deletedAt: null,
                  ...(await this.departmentFilterClause(
                    tenantId,
                    query.departmentId,
                  )),
                },
              },
            },
      );
    }
    if (query.categoryId) {
      and.push(
        classificationCoarse
          ? {
              items: {
                some: {
                  deletedAt: null,
                  OR: [
                    { branchLabTestId: { not: null } },
                    { branchLabPanelId: { not: null } },
                  ],
                },
              },
            }
          : {
              items: {
                some: {
                  deletedAt: null,
                  OR: [
                    { branchLabTest: { is: { categoryId: query.categoryId } } },
                    {
                      branchLabPanel: { is: { categoryId: query.categoryId } },
                    },
                  ],
                },
              },
            },
      );
    }
    if (query.subCategoryId) {
      // Only lab tests carry a sub-category (panels do not), so this matches on
      // the test relation alone (coarse: any test line).
      and.push(
        classificationCoarse
          ? {
              items: {
                some: { deletedAt: null, branchLabTestId: { not: null } },
              },
            }
          : {
              items: {
                some: {
                  deletedAt: null,
                  branchLabTest: { is: { subCategoryId: query.subCategoryId } },
                },
              },
            },
      );
    }
    if (query.branchLabTestId) {
      and.push({
        items: {
          some: {
            deletedAt: null,
            ...(await this.labTestFilterClause(
              tenantId,
              query.branchLabTestId,
            )),
          },
        },
      });
    }
    if (query.branchLabPanelId) {
      and.push({
        items: {
          some: { deletedAt: null, branchLabPanelId: query.branchLabPanelId },
        },
      });
    }
    if (query.sampleStatus) {
      // Order-level collection progress (PENDING/PARTIAL/COLLECTED), derived
      // from the workflow items' `collectedAt` — shared with the Accession
      // "Collection Status" filter via `buildCollectionProgressWhere` so the two
      // can never drift (bill-only items are excluded there).
      and.push(buildCollectionProgressWhere(query.sampleStatus));
    }
    if (query.labReportStatus) {
      // Per-report status (Order Console "Report Status"): the order has at
      // least one live report currently in this status — the same reports
      // `deriveReportStatusCounts` counts for the column (bill-only items
      // excluded, items with no report yet never match). Pushed before the
      // `reportStatus` candidate scan below so that scan sees the narrowed set.
      and.push({
        items: {
          some: {
            deletedAt: null,
            ...COLLECTION_WORKFLOW_ITEM_WHERE,
            labReports: {
              some: {
                deletedAt: null,
                // a report back in Saved with a live Provisional copy counts as PROVISIONAL here, as in the column
                ...effectiveReportStatusWhere(query.labReportStatus),
              },
            },
          },
        },
      });
    }
    if (query.reportStatus) {
      // Reuses `deriveReportStatus` — the same function that computes the
      // displayed "Order Status" — instead of re-expressing its rule as a
      // second, hand-synced set of Prisma where-clauses (which is how this
      // filter previously drifted out of sync with a panel item's true
      // member-test count; see `deriveReportStatus`'s doc comment). Runs
      // against whatever `where`/`and` conditions are already assembled at
      // this point (tenant/branch/B2B scope/search) — it doesn't need the
      // filters built further below (patientName, quotationStatus): pushing
      // one more `id: { in: ... }` onto `and` still composes correctly with
      // those once `buildOrderWhere` ANDs everything together at the end.
      const candidates = await this.prisma.order.findMany({
        where: and.length ? { ...where, AND: and } : where,
        select: {
          id: true,
          items: {
            where: { deletedAt: null },
            select: {
              branchLabTest: { select: { isBillOnlyTest: true } },
              branchLabPanel: { select: { id: true, isBillOnlyTest: true } },
              labReports: {
                where: { deletedAt: null },
                select: {
                  status: true,
                  memberBranchLabTestId: true,
                  lastReleasedVersionId: true,
                },
              },
            },
          },
        },
      });
      // Match the displayed reportStatus: bill-only items have no workflow/reports
      // and are excluded from the derivation, so exclude them from the filter too.
      const candidateWorkflowItems = (c: (typeof candidates)[number]) =>
        c.items.filter(
          (it) =>
            !it.branchLabTest?.isBillOnlyTest &&
            !it.branchLabPanel?.isBillOnlyTest,
        );
      const reportStatusPanelIds = [
        ...new Set(
          candidates
            .flatMap((c) =>
              candidateWorkflowItems(c).map((it) => it.branchLabPanel?.id),
            )
            .filter((id): id is string => id != null),
        ),
      ];
      const reportStatusPanelCounts =
        await this.panelMemberCounts(reportStatusPanelIds);
      const matchedIds = candidates
        .filter(
          (c) =>
            deriveReportStatus(
              candidateWorkflowItems(c),
              reportStatusPanelCounts,
            ) === query.reportStatus,
        )
        .map((c) => c.id);
      and.push({ id: { in: matchedIds } });
    }

    // Patient name / mobile via the to-one patient relation filter.
    const patientName = query.patientName?.trim();
    const patientMobile = query.patientMobile?.trim();
    if (patientName || patientMobile) {
      const patientWhere: Prisma.PatientWhereInput = {};
      if (patientName) {
        // Every whitespace-separated word must match one of the name parts, so a
        // full name ("Asha Sharma") finds the patient whose first + last name it
        // spans. A single word behaves exactly as before.
        const nameWords = patientName.split(/\s+/).filter(Boolean);
        patientWhere.AND = nameWords.map((word) => ({
          OR: [
            { firstName: { contains: word, mode: 'insensitive' } },
            { middleName: { contains: word, mode: 'insensitive' } },
            { lastName: { contains: word, mode: 'insensitive' } },
          ],
        }));
      }
      if (patientMobile) {
        patientWhere.mobile = { contains: patientMobile, mode: 'insensitive' };
      }
      where.patient = { is: patientWhere };
    }

    // ── Quotation expiry: computed at RUNTIME from the CURRENT branch settings
    // + each quote's order date (no cron, no persisted "expired" flag). We read
    // the branch's validity (value + unit) once and derive a single cutoff
    // instant: a DRAFT quote is EXPIRED once its order date is older than
    // (now − validity). Scoped to the Quotations screen (`isQuotation`); other
    // order listings keep the raw stored status (`quotationExpiryCutoff` stays
    // null). Degrades gracefully to "nothing expired" when no branch is
    // resolvable (e.g. a tenant-level profile). ──
    const now = new Date();
    let quotationValidityValue: number | null = null;
    let quotationValidityUnit: RepeatIntervalUnit | null = null;
    let quotationExpiryCutoff: Date | null = null;
    if (query.isQuotation && branchId) {
      const settings = await this.registrationSettingsService.getForBranch(
        tenantId,
        branchId,
      );
      quotationValidityValue = settings.Quotation_QuotationValidityValue;
      quotationValidityUnit = settings.Quotation_QuotationValidityUnit;
      quotationExpiryCutoff = subtractInterval(
        now,
        quotationValidityValue,
        quotationValidityUnit,
      );
    }

    if (query.quotationStatus) {
      switch (query.quotationStatus) {
        case QuotationStatus.CONVERTED:
          where.quotationStatus = QuotationStatus.CONVERTED;
          break;
        case QuotationStatus.EXPIRED:
          // A DRAFT quote whose order date has passed the current validity
          // window (or a legacy row already stored as EXPIRED).
          and.push({
            OR: [
              { quotationStatus: QuotationStatus.EXPIRED },
              ...(quotationExpiryCutoff
                ? [
                    {
                      quotationStatus: QuotationStatus.DRAFT,
                      orderDate: { lt: quotationExpiryCutoff },
                    },
                  ]
                : []),
            ],
          });
          break;
        case QuotationStatus.DRAFT:
          // DRAFT that is still within its validity window.
          where.quotationStatus = QuotationStatus.DRAFT;
          if (quotationExpiryCutoff) {
            and.push({ orderDate: { gte: quotationExpiryCutoff } });
          }
          break;
      }
    } else if (query.quotationStatuses?.length) {
      // Multi-value checkbox filter (Quotations screen): an order matches when
      // its effective quotation status is ANY of the selected values. Each value
      // reuses the same runtime derivation as the single-value filter above
      // (EXPIRED folds in DRAFTs past the validity cutoff; DRAFT excludes them).
      const statusOrs: Prisma.OrderWhereInput[] = [];
      for (const st of query.quotationStatuses) {
        switch (st) {
          case QuotationStatus.CONVERTED:
            statusOrs.push({ quotationStatus: QuotationStatus.CONVERTED });
            break;
          case QuotationStatus.EXPIRED:
            statusOrs.push({
              OR: [
                { quotationStatus: QuotationStatus.EXPIRED },
                ...(quotationExpiryCutoff
                  ? [
                      {
                        quotationStatus: QuotationStatus.DRAFT,
                        orderDate: { lt: quotationExpiryCutoff },
                      },
                    ]
                  : []),
              ],
            });
            break;
          case QuotationStatus.DRAFT:
            statusOrs.push(
              quotationExpiryCutoff
                ? {
                    quotationStatus: QuotationStatus.DRAFT,
                    orderDate: { gte: quotationExpiryCutoff },
                  }
                : { quotationStatus: QuotationStatus.DRAFT },
            );
            break;
        }
      }
      if (statusOrs.length) and.push({ OR: statusOrs });
    }

    if (and.length) where.AND = and;

    return {
      where,
      quotationValidityValue,
      quotationValidityUnit,
      quotationExpiryCutoff,
    };
  }

  /**
   * Build the Prisma `orderBy` for the order list from the whitelisted
   * `sortBy`/`sortOrder` (see {@link ORDER_SORT_KEYS}). Maps each key to a stored
   * column, a to-one relation, or a denormalized billing-rollup column. Relation
   * and name sorts add a stable `createdAt` tie-break. Defaults to newest-first
   * (`createdAt desc`) when no sort is requested, preserving the previous
   * behaviour. All sorting happens in the database — never client-side.
   * @param sortBy whitelisted sort column (undefined → default)
   * @param sortOrder `asc` | `desc` (undefined → `desc`)
   */
  private buildOrderListOrderBy(
    sortBy: OrderSortKey | undefined,
    sortOrder: 'asc' | 'desc' | undefined,
  ):
    | Prisma.OrderOrderByWithRelationInput
    | Prisma.OrderOrderByWithRelationInput[] {
    const dir: Prisma.SortOrder = sortOrder === 'asc' ? 'asc' : 'desc';
    switch (sortBy) {
      case 'orderDate':
        return [{ orderDate: dir }, { createdAt: dir }];
      case 'createdAt':
        return { createdAt: dir };
      case 'checkedInAt':
        return [{ checkedInAt: dir }, { createdAt: dir }];
      case 'appointmentAt':
        return [{ appointmentAt: dir }, { createdAt: dir }];
      case 'appointmentCreatedAt':
        return [{ appointment: { createdAt: dir } }, { createdAt: dir }];
      case 'orderCode':
        return { orderCode: dir };
      case 'billId':
        return [{ billId: dir }, { createdAt: dir }];
      case 'externalOrderId':
        return [{ externalOrderId: dir }, { createdAt: dir }];
      case 'status':
        return [{ status: dir }, { createdAt: 'desc' }];
      case 'paymentStatus':
        return [{ paymentStatus: dir }, { createdAt: 'desc' }];
      case 'billStatus':
        return [{ billStatus: dir }, { createdAt: 'desc' }];
      case 'refundStatus':
        return [{ refundStatus: dir }, { createdAt: 'desc' }];
      case 'patientName':
        return [
          { patient: { firstName: dir } },
          { patient: { lastName: dir } },
          { createdAt: 'desc' },
        ];
      case 'referralPanel':
        return [{ referralPanel: { name: dir } }, { createdAt: 'desc' }];
      case 'referredBy':
        return [
          { referredByDoctor: { firstName: dir } },
          { referredByDoctor: { lastName: dir } },
          { createdAt: 'desc' },
        ];
      case 'grossAmount':
        return [{ grossAmount: dir }, { createdAt: 'desc' }];
      case 'discountAmount':
        return [{ discountAmount: dir }, { createdAt: 'desc' }];
      case 'netAmount':
        return [{ netAmount: dir }, { createdAt: 'desc' }];
      case 'paidAmount':
        return [{ paidAmount: dir }, { createdAt: 'desc' }];
      case 'balanceAmount':
        return [{ balanceAmount: dir }, { createdAt: 'desc' }];
      case 'refundedAmount':
        return [{ refundedAmount: dir }, { createdAt: 'desc' }];
      default:
        return { createdAt: 'desc' };
    }
  }

  /**
   * Move the booked section(s) along with a date-only patch (Appointments ›
   * Reschedule sends just `appointmentAt`). The order form reads the date back
   * from the section and saves it again, so a section left at the old date would
   * undo the reschedule on the next save. Only sections that already carry a date
   * move, and only that column changes. A patch carrying a section is skipped: the
   * section upsert writes its own date.
   * @param tx active Prisma transaction client (already tenant-scoped)
   * @param tenantId tenant scope
   * @param orderId the order being patched
   * @param dto the patch
   */
  private async moveScheduledSectionsInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
    dto: UpdateOrderDto,
  ): Promise<void> {
    if (!dto.appointmentAt || dto.diagnostics || dto.opd || dto.radiology) {
      return;
    }
    const scheduled = {
      where: { orderId, tenantId, appointmentAt: { not: null } },
      data: { appointmentAt: new Date(dto.appointmentAt) },
    };
    await tx.orderDiagnostics.updateMany(scheduled);
    await tx.orderOpd.updateMany(scheduled);
    await tx.orderRadiology.updateMany(scheduled);
  }

  /**
   * Whether a person holds an active profile at a branch, or a tenant-level one
   * (`branchId = null`, e.g. business admin), which covers every branch.
   * @param tenantId tenant scope (from JWT)
   * @param personId the caller
   * @param branchId the branch being asked for
   */
  async hasBranchProfile(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<boolean> {
    const profile = await this.prisma.userBranchProfile.findFirst({
      where: {
        tenantId,
        personId,
        isActive: true,
        branchStatus: StaffStatus.ACTIVE,
        deletedAt: null,
        OR: [{ branchId }, { branchId: null }],
      },
      select: { id: true },
    });
    return profile !== null;
  }

  /**
   * List orders (paginated) with the payment rollups every billing/quotation
   * column needs. Filters are built by {@link buildOrderWhere}; the row map adds
   * the per-order money totals (gross, discount, net, paid, tds, due, refunds)
   * and the runtime quotation expiry.
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from the JWT profile)
   * @param query filters + pagination
   * @returns a paginated page of {@link OrderListRow}
   */
  async findAll(
    tenantId: string,
    activeBranchId: string | null,
    query: ListOrdersDto,
    personId?: string,
  ): Promise<PaginatedResult<OrderListRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // A single patient's order history (Patient Detail) is business-wide, like
    // their dues: patients are tenant-scoped, so orders placed at any branch are
    // shown. An explicit `branchId` still narrows it; quotations keep the active
    // branch (their expiry comes from that branch's settings).
    const scopeBranchId =
      query.patientId && !query.isQuotation ? null : activeBranchId;
    // Order Console department visibility: only resolve the caller's departments
    // when the screen opts in (`scopeByDepartment`). A user with no department
    // assignment resolves to an empty set → unrestricted (see `buildOrderWhere`).
    const departmentScopeIds =
      query.scopeByDepartment && personId
        ? await this.userDepartmentScope.resolveDepartmentIds(
            tenantId,
            personId,
          )
        : [];
    const {
      where,
      quotationValidityValue,
      quotationValidityUnit,
      quotationExpiryCutoff,
    } = await this.buildOrderWhere(query, tenantId, scopeBranchId, {
      departmentScopeIds,
      groupCombinedParents: query.groupCombined === true,
    });

    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: ORDER_LIST_INCLUDE,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: this.buildOrderListOrderBy(query.sortBy, query.sortOrder),
      }),
      this.prisma.order.count({ where }),
    ]);

    const orderIds = rows.map((r) => r.id);
    // Grouped ("All" console) mode surfaces one row per logical order with its
    // sub-orders stacked; child ids are needed so each sub-row resolves its own
    // panel-member counts and radiology status.
    const isGrouped = query.groupCombined === true;
    const childOrderIds = isGrouped
      ? rows.flatMap((r) => r.childOrders.map((c) => c.id))
      : [];
    const panelIds = [
      ...new Set(
        rows
          .flatMap((r) => [
            ...r.items.map((it) => it.branchLabPanel?.id),
            ...r.childOrders.flatMap((c) =>
              c.items.map((it) => it.branchLabPanel?.id),
            ),
          ])
          .filter((id): id is string => id != null),
      ),
    ];
    const panelMemberCounts = await this.panelMemberCounts(panelIds);
    const panelMembers = await this.panelMemberTests(tenantId, panelIds);
    const [
      counts,
      collectionByOrderId,
      invoiceCodes,
      cancelBlocked,
      notes,
      radiologyStatusByOrder,
      radiologyDepartmentsByOrder,
    ] = await Promise.all([
      this.countItemsByOrder(tenantId, orderIds),
      collectionProgressByOrder(this.prisma, tenantId, orderIds),
      this.invoicedOrderCodes(tenantId, orderIds),
      this.cancelBlockedReasons(tenantId, orderIds),
      // Order Console notes icons - opt-in, other list screens skip the queries.
      query.includeNoteCounts
        ? this.noteCountsByOrder(tenantId, orderIds)
        : Promise.resolve(null),
      // Include child ids so a grouped PARENT's per-section sub-rows resolve their
      // own radiology stage (the parent itself has no studies).
      this.radiologyStatusByOrder(tenantId, [...orderIds, ...childOrderIds]),
      this.radiologyDepartmentsByOrder(tenantId, orderIds),
    ]);
    const data: OrderListRow[] = rows.map((r) => {
      // Authoritative gross/discount/net/paid via the shared rollup helper —
      // derived from the persisted item prices and the persisted order-discount
      // mode/value so that a PERCENT discount is recomputed against the *current*
      // item total (not a stale frozen amount). Legacy orders (no mode/value)
      // retain the previous Σ-payment behaviour. Detail responses share this
      // exact derivation (see `findById`), so the list and detail never diverge.
      // A combined PARENT row holds no ledger of its own: aggregate its billing
      // figures from its CHILD sub-orders (each rolled up with its own
      // discount handling, then summed). Only the grouped Billings "All" list
      // surfaces PARENT rows here; every other caller excludes them, so a
      // STANDALONE / CHILD row rolls up its own items + payments as before.
      const isParentRow = r.orderKind === OrderKind.PARENT;
      let grossAmount = 0;
      let discountAmount = 0;
      let netAmount = 0;
      let paidAmount = 0;
      let tdsAmount = 0;
      let refundedAmount = 0;
      let refundChargeTotal = 0;
      // Aggregated cancellation charge across a parent's children — folds into the
      // row's `cancellationCharge` so the FE's effective-paid/balance (which
      // subtracts it) matches the parent's stored aggregate status.
      let childCancellationCharge = 0;
      if (isParentRow) {
        for (const child of r.childOrders) {
          const roll = this.billingRollups(child.payments, child.items);
          grossAmount += roll.grossAmount;
          discountAmount += roll.discountAmount;
          netAmount += roll.netAmount;
          paidAmount += roll.paidAmount;
          childCancellationCharge += toNum(child.cancellationCharge);
          tdsAmount += child.payments.reduce(
            (s, p) => s + toNum(p.tdsDeduction),
            0,
          );
          refundedAmount += child.payments.reduce(
            (s, p) => s + toNum(p.refundAmount),
            0,
          );
          refundChargeTotal += child.payments.reduce(
            (s, p) => s + toNum(p.refundCharge),
            0,
          );
        }
        grossAmount = roundToTwoDecimalPlaces(grossAmount);
        discountAmount = roundToTwoDecimalPlaces(discountAmount);
        netAmount = roundToTwoDecimalPlaces(netAmount);
        paidAmount = roundToTwoDecimalPlaces(paidAmount);
      } else {
        const roll = this.billingRollups(r.payments, r.items);
        grossAmount = roll.grossAmount;
        discountAmount = roll.discountAmount;
        netAmount = roll.netAmount;
        paidAmount = roll.paidAmount;
        tdsAmount = r.payments.reduce((s, p) => s + toNum(p.tdsDeduction), 0);
        refundedAmount = r.payments.reduce(
          (s, p) => s + toNum(p.refundAmount),
          0,
        );
        refundChargeTotal = r.payments.reduce(
          (s, p) => s + toNum(p.refundCharge),
          0,
        );
      }
      const dueAmount = Math.max(0, netAmount - paidAmount);
      const count = counts.get(r.id);
      // Workflow-facing item view: bill-only tests/panels are billed but never
      // enter the lab workflow, so they're excluded from the Order Console's
      // item names and report-status derivation (they have no samples/reports).
      // `r.items` (all items) still feeds `billingRollups` above so they're billed.
      const workflowItems = r.items.filter(
        (it) =>
          !it.branchLabTest?.isBillOnlyTest &&
          !it.branchLabPanel?.isBillOnlyTest,
      );
      // Items driving the displayed Module/item-names/count: for a combined PARENT
      // row these live on the CHILD sub-orders (the parent has none of its own).
      // Report-status/report-counts stay keyed off `workflowItems` (empty for a
      // parent → PENDING/0), which is the correct fallback — the grouped "All" row
      // is a billing view, not a workflow row.
      const displayItems = isParentRow
        ? r.childOrders.flatMap((c) => c.items)
        : r.items;
      const displayWorkflowItems = displayItems.filter(
        (it) =>
          !it.branchLabTest?.isBillOnlyTest &&
          !it.branchLabPanel?.isBillOnlyTest,
      );
      // Runtime expiry (Quotations screen only): anchor on the order date, or
      // the quote's createdAt when no order date is set. `computedQuotationExpiryAt`
      // is the absolute expiry the FE renders as "valid till"; a DRAFT quote is
      // EXPIRED once its anchor predates the cutoff. Null cutoff (non-quotation
      // listing / no branch) leaves the raw stored status untouched.
      const quoteAnchor = r.orderDate ?? r.createdAt;
      const computedQuotationExpiryAt =
        quotationValidityValue != null && quotationValidityUnit != null
          ? addInterval(
              quoteAnchor,
              quotationValidityValue,
              quotationValidityUnit,
            )
          : null;
      const effectiveQuotationStatus =
        quotationExpiryCutoff != null &&
        r.quotationStatus === QuotationStatus.DRAFT &&
        quoteAnchor < quotationExpiryCutoff
          ? QuotationStatus.EXPIRED
          : r.quotationStatus;
      // The order this quote was converted into (most recent), if any — surfaces
      // the "View Order" link on a CONVERTED quotation row.
      const converted = r.convertedOrder[0] ?? null;
      // The module sections this order spans, derived from its ITEMS (plus the OPD
      // relation) — the authoritative classification the frontend uses to route a
      // row into the Diagnostics / Radiology panels and to label its "Module"
      // (e.g. "Combined" when it carries both lab and radiology items).
      const sections = deriveOrderSections(displayItems, r.opd != null);
      return {
        ...r,
        itemCount: isParentRow ? displayItems.length : (count?.total ?? 0),
        collectedItemCount: count?.collected ?? 0,
        // Sample Status: derived from the order's SAMPLES (any collect path sets
        // them), not from the item flag above — see `collection-progress.util`.
        collectionStatus: collectionByOrderId.get(r.id) ?? 'PENDING',
        // Order-level "Order Status": derived per-test from each item's LabReport.
        reportStatus: deriveReportStatus(workflowItems, panelMemberCounts),
        // Per-status report counts (all nine LabReport statuses) + the item
        // display names — drive the Order Console's "Report Status" and
        // "Order Item" columns. Counted per report so they match the technician
        // worklist; names resolved from the already-included test/panel refs.
        // Bill-only items are excluded (no workflow, no reports).
        reportStatusCounts: deriveReportStatusCounts(workflowItems),
        itemNames: orderItemNames(displayWorkflowItems),
        itemDetails: orderItemDetails(displayWorkflowItems, panelMembers),
        grossAmount,
        discountAmount,
        netAmount,
        tdsAmount,
        dueAmount,
        paidAmount,
        refundedAmount,
        refundChargeTotal,
        effectiveQuotationStatus,
        computedQuotationExpiryAt,
        convertedOrderId: converted?.id ?? null,
        // The converted order's order code (searchable in the Order Console) —
        // used to pre-search the order when "View Order" opens the console.
        convertedOrderCode: converted?.orderCode ?? null,
        // Invoice-lock: an order with an active invoice link can no longer be
        // updated or cancelled (enforced by the frontend UI and the backend
        // update/cancel guards).
        hasInvoice: invoiceCodes.has(r.id),
        invoiceCode: invoiceCodes.get(r.id) ?? null,
        // Radiology "Order Status": the aggregated current stage of the order's
        // RadiologyStudy rows (null for non-radiology orders). Drives the Radiology
        // Order Console's Order Status column.
        radiologyStatus: radiologyStatusByOrder.get(r.id) ?? null,
        // Distinct department names across the order's radiology studies — drives
        // the Radiology Order Console's Department column.
        radiologyDepartments: radiologyDepartmentsByOrder.get(r.id) ?? [],
        // Consultant / Radiologist (+ designation) and aggregated TaT for the
        // combined Order Console's "All" tab — derived from the already-included
        // OPD/radiology relation and the items' TAT metadata (no extra query).
        ...(() => {
          const consultant = deriveConsultant(r);
          // TAT is read off the row's own items (which carry the TAT metadata);
          // a combined PARENT row has none of its own (null TaT), but the console
          // lists the CHILD sub-orders, each of which carries its items + TAT.
          const tat = deriveOrderTat(r.items);
          return {
            consultantName: consultant.name,
            consultantDesignation: consultant.designation,
            ...tat,
          };
        })(),
        // Grouped ("All" console) sub-orders: one row per logical order stacking
        // its per-section sub-orders. A standalone order yields a single entry
        // (itself); a combined PARENT yields one per CHILD. Only built in grouped
        // mode so section-scoped lists stay lean.
        ...(isGrouped
          ? {
              subOrders:
                r.childOrders.length > 0
                  ? r.childOrders.map((c) =>
                      buildSubRow(c, radiologyStatusByOrder, panelMemberCounts),
                    )
                  : [buildSubRow(r, radiologyStatusByOrder, panelMemberCounts)],
            }
          : {}),
        // Module sections this order spans (item-derived) — drives the frontend's
        // Diagnostics/Radiology panel split and the Billing "Module" label.
        sections,
        // A grouped PARENT row carries its children's summed cancellation charge
        // (it has none of its own) so the FE's balance math matches its status.
        // Kept a Prisma.Decimal (like the column) — the ResponseInterceptor
        // converts it to a number for the JSON response.
        ...(isParentRow
          ? {
              cancellationCharge: new Prisma.Decimal(
                roundToTwoDecimalPlaces(childCancellationCharge),
              ),
            }
          : {}),
        cancelBlockedReason: cancelBlocked.get(r.id) ?? null,
        ...(notes ? { noteCounts: notes.get(r.id) ?? emptyNoteCounts() } : {}),
      };
    });
    return { data, total, page, limit };
  }

  /**
   * Aggregate each order's `RadiologyStudy` rows into one "current stage" for the
   * Radiology Order Console's Order Status column. An order can have several
   * studies (one per radiology item); the overall status is the LEAST-advanced
   * active (non-cancelled) study — the stage the order as a whole is still at —
   * or `CANCELLED` when every study is cancelled. Orders with no studies (i.e.
   * non-radiology orders) are absent from the map.
   * @param tenantId tenant scope
   * @param orderIds the listed order ids
   * @returns map of orderId → aggregated {@link RadiologyStudyStatus}
   */
  private async radiologyStatusByOrder(
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, RadiologyStudyStatus>> {
    const result = new Map<string, RadiologyStudyStatus>();
    if (orderIds.length === 0) return result;
    const studies = await this.prisma.radiologyStudy.findMany({
      where: { tenantId, orderId: { in: orderIds }, deletedAt: null },
      select: { orderId: true, status: true },
    });
    // Lifecycle rank: the lowest active rank is the order's current stage. HOLD
    // ranks lowest so a held study surfaces for attention; CANCELLED is terminal.
    const RANK: Record<RadiologyStudyStatus, number> = {
      HOLD: 0,
      NEW: 1,
      SCHEDULED: 2,
      ACQUIRED: 3,
      REPORTED: 4,
      VALIDATED: 5,
      APPROVED: 6,
      PUBLISHED: 7,
      CANCELLED: 99,
    };
    const byOrder = new Map<string, RadiologyStudyStatus[]>();
    for (const s of studies) {
      const list = byOrder.get(s.orderId) ?? [];
      list.push(s.status);
      byOrder.set(s.orderId, list);
    }
    for (const [orderId, statuses] of byOrder) {
      const active = statuses.filter(
        (st) => st !== RadiologyStudyStatus.CANCELLED,
      );
      if (active.length === 0) {
        result.set(orderId, RadiologyStudyStatus.CANCELLED);
        continue;
      }
      const current = active.reduce((lowest, st) =>
        RANK[st] < RANK[lowest] ? st : lowest,
      );
      result.set(orderId, current);
    }
    return result;
  }

  /**
   * Resolve each order's distinct radiology department names from its
   * `RadiologyStudy` rows (`departmentId` is a logical reference with no
   * relation, so names are resolved in one batched Department lookup). Orders
   * with no radiology studies are absent from the map.
   * @param tenantId tenant scope
   * @param orderIds the listed order ids
   * @returns map of orderId → distinct department names
   */
  private async radiologyDepartmentsByOrder(
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (orderIds.length === 0) return result;
    const studies = await this.prisma.radiologyStudy.findMany({
      where: { tenantId, orderId: { in: orderIds }, deletedAt: null },
      select: { orderId: true, departmentId: true },
    });
    const deptIds = [
      ...new Set(
        studies
          .map((s) => s.departmentId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (deptIds.length === 0) return result;
    const depts = await this.prisma.department.findMany({
      where: { id: { in: deptIds }, tenantId },
      select: { id: true, name: true },
    });
    const nameById = new Map(depts.map((d) => [d.id, d.name]));
    const byOrder = new Map<string, Set<string>>();
    for (const s of studies) {
      const name = s.departmentId ? nameById.get(s.departmentId) : null;
      if (!name) continue;
      const set = byOrder.get(s.orderId) ?? new Set<string>();
      set.add(name);
      byOrder.set(s.orderId, set);
    }
    for (const [orderId, names] of byOrder) {
      result.set(orderId, [...names]);
    }
    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Finance → Billing: one shared filtering + financial-allocation layer.
  //
  //  Active filters → buildOrderWhere → applyDimensionScope → loadBillingOrders →
  //  per-order/per-line allocation → { detailed records, grouped summary, cards }.
  //  Every Billing consumer (records / summary / grouped) runs through here, so
  //  the metric cards, the summary and the detailed records always describe the
  //  same dataset and reconcile exactly for a given tab + filters.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Distribute an integer `amount` across `weights` proportionally, exactly
   * (Σ result === amount when `sumW > 0`) using the largest-remainder method.
   */
  private allocateProportional(
    amount: number,
    weights: number[],
    sumW: number,
  ): number[] {
    const out = new Array<number>(weights.length).fill(0);
    if (weights.length === 0 || amount === 0 || sumW <= 0) return out;
    // The largest-remainder method below only reconciles exactly (Σ === amount)
    // over INTEGER units — so it runs in whole paise (amount's smallest unit)
    // rather than rupees, which may carry a fraction. Converting back to
    // rupees at the end keeps Σ result === amount to the paisa even when
    // `amount` is a decimal (e.g. ₹133.33 split across weighted lines).
    const amountPaise = Math.round(amount * 100);
    const raw = weights.map((w) => (amountPaise * w) / sumW);
    const floors = raw.map((x) => Math.floor(x));
    let rem = amountPaise - floors.reduce((s, x) => s + x, 0);
    const byFrac = raw
      .map((x, i) => ({ i, frac: x - Math.floor(x) }))
      .sort((a, b) => b.frac - a.frac);
    for (const { i } of byFrac) {
      if (rem <= 0) break;
      floors[i] = (floors[i] ?? 0) + 1;
      rem--;
    }
    return floors.map((paise) => roundToTwoDecimalPlaces(paise / 100));
  }

  /**
   * Fill `amount` into the lines by ASCENDING `applicable` value, capping each
   * line at its applicable amount (the Billing payment-allocation rule: the
   * cheapest test/panel is settled first). Σ result === min(amount, Σapplicable).
   */
  private fillAscending(amount: number, applicable: number[]): number[] {
    const out = new Array<number>(applicable.length).fill(0);
    let rem = amount;
    const order = applicable
      .map((v, i) => ({ i, v }))
      .sort((a, b) => a.v - b.v);
    for (const { i, v } of order) {
      if (rem <= 0) break;
      const take = Math.min(v, rem);
      out[i] = take;
      rem = roundToTwoDecimalPlaces(rem - take);
    }
    return out;
  }

  /** Sum an order's active payment ledger into the order-level money figures. */
  /** An all-zero {@link BillingFigures}. */
  private zeroFigures(): BillingFigures {
    return {
      gross: 0,
      discount: 0,
      net: 0,
      paid: 0,
      due: 0,
      tds: 0,
      cash: 0,
      upi: 0,
      bankTransfer: 0,
      debitCard: 0,
      creditCard: 0,
      refundAmount: 0,
      cancelAmount: 0,
    };
  }

  /** Add every field of `f` into `acc` (mutates `acc`). */
  private addFigures(acc: BillingFigures, f: BillingFigures): void {
    acc.gross += f.gross;
    acc.discount += f.discount;
    acc.net += f.net;
    acc.paid += f.paid;
    acc.due += f.due;
    acc.tds += f.tds;
    acc.cash += f.cash;
    acc.upi += f.upi;
    acc.bankTransfer += f.bankTransfer;
    acc.debitCard += f.debitCard;
    acc.creditCard += f.creditCard;
    acc.refundAmount += f.refundAmount;
    acc.cancelAmount += f.cancelAmount;
  }

  /**
   * Order-level money figures, with `paidAmount` bucketed by payment mode. For a
   * `collection` report `paid` is the sum of the five physical receipt modes
   * (WALLET excluded); for `billing` it stays the full ledger paid.
   */
  private rawOrderLevelFigures(
    order: BillingOrder,
    report: BillingReport,
  ): BillingFigures {
    // Authoritative gross/discount/net via the shared helper — recomputes a
    // PERCENT order discount against the current item total, fixing a frozen
    // stale amount. Legacy orders (no persisted mode/value) are unchanged.
    const totals = computeBillingTotals(
      order.payments.map((p) => ({
        totalAmount: toNum(p.totalAmount),
        orderDiscount: toNum(p.orderDiscount),
        netAmount: toNum(p.netAmount),
        orderDiscountMode: p.orderDiscountMode ?? null,
        orderDiscountValue:
          p.orderDiscountValue != null ? toNum(p.orderDiscountValue) : null,
      })),
      order.items.map((it) => ({
        unitPrice: toNum(it.unitPrice),
        discount: toNum(it.discount),
      })),
    );

    // Payment-mode bucketing and per-row ledger sums — unchanged.
    let tds = 0;
    let cash = 0;
    let upi = 0;
    let bankTransfer = 0;
    let debitCard = 0;
    let creditCard = 0;
    let wallet = 0;
    let refundAmount = 0;
    // TDS part of the shares the system wrote from invoice receipts: it settles the
    // order but is not cash received, so it stays out of the payment-mode buckets.
    let invoiceTdsShare = 0;
    for (const p of order.payments) {
      tds += toNum(p.tdsDeduction);
      // REFUND rows carry `refundAmount` (0 on PAYMENT rows) — Σ = total refunded.
      refundAmount += toNum(p.refundAmount);
      const rowTdsShare = p.invoicePaymentId ? toNum(p.tdsDeduction) : 0;
      invoiceTdsShare += rowTdsShare;
      const a = toNum(p.paidAmount) - rowTdsShare;
      switch (p.paymentMode) {
        case PaymentMode.CASH:
          cash += a;
          break;
        case PaymentMode.UPI:
          upi += a;
          break;
        case PaymentMode.BANK_TRANSFER:
          bankTransfer += a;
          break;
        case PaymentMode.CARD:
          debitCard += a; // CARD → Debit Card
          break;
        case PaymentMode.CREDIT:
          creditCard += a; // CREDIT → Credit Card
          break;
        case PaymentMode.WALLET:
          wallet += a;
          break;
      }
    }
    const receipts = cash + upi + bankTransfer + debitCard + creditCard;
    // Outstanding counts the invoice TDS share as paid (it settles the order);
    // Collection counts only money actually received, but must not show that share as
    // still due.
    let paid =
      report === 'collection' ? receipts : receipts + wallet + invoiceTdsShare;
    if (report === 'outstanding' && order.status !== OrderStatus.CANCELLED) {
      // Money already refunded (and any retained refund charge) is no longer paid, so the order owes it again:
      // the same effective-paid rule the order's stored balance and status use. Without this, an order whose
      // payment was refunded (for example a patient's payment returned when the order moved to a Credit panel)
      // looks less owed than it is, and the invoice made for it comes out short. A cancelled order owes nothing
      // and keeps its old figure.
      let refundChargeSum = 0;
      for (const p of order.payments) refundChargeSum += toNum(p.refundCharge);
      paid = computeEffectivePaid(
        paid,
        toNum(order.cancellationCharge),
        refundAmount,
        refundChargeSum,
      );
    }
    const settledWithoutCash = report === 'collection' ? invoiceTdsShare : 0;
    return {
      gross: totals.gross,
      discount: totals.discount,
      net: totals.net,
      paid: roundToTwoDecimalPlaces(paid),
      due: roundToTwoDecimalPlaces(
        Math.max(0, totals.net - paid - settledWithoutCash),
      ),
      tds: roundToTwoDecimalPlaces(tds),
      cash: roundToTwoDecimalPlaces(cash),
      upi: roundToTwoDecimalPlaces(upi),
      bankTransfer: roundToTwoDecimalPlaces(bankTransfer),
      debitCard: roundToTwoDecimalPlaces(debitCard),
      creditCard: roundToTwoDecimalPlaces(creditCard),
      refundAmount: roundToTwoDecimalPlaces(refundAmount),
      // The cancellation charge retained on the order (Cancel report).
      cancelAmount: toNum(order.cancellationCharge),
    };
  }

  /**
   * True when the order must be shown without billed amounts: a CANCELLED order in the
   * Billing report (list rows, cards, User-wise and every dimension). Collection, Refund,
   * Cancel and Outstanding keep their own rules.
   */
  private isCancelledBillingView(
    order: BillingOrder,
    report: BillingReport,
  ): boolean {
    return report === 'billing' && order.status === OrderStatus.CANCELLED;
  }

  /**
   * The figures an order contributes to a report at order level. For a cancelled order in the Billing report
   * (decided 2026-12-24) the billed amounts are shown as 0: a cancelled order bills nothing and owes nothing.
   * The only money still shown is what the lab still holds (paid minus refunded), so a cancelled order that
   * was never refunded does not disappear; the refund and the cancellation charge keep their figures. The stored
   * order values are untouched (the Refund dialog and the Cancel report still read them).
   */
  private orderLevelFigures(
    order: BillingOrder,
    report: BillingReport,
  ): BillingFigures {
    const raw = this.rawOrderLevelFigures(order, report);
    if (!this.isCancelledBillingView(order, report)) return raw;
    const held = roundToTwoDecimalPlaces(
      Math.max(0, raw.paid - raw.refundAmount),
    );
    const modes = [
      raw.cash,
      raw.upi,
      raw.bankTransfer,
      raw.debitCard,
      raw.creditCard,
    ];
    const split = this.allocateProportional(
      held,
      modes,
      modes.reduce((a, b) => a + b, 0),
    );
    return {
      ...raw,
      gross: 0,
      discount: 0,
      net: 0,
      due: 0,
      tds: 0,
      paid: held,
      cash: split[0] ?? 0,
      upi: split[1] ?? 0,
      bankTransfer: split[2] ?? 0,
      debitCard: split[3] ?? 0,
      creditCard: split[4] ?? 0,
    };
  }

  /**
   * Resolve, for a set of orders, each order's current outstanding `due` and its
   * four referral-party FKs — the single sanctioned reuse point for the Invoice
   * module (CLAUDE.md rule #3: injected via DI, never a direct file import). Uses
   * the SAME `orderLevelFigures(o, 'outstanding')` the Outstanding report uses, so
   * invoicing stays reconciled with that report by construction.
   *
   * Runs inside the caller's tenant transaction (`tx`) so the reads share the RLS
   * GUC set by `withTenant`.
   *
   * @param tx active tenant-scoped transaction client (from `withTenant`)
   * @param tenantId tenant scope (defence in depth on top of RLS)
   * @param orderIds the source order ids to resolve
   * @returns a map keyed by order id → `{ due, party FKs }`; ids that don't resolve
   *   to an active order in the tenant are simply absent from the map
   */
  async getOutstandingInfoForOrders(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderIds: string[],
  ): Promise<
    Map<
      string,
      {
        due: number;
        referralPanelId: string | null;
        referredByDoctorId: string | null;
        internalReferralId: string | null;
        externalReferralId: string | null;
      }
    >
  > {
    const orders = await tx.order.findMany({
      where: { id: { in: orderIds }, tenantId, deletedAt: null },
      include: BILLING_ORDER_INCLUDE,
    });
    const result = new Map<
      string,
      {
        due: number;
        referralPanelId: string | null;
        referredByDoctorId: string | null;
        internalReferralId: string | null;
        externalReferralId: string | null;
      }
    >();
    for (const o of orders) {
      result.set(o.id, {
        due: this.orderLevelFigures(o, 'outstanding').due,
        referralPanelId: o.referralPanelId,
        referredByDoctorId: o.referredByDoctorId,
        internalReferralId: o.internalReferralId,
        externalReferralId: o.externalReferralId,
      });
    }
    return result;
  }

  /**
   * Load a set of orders with their billing figures for the Referral Invoice
   * print — the single sanctioned reuse point for the Invoice module (rule #3,
   * injected via DI). The figures come from the SAME `orderLevelFigures(o,
   * 'outstanding')` the Outstanding report and invoice creation use, so the
   * printed numbers reconcile with those screens by construction.
   * @param tenantId tenant scope
   * @param orderIds the invoice's source order ids
   * @returns one entry per order found (patient, items, payments included) with
   *   its gross / discount / net / paid / due; ids that do not resolve are omitted
   */
  async getOrdersForInvoicePrint(
    tenantId: string,
    orderIds: string[],
  ): Promise<
    Array<{
      order: BillingOrder;
      figures: {
        gross: number;
        discount: number;
        net: number;
        paid: number;
        due: number;
      };
    }>
  > {
    const orders = await this.prisma.order.findMany({
      where: { id: { in: orderIds }, tenantId, deletedAt: null },
      include: BILLING_ORDER_INCLUDE,
    });
    return orders.map((order) => {
      const f = this.orderLevelFigures(order, 'outstanding');
      return {
        order,
        figures: {
          gross: f.gross,
          discount: f.discount,
          net: f.net,
          paid: f.paid,
          due: f.due,
        },
      };
    });
  }

  /**
   * Resolve, for a set of PAYMENTS (collected receipts), each payment's collected
   * amount + its order's four referral-party FKs + the payment date + the order's
   * COLLECTION money figures prorated to that payment (order figure × payment.paid ÷
   * order collected). The single sanctioned reuse point for the Settlement module
   * (per-payment grain; CLAUDE.md rule #3 — injected via DI). `paid` is the
   * settlement basis (a single physical receipt's collected amount).
   *
   * Runs inside the caller's tenant transaction (`tx`) so the reads share the RLS
   * GUC set by `withTenant`.
   *
   * @param tx active tenant-scoped transaction client (from `withTenant`)
   * @param tenantId tenant scope (defence in depth on top of RLS)
   * @param paymentIds the source payment ids to resolve
   * @returns a map keyed by payment id → `{ paid, orderId, paymentDate, *Share, party
   *   FKs }`; ids that don't resolve to an active payment/order are simply absent
   */
  async getCollectionInfoForPayments(
    tx: Prisma.TransactionClient,
    tenantId: string,
    paymentIds: string[],
  ): Promise<
    Map<
      string,
      {
        paid: number;
        orderId: string;
        paymentDate: Date;
        grossShare: number;
        discountShare: number;
        netShare: number;
        dueShare: number;
        referralPanelId: string | null;
        referredByDoctorId: string | null;
        internalReferralId: string | null;
        externalReferralId: string | null;
      }
    >
  > {
    const result = new Map<
      string,
      {
        paid: number;
        orderId: string;
        paymentDate: Date;
        grossShare: number;
        discountShare: number;
        netShare: number;
        dueShare: number;
        referralPanelId: string | null;
        referredByDoctorId: string | null;
        internalReferralId: string | null;
        externalReferralId: string | null;
      }
    >();
    if (paymentIds.length === 0) return result;
    const payments = await tx.paymentDetails.findMany({
      where: { id: { in: paymentIds }, tenantId, deletedAt: null },
      select: {
        id: true,
        paidAmount: true,
        orderId: true,
        paymentDate: true,
        createdAt: true,
        invoicePaymentId: true,
        tdsDeduction: true,
      },
    });
    const orderIds = [...new Set(payments.map((p) => p.orderId))];
    const orders = await tx.order.findMany({
      where: { id: { in: orderIds }, tenantId, deletedAt: null },
      include: BILLING_ORDER_INCLUDE,
    });
    const figByOrder = new Map(
      orders.map((o) => [
        o.id,
        { fig: this.orderLevelFigures(o, 'collection'), order: o },
      ]),
    );
    for (const p of payments) {
      const entry = figByOrder.get(p.orderId);
      if (!entry) continue;
      const { fig, order: o } = entry;
      // Prorate the order-level figures to this payment's share of the order's
      // total collected, so per-payment snapshots reconcile to order totals.
      // A share written from an invoice receipt carries its TDS part in the same row:
      // only the cash part was collected, matching the Collection report's `paid`.
      const paidAmount =
        toNum(p.paidAmount) - (p.invoicePaymentId ? toNum(p.tdsDeduction) : 0);
      const factor = fig.paid > 0 ? paidAmount / fig.paid : 0;
      result.set(p.id, {
        paid: paidAmount,
        orderId: p.orderId,
        paymentDate: p.paymentDate ?? p.createdAt,
        grossShare: Math.round(fig.gross * factor),
        discountShare: Math.round(fig.discount * factor),
        netShare: Math.round(fig.net * factor),
        dueShare: Math.round(fig.due * factor),
        referralPanelId: o.referralPanelId,
        referredByDoctorId: o.referredByDoctorId,
        internalReferralId: o.internalReferralId,
        externalReferralId: o.externalReferralId,
      });
    }
    return result;
  }

  /**
   * Resolve, per PAYMENT, how much of its collected amount is already **reserved**
   * by settlements — used by the Settlement module (create eligibility + Approved
   * cap) and the Collection report (per-record remaining). A settlement reserves,
   * per source payment, its `approvedAmount` weighted by that payment's share of the
   * settlement's basis: `approvedAmount × collectedAmount / paidAmount`. Summed over
   * the payment's links whose settlement is NOT rejected and NOT soft-deleted.
   *
   * Derived (not stored) so it stays correct when Approved is edited/approved and
   * frees automatically when a settlement is rejected. Queries the
   * `settlement_source_payments` table directly (not the Settlement service) to
   * avoid a circular module dependency.
   *
   * @param client tenant-scoped client — pass the active `tx` when inside a
   *   `withTenant` block (e.g. settlement create), else the request-scoped
   *   `this.prisma` (e.g. the Collection report read).
   * @param tenantId tenant scope (defence in depth on top of RLS)
   * @param paymentIds the payment ids to resolve
   * @param excludeSettlementId when set, ignore this settlement's own links — so a
   *   settlement can compute how much its payments are committed to OTHER
   *   settlements (used to cap its Approved without counting itself).
   * @returns map of payment id → reserved amount (whole rupees; absent = 0)
   */
  async getReservedForPayments(
    client: Prisma.TransactionClient,
    tenantId: string,
    paymentIds: string[],
    excludeSettlementId?: string,
  ): Promise<Map<string, number>> {
    const reserved = new Map<string, number>();
    if (paymentIds.length === 0) return reserved;
    const links = await client.settlementSourcePayment.findMany({
      where: {
        tenantId,
        paymentId: { in: paymentIds },
        deletedAt: null,
        ...(excludeSettlementId
          ? { settlementId: { not: excludeSettlementId } }
          : {}),
        settlement: {
          is: { status: { not: SettlementStatus.REJECTED }, deletedAt: null },
        },
      },
      select: {
        paymentId: true,
        collectedAmount: true,
        settlement: { select: { approvedAmount: true, paidAmount: true } },
      },
    });
    for (const l of links) {
      const paid = l.settlement.paidAmount;
      if (paid <= 0) continue;
      const share = l.collectedAmount / paid;
      const contribution = Math.round(l.settlement.approvedAmount * share);
      reserved.set(
        l.paymentId,
        (reserved.get(l.paymentId) ?? 0) + contribution,
      );
    }
    return reserved;
  }

  /**
   * {@link rawAllocateOrderLines}, shown the way {@link orderLevelFigures} shows the order: for a cancelled
   * order in the Billing report every line has no billed amount and carries only its share of the money the
   * lab still holds, so item-dimension tabs reconcile with the order-level figures.
   */
  private allocateOrderLines(
    order: BillingOrder,
    report: BillingReport,
    classMap?: ClassificationFallback,
  ): AllocatedBillingLine[] {
    const lines = this.rawAllocateOrderLines(order, report, classMap);
    if (!this.isCancelledBillingView(order, report)) return lines;
    const view = this.orderLevelFigures(order, report);
    const heldByLine = this.allocateProportional(
      view.paid,
      lines.map((l) => l.paid),
      lines.reduce((sum, l) => sum + l.paid, 0),
    );
    const modes = [
      view.cash,
      view.upi,
      view.bankTransfer,
      view.debitCard,
      view.creditCard,
    ];
    const modeTotal = modes.reduce((a, b) => a + b, 0);
    return lines.map((l, k) => {
      const held = heldByLine[k] ?? 0;
      const split = this.allocateProportional(held, modes, modeTotal);
      return {
        ...l,
        gross: 0,
        discount: 0,
        net: 0,
        due: 0,
        tds: 0,
        paid: held,
        cash: split[0] ?? 0,
        upi: split[1] ?? 0,
        bankTransfer: split[2] ?? 0,
        debitCard: split[3] ?? 0,
        creditCard: split[4] ?? 0,
      };
    });
  }

  /**
   * Allocate the order-level money across its line items so the per-line sums
   * reconcile with the order totals exactly:
   * - `gross` per line = `unitPrice` (Σ = totalAmount).
   * - `discount` per line = its proportional share of the order-level discount
   *   (weighted by the line's post-item-discount value; Σ = orderDiscount).
   * - `net` per line = `(unitPrice − itemDiscount) − discountShare`
   *   (Σ = totalAmount − Σ itemDiscount − orderDiscount = netAmount).
   * - `paid` per line = filled by ASCENDING net (cheapest line settled first),
   *   capped at the line's net (Σ paid = paidAmount).
   * - `tds` per line = its proportional share of the order TDS, weighted by net
   *   (TDS is a % of net, so it spreads evenly; Σ tds = tdsDeduction).
   * - `due` per line = `net − paid` (Σ = order due).
   */
  private rawAllocateOrderLines(
    order: BillingOrder,
    report: BillingReport,
    classMap?: ClassificationFallback,
  ): AllocatedBillingLine[] {
    const fig = this.rawOrderLevelFigures(order, report);
    // Only the ORDER-LEVEL discount is shared proportionally across lines; each
    // line's own item discount is added back per-line below. (`fig.discount`
    // already bundles order + every item discount, so using it here would
    // double-count the item discounts.)
    const orderDiscount = order.payments.reduce(
      (s, p) => s + toNum(p.orderDiscount),
      0,
    );
    const netTotal = fig.net;
    const paidTotal = fig.paid;
    const tdsTotal = fig.tds;
    const items = order.items;
    const base = items.map((it) =>
      Math.max(0, it.unitPrice - toNum(it.discount)),
    );
    const sumBase = base.reduce((s, x) => s + x, 0);
    const discShare = this.allocateProportional(orderDiscount, base, sumBase);
    const net = items.map((_, k) =>
      roundToTwoDecimalPlaces(
        Math.max(0, (base[k] ?? 0) - (discShare[k] ?? 0)),
      ),
    );
    // If the ledger's netAmount disagrees with (Σ base − orderDiscount) — e.g.
    // visiting charges — nudge the largest line so Σ net === netAmount exactly.
    const netDrift = roundToTwoDecimalPlaces(
      netTotal - net.reduce((s, x) => s + x, 0),
    );
    if (netDrift !== 0 && net.length > 0) {
      let big = 0;
      for (let k = 1; k < net.length; k++) {
        if ((net[k] ?? 0) > (net[big] ?? 0)) big = k;
      }
      net[big] = Math.max(0, (net[big] ?? 0) + netDrift);
    }
    const paid = this.fillAscending(paidTotal, net);
    const sumNet = net.reduce((s, x) => s + x, 0);
    const tds = this.allocateProportional(tdsTotal, net, sumNet);
    // Refund + cancellation-charge are order-level events; spread them across the
    // lines proportionally by net (like TDS) so item-dimension tabs reconcile.
    const refund = this.allocateProportional(fig.refundAmount, net, sumNet);
    const cancel = this.allocateProportional(fig.cancelAmount, net, sumNet);
    // Split EACH line's paid across the payment modes, proportional to the order's
    // mode mix, so `Σ modes === the line's paid` exactly — reconciles for every
    // dimension, including when the paid was capped at net.
    const modeWeights = [
      fig.cash,
      fig.upi,
      fig.bankTransfer,
      fig.debitCard,
      fig.creditCard,
    ];
    const modeTotal = modeWeights.reduce((s, x) => s + x, 0);
    const cash: number[] = [];
    const upi: number[] = [];
    const bankTransfer: number[] = [];
    const debitCard: number[] = [];
    const creditCard: number[] = [];
    for (let k = 0; k < items.length; k++) {
      const split = this.allocateProportional(
        paid[k] ?? 0,
        modeWeights,
        modeTotal,
      );
      cash[k] = split[0] ?? 0;
      upi[k] = split[1] ?? 0;
      bankTransfer[k] = split[2] ?? 0;
      debitCard[k] = split[3] ?? 0;
      creditCard[k] = split[4] ?? 0;
    }
    return items.map((it, k) => {
      // Classification: prefer the branch scalar, fall back to the MASTER
      // catalogue (mapping usually lives there, not on the branch copy).
      const srcId =
        it.branchLabTest?.sourceLabTestId ??
        it.branchLabPanel?.sourceLabPanelId ??
        null;
      const master = srcId ? classMap?.get(srcId) : undefined;
      return {
        branchLabTestId: it.branchLabTestId,
        branchLabPanelId: it.branchLabPanelId,
        testName: it.branchLabTest?.testName ?? null,
        panelName: it.branchLabPanel?.panelName ?? null,
        testCode: it.branchLabTest?.testCode ?? null,
        panelCode: it.branchLabPanel?.panelCode ?? null,
        sourceLabTestId: it.branchLabTest?.sourceLabTestId ?? null,
        sourceLabPanelId: it.branchLabPanel?.sourceLabPanelId ?? null,
        departmentId:
          it.branchLabTest?.departmentId ??
          it.branchLabPanel?.departmentId ??
          master?.departmentId ??
          null,
        categoryId:
          it.branchLabTest?.categoryId ??
          it.branchLabPanel?.categoryId ??
          master?.categoryId ??
          null,
        subCategoryId:
          it.branchLabTest?.subCategoryId ?? master?.subCategoryId ?? null,
        // Gross is DERIVED as net + discount (not raw unitPrice): `net` is
        // reconciled to the ledger netAmount via the netDrift nudge, so any
        // order-level amount not represented by a line unitPrice (e.g. visiting
        // charges) is absorbed here too. Keeps `gross ≥ net` per line and
        // `Σ gross = netAmount + Σdiscount = totalAmount`. For an ordinary line
        // this equals unitPrice, so nothing changes for the common case.
        gross: roundToTwoDecimalPlaces(
          (net[k] ?? 0) + toNum(it.discount) + (discShare[k] ?? 0),
        ),
        // Full line discount = its own item discount + its share of the
        // order-level discount (Σ over lines = Σ itemDiscount + orderDiscount),
        // so gross − discount === net per line and the item-dimension discount
        // totals match the order-level Discount figure.
        discount: roundToTwoDecimalPlaces(
          toNum(it.discount) + (discShare[k] ?? 0),
        ),
        net: net[k] ?? 0,
        paid: paid[k] ?? 0,
        due: (net[k] ?? 0) - (paid[k] ?? 0),
        tds: tds[k] ?? 0,
        cash: cash[k] ?? 0,
        upi: upi[k] ?? 0,
        bankTransfer: bankTransfer[k] ?? 0,
        debitCard: debitCard[k] ?? 0,
        creditCard: creditCard[k] ?? 0,
        refundAmount: refund[k] ?? 0,
        cancelAmount: cancel[k] ?? 0,
      };
    });
  }

  /** Sum a set of allocated lines into money figures. */
  private sumLineFigures(lines: AllocatedBillingLine[]): BillingFigures {
    const f = this.zeroFigures();
    for (const l of lines) this.addFigures(f, l);
    return f;
  }

  /**
   * The classification dimensions whose group id lives on the master catalogue
   * when the branch row's own scalar is null — so they need the
   * {@link buildClassificationFallback} lookup.
   */
  private needsClassificationFallback(dimension: BillingDimension): boolean {
    return (
      dimension === 'department' ||
      dimension === 'category' ||
      dimension === 'subcategory'
    );
  }

  /** The item-level dimensions (money is allocated to matching lines). */
  private isItemDimension(dimension: BillingDimension): boolean {
    return (
      dimension === 'lab-test' ||
      dimension === 'lab-panel' ||
      dimension === 'department' ||
      dimension === 'category' ||
      dimension === 'subcategory'
    );
  }

  /** Whether an allocated line belongs to an item-level dimension. */
  private lineMatchesDimension(
    line: AllocatedBillingLine,
    dimension: BillingDimension,
  ): boolean {
    switch (dimension) {
      case 'lab-test':
        return !!line.branchLabTestId;
      case 'lab-panel':
        return !!line.branchLabPanelId;
      case 'department':
        return !!line.departmentId;
      case 'category':
        return !!line.categoryId;
      case 'subcategory':
        return !!line.subCategoryId;
      default:
        return false;
    }
  }

  /** The group id an allocated line contributes to, for an item-level dimension. */
  private lineGroupId(
    line: AllocatedBillingLine,
    dimension: BillingDimension,
  ): string | null {
    switch (dimension) {
      case 'lab-test':
        // Group by the stable test code so the same test across pricing lists
        // aggregates into one row (not one row per BranchLabTest id).
        return line.testCode ?? line.branchLabTestId;
      case 'lab-panel':
        return line.panelCode ?? line.branchLabPanelId;
      case 'department':
        return line.departmentId;
      case 'category':
        return line.categoryId;
      case 'subcategory':
        return line.subCategoryId;
      default:
        return null;
    }
  }

  /** The line's own group name (test/panel); classification names resolve by id. */
  private lineGroupName(
    line: AllocatedBillingLine,
    dimension: BillingDimension,
  ): string | null {
    if (dimension === 'lab-test') return line.testName;
    if (dimension === 'lab-panel') return line.panelName;
    return null;
  }

  /** Batch-resolve department / category / sub-category display names by id. */
  private async resolveClassificationNames(
    dimension: 'department' | 'category' | 'subcategory',
    ids: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    const map = new Map<string, string>();
    if (!unique.length) return map;
    const where = { id: { in: unique } };
    const select = { id: true, name: true };
    const rows =
      dimension === 'department'
        ? await this.prisma.department.findMany({ where, select })
        : dimension === 'category'
          ? await this.prisma.category.findMany({ where, select })
          : await this.prisma.subCategory.findMany({ where, select });
    for (const r of rows) map.set(r.id, r.name);
    return map;
  }

  /**
   * The money figures an order contributes to a dimension: order-level for the
   * whole-order dimensions (`all`/`userwise`/`b2b`/`ref-by`/`internal-referral`/
   * `external-referral`/`discount`); for the item-level dimensions (`lab-test`/
   * `lab-panel`/`department`/`category`/`subcategory`) the sum of that order's
   * allocated matching lines (so the order's other value is excluded and the
   * dimension reconciles with its own cards).
   */
  private dimensionFiguresForOrder(
    order: BillingOrder,
    dimension: BillingDimension,
    report: BillingReport,
    classMap?: ClassificationFallback,
    receipts?: ReceiptFilter,
  ): BillingFigures {
    if (this.isItemDimension(dimension)) {
      const lines = this.reportLines(order, report, classMap, receipts).filter(
        (l) => this.lineMatchesDimension(l, dimension),
      );
      return this.sumLineFigures(lines);
    }
    return this.reportFigures(order, report, receipts);
  }

  /**
   * Build the master-classification fallback for a set of orders: batch-loads
   * the `LabTest` / `LabPanel` department/category/sub-category for every source
   * id referenced by the orders' branch items, keyed by that source id. Empty
   * when no item carries a source id. Used so the department/category/
   * sub-category dimensions can classify branch rows whose own scalars are null
   * (the mapping lives on the master catalogue).
   */
  private async buildClassificationFallback(
    orders: BillingOrder[],
  ): Promise<ClassificationFallback> {
    const testIds = new Set<string>();
    const panelIds = new Set<string>();
    for (const o of orders) {
      for (const it of o.items) {
        const t = it.branchLabTest?.sourceLabTestId;
        if (t) testIds.add(t);
        const p = it.branchLabPanel?.sourceLabPanelId;
        if (p) panelIds.add(p);
      }
    }
    const map: ClassificationFallback = new Map();
    if (!testIds.size && !panelIds.size) return map;
    const [tests, panels] = await Promise.all([
      testIds.size
        ? this.prisma.labTest.findMany({
            where: { id: { in: [...testIds] } },
            select: {
              id: true,
              departmentId: true,
              categoryId: true,
              subCategoryId: true,
            },
          })
        : Promise.resolve([]),
      panelIds.size
        ? this.prisma.labPanel.findMany({
            where: { id: { in: [...panelIds] } },
            select: { id: true, departmentId: true, categoryId: true },
          })
        : Promise.resolve([]),
    ]);
    for (const t of tests) {
      map.set(t.id, {
        departmentId: t.departmentId,
        categoryId: t.categoryId,
        subCategoryId: t.subCategoryId,
      });
    }
    for (const p of panels) {
      // Panels carry no sub-category on the master catalogue.
      map.set(p.id, {
        departmentId: p.departmentId,
        categoryId: p.categoryId,
        subCategoryId: null,
      });
    }
    return map;
  }

  /** Narrow the base `where` to the orders a dimension covers. */
  private applyDimensionScope(
    where: Prisma.OrderWhereInput,
    dimension: BillingDimension,
  ): Prisma.OrderWhereInput {
    const and = (extra: Prisma.OrderWhereInput): Prisma.OrderWhereInput => ({
      AND: [where, extra],
    });
    // An order has a catalogue line that can carry this classification. The id
    // itself is resolved at group time (branch scalar OR the master-catalogue
    // fallback — see buildClassificationFallback), so the scope only checks that
    // a classifiable line exists; lines that resolve to no classification are
    // dropped when the figures/groups are built, keeping cards === Σ groups.
    const hasClassifiableLine = (
      field: 'departmentId' | 'categoryId' | 'subCategoryId',
    ): Prisma.OrderWhereInput =>
      and({
        items: {
          some: {
            deletedAt: null,
            OR: [
              { branchLabTestId: { not: null } },
              // Panels have no sub-category, so only tests qualify for it.
              ...(field === 'subCategoryId'
                ? []
                : [{ branchLabPanelId: { not: null } }]),
            ],
          },
        },
      });
    switch (dimension) {
      case 'b2b':
        return and({ referralPanelId: { not: null } });
      case 'ref-by':
        return and({ referredByDoctorId: { not: null } });
      case 'internal-referral':
        // Re-sourced to accession transfers: orders whose sample was sent to
        // another branch (INTERNAL SampleTransfer), not the order's referral FK.
        return and({
          orderSamples: {
            some: {
              deletedAt: null,
              transfers: {
                some: { deletedAt: null, kind: TransferKind.INTERNAL },
              },
            },
          },
        });
      case 'external-referral':
        // Orders whose sample was sent to an external partner (EXTERNAL transfer).
        return and({
          orderSamples: {
            some: {
              deletedAt: null,
              transfers: {
                some: { deletedAt: null, kind: TransferKind.EXTERNAL },
              },
            },
          },
        });
      case 'lab-test':
        return and({
          items: { some: { deletedAt: null, branchLabTestId: { not: null } } },
        });
      case 'lab-panel':
        return and({
          items: { some: { deletedAt: null, branchLabPanelId: { not: null } } },
        });
      case 'department':
        return hasClassifiableLine('departmentId');
      case 'category':
        return hasClassifiableLine('categoryId');
      case 'subcategory':
        return hasClassifiableLine('subCategoryId');
      case 'discount':
        // A discount was applied — order-level OR any line-level.
        return and({
          OR: [
            {
              payments: { some: { deletedAt: null, orderDiscount: { gt: 0 } } },
            },
            { items: { some: { deletedAt: null, discount: { gt: 0 } } } },
          ],
        });
      case 'int-ref-user':
        // Orders naming an internal referral user (order's Referral Details).
        return and({ internalReferralId: { not: null } });
      case 'ext-ref-user':
        // Orders naming an external referral user (order's Referral Details).
        return and({ externalReferralId: { not: null } });
      case 'outsource':
        // Orders sent to an external lab via an accession OUTSOURCE transfer
        // (the /accession/outsource view), NOT the diagnostics sample source.
        return and({
          orderSamples: {
            some: {
              deletedAt: null,
              transfers: {
                some: { deletedAt: null, kind: TransferKind.OUTSOURCE },
              },
            },
          },
        });
      case 'back-dated':
        return and({ orderDateType: OrderDateType.BACKTRACKED });
      case 'advance-dated':
        return and({ orderDateType: OrderDateType.ADVANCE_DATED });
      case 'home-collection':
        // Home-visit orders (the booking lives on the diagnostics section).
        return and({ diagnostics: { is: { isHomeVisit: true } } });
      // Whole-dataset dimensions carry no extra scope beyond the base `where`.
      case 'all':
      case 'userwise':
        return where;
      default: {
        // Exhaustive guard: an unrecognized dimension must NEVER silently fall
        // through to the unscoped `where` (that would leak a branch-wide set into
        // a financial report). The `never` assignment makes adding a new
        // BillingDimension a compile error until it is handled here.
        const unhandled: never = dimension;
        throw new Error(`Unhandled billing dimension: ${String(unhandled)}`);
      }
    }
  }

  /**
   * The person a Finance report holds responsible for a record — the actor its
   * "… By" column shows and its Userwise PDF groups by:
   * - Billing / Outstanding → the order creator.
   * - Collection → the payment's collector (`paymentCollectedById`, set on
   *   per-payment rows), else the order creator (receipts recorded before the
   *   collector was captured).
   * - Refund → the collector of the LATEST refund entry that captured one, else
   *   the order's last editor (the refund was applied via update / cancel).
   * - Cancel → the order's last editor (who cancelled it).
   * One rule for the column ({@link enrichReportRows}) and the Registration
   * filter ({@link loadBillingOrders}), so the two can never disagree.
   * @param report the active report
   * @param row an order (or a per-payment Collection record row)
   * @returns the responsible `Person.id`, or null when none was recorded
   */
  private reportActorId(
    report: BillingReport,
    row: Pick<BillingOrder, 'createdBy' | 'updatedBy' | 'payments'> & {
      paymentCollectedById?: string | null;
    },
  ): string | null {
    switch (report) {
      case 'collection':
        return row.paymentCollectedById ?? row.createdBy ?? null;
      case 'refund':
        return this.latestRefunderId(row.payments) ?? row.updatedBy ?? null;
      case 'cancel':
        return row.updatedBy ?? null;
      default:
        return row.createdBy ?? null; // billing, outstanding
    }
  }

  /**
   * The collector of the latest REFUND ledger entry that recorded one. Ranked by
   * `createdAt` (the billing include has no `orderBy`); on a tie, or when a row
   * carries no timestamp, the later array entry wins — the previous
   * "last in array order" rule.
   */
  private latestRefunderId(
    payments: Pick<
      BillingOrder['payments'][number],
      'entryType' | 'collectedBy' | 'createdAt'
    >[],
  ): string | null {
    let latest: { by: string; at: number } | null = null;
    for (const p of payments) {
      if (p.entryType !== PaymentEntryType.REFUND || !p.collectedBy) continue;
      const at = p.createdAt ? new Date(p.createdAt).getTime() : -Infinity;
      if (!latest || at >= latest.at) latest = { by: p.collectedBy, at };
    }
    return latest?.by ?? null;
  }

  /**
   * DB pre-filter for {@link ReportActorScope}. Exact for the creator (Billing /
   * Outstanding) and the canceller (Cancel). For Refund and Collection it admits
   * every order the person COULD be responsible for; `loadBillingOrders` then
   * keeps only the exact matches (latest refunder / own receipts).
   * @param report the active report
   * @param personId the caller (from the JWT)
   */
  private reportActorWhere(
    report: BillingReport,
    personId: string,
  ): Prisma.OrderWhereInput {
    switch (report) {
      case 'cancel':
        return { updatedBy: personId };
      case 'refund':
        return {
          OR: [
            {
              payments: {
                some: {
                  deletedAt: null,
                  entryType: PaymentEntryType.REFUND,
                  collectedBy: personId,
                },
              },
            },
            { updatedBy: personId },
          ],
        };
      case 'collection': {
        const receipt = {
          deletedAt: null,
          entryType: PaymentEntryType.PAYMENT,
          paidAmount: { gt: 0 },
        };
        return {
          OR: [
            { payments: { some: { ...receipt, collectedBy: personId } } },
            // A receipt with no recorded collector counts for the order creator.
            {
              createdBy: personId,
              payments: { some: { ...receipt, collectedBy: null } },
            },
          ],
        };
      }
      default:
        return { createdBy: personId }; // billing, outstanding
    }
  }

  /**
   * An order's counted Collection receipts — PAYMENT entries in one of the five
   * physical modes with a positive amount (WALLET / REFUND excluded, matching the
   * Collection `paid`) — optionally only those a {@link ReceiptFilter} keeps (a
   * receipt with no recorded collector belongs to the order creator).
   * @param order the billing order
   * @param receipts the receipts to keep (omit for all)
   */
  private collectionPayments(
    order: BillingOrder,
    receipts?: ReceiptFilter,
  ): BillingOrder['payments'] {
    return order.payments.filter((p) => {
      if (
        p.entryType !== PaymentEntryType.PAYMENT ||
        !COLLECTION_PHYSICAL_MODES.has(p.paymentMode) ||
        toNum(p.paidAmount) <= 0
      )
        return false;
      if (!receipts) return true;
      const { collectorId, paymentMode, dayFrom, dayTo, timezone } = receipts;
      if (collectorId && (p.collectedBy ?? order.createdBy) !== collectorId)
        return false;
      if (paymentMode && p.paymentMode !== paymentMode) return false;
      if (dayFrom || dayTo) {
        const day = this.receiptDay(p, timezone);
        if ((dayFrom && day < dayFrom) || (dayTo && day > dayTo)) return false;
      }
      return true;
    });
  }

  /**
   * The day (`YYYY-MM-DD`) a receipt was paid. An operator-entered `paymentDate`
   * is date-only (UTC midnight), so its UTC day IS the day; a payment stamped with
   * a real instant, or recorded without a date, counts on its tenant-local day.
   */
  private receiptDay(
    p: Pick<BillingOrder['payments'][number], 'paymentDate' | 'createdAt'>,
    timezone: string | null,
  ): string {
    const at = p.paymentDate ?? p.createdAt;
    const dateOnly = p.paymentDate && p.paymentDate.getTime() % DAY_MS === 0;
    return (dateOnly ? at : toBranchLocalInstant(at, timezone))
      .toISOString()
      .slice(0, 10);
  }

  /**
   * The receipts a Collection view counts, from its filters: the collector (the
   * caller, on Registration › Reports), the payment mode and the PAYMENT date
   * range. Undefined when nothing narrows them, and for every other report (whose
   * mode / date filters select orders in {@link buildOrderWhere}).
   */
  private async receiptFilterOf(
    tenantId: string,
    report: BillingReport,
    query: ListOrdersDto,
    actor?: ReportActorScope,
  ): Promise<ReceiptFilter | undefined> {
    if (report !== 'collection') return undefined;
    const { paymentMode, dateFrom, dateTo } = query;
    if (!actor && !paymentMode && !dateFrom && !dateTo) return undefined;
    // The zone only matters for the date range.
    const timezone =
      dateFrom || dateTo
        ? (await this.tenantService.getLocale(tenantId)).timezone
        : null;
    return {
      collectorId: actor?.personId,
      paymentMode,
      dayFrom: dateFrom?.slice(0, 10),
      dayTo: dateTo?.slice(0, 10),
      timezone,
    };
  }

  /**
   * DB clause for the orders with at least one receipt a Collection view counts.
   * The date bounds are one day wide on each side — a stored instant's UTC day can
   * differ from its tenant-local day — and `collectionPayments` then matches the
   * exact day in-app.
   */
  private receiptWhere(receipts?: ReceiptFilter): Prisma.OrderWhereInput {
    const range: Prisma.DateTimeFilter = {};
    if (receipts?.dayFrom)
      range.gte = new Date(Date.parse(receipts.dayFrom) - DAY_MS);
    if (receipts?.dayTo)
      range.lt = new Date(Date.parse(receipts.dayTo) + 2 * DAY_MS);
    return {
      payments: {
        some: {
          deletedAt: null,
          entryType: PaymentEntryType.PAYMENT,
          paidAmount: { gt: 0 },
          ...(receipts?.paymentMode
            ? { paymentMode: receipts.paymentMode }
            : {}),
          ...(range.gte || range.lt
            ? {
                OR: [
                  { paymentDate: range },
                  { paymentDate: null, createdAt: range },
                ],
              }
            : {}),
        },
      },
    };
  }

  /**
   * The figures an order contributes to a report at order level: its own, or — on
   * a Collection view narrowed to some receipts — the share those receipts carry.
   */
  private reportFigures(
    order: BillingOrder,
    report: BillingReport,
    receipts?: ReceiptFilter,
  ): BillingFigures {
    return receipts
      ? this.collectionShareFigures(order, receipts)
      : this.orderLevelFigures(order, report);
  }

  /**
   * {@link allocateOrderLines}, narrowed like {@link reportFigures}: with a
   * {@link ReceiptFilter} each line carries only the counted receipts' share of
   * its money, split across those receipts' own payment modes.
   */
  private reportLines(
    order: BillingOrder,
    report: BillingReport,
    classMap?: ClassificationFallback,
    receipts?: ReceiptFilter,
  ): AllocatedBillingLine[] {
    const lines = this.allocateOrderLines(order, report, classMap);
    if (!receipts) return lines;
    const whole = this.orderLevelFigures(order, 'collection');
    const part = this.collectionShareFigures(order, receipts);
    if (part.paid >= whole.paid) return lines;
    const share = (n: number) =>
      roundToTwoDecimalPlaces(n * (part.paid / whole.paid));
    return lines.map((l) => {
      const net = share(l.net);
      const discount = share(l.discount);
      const paid = share(l.paid);
      const split = this.allocateProportional(
        paid,
        [
          part.cash,
          part.upi,
          part.bankTransfer,
          part.debitCard,
          part.creditCard,
        ],
        part.paid,
      );
      return {
        ...l,
        gross: roundToTwoDecimalPlaces(net + discount),
        discount,
        net,
        paid,
        due: share(l.due),
        tds: share(l.tds),
        cash: split[0] ?? 0,
        upi: split[1] ?? 0,
        bankTransfer: split[2] ?? 0,
        debitCard: split[3] ?? 0,
        creditCard: split[4] ?? 0,
        refundAmount: share(l.refundAmount),
        cancelAmount: share(l.cancelAmount),
      };
    });
  }

  /**
   * The Collection figures of the part of an order some receipts carry — one
   * person's, one payment mode's or one period's: `paid` and the mode buckets are
   * those receipts; gross / discount / net / TDS / due (and refund / cancel
   * amounts) are the order's figures prorated by their share of the order's
   * collected amount — the same proration as the per-payment records. When every
   * counted receipt is kept the order's own figures are returned unchanged, so an
   * unfiltered total equals Finance's.
   * @param order the billing order
   * @param receipts the receipts to count
   */
  private collectionShareFigures(
    order: BillingOrder,
    receipts: ReceiptFilter,
  ): BillingFigures {
    const fig = this.orderLevelFigures(order, 'collection');
    const mine = this.collectionPayments(order, receipts);
    // The cash of a receipt: the TDS part of a share the system wrote from an invoice receipt settles the order but was
    // never received, so (like `orderLevelFigures`) it is not counted as paid or in a payment-mode bucket.
    const cashOf = (p: BillingOrder['payments'][number]) =>
      toNum(p.paidAmount) - (p.invoicePaymentId ? toNum(p.tdsDeduction) : 0);
    const myPaid = mine.reduce((s, p) => s + cashOf(p), 0);
    if (myPaid >= fig.paid) return fig;
    const factor = fig.paid > 0 ? myPaid / fig.paid : 0;
    const share = (n: number) => roundToTwoDecimalPlaces(n * factor);
    const mode = (m: PaymentMode) =>
      roundToTwoDecimalPlaces(
        mine
          .filter((p) => p.paymentMode === m)
          .reduce((s, p) => s + cashOf(p), 0),
      );
    return {
      gross: share(fig.gross),
      discount: share(fig.discount),
      net: share(fig.net),
      paid: roundToTwoDecimalPlaces(myPaid),
      due: share(fig.due),
      tds: share(fig.tds),
      cash: mode(PaymentMode.CASH),
      upi: mode(PaymentMode.UPI),
      bankTransfer: mode(PaymentMode.BANK_TRANSFER),
      debitCard: mode(PaymentMode.CARD),
      creditCard: mode(PaymentMode.CREDIT),
      refundAmount: share(fig.refundAmount),
      cancelAmount: share(fig.cancelAmount),
    };
  }

  /**
   * The single scoped dataset for a report + dimension + filters — the source
   * both the summary/cards and the detailed records consume (newest-first). A
   * `collection` report additionally scopes to orders with a collected payment
   * (its payment-mode and date filters select RECEIPTS, by their own mode and
   * payment date — the returned `receipts` narrows every figure the same way);
   * an `outstanding` report keeps only live orders whose due balance is > 0 (a
   * cancelled order owes nothing); a
   * `refund` report keeps only orders with a REFUND ledger entry; a `cancel`
   * report keeps only CANCELLED orders. With an `actor` (Registration ›
   * Reports) it further keeps only the orders that person is responsible for —
   * see {@link ReportActorScope}.
   */
  private async loadBillingOrders(
    tenantId: string,
    activeBranchId: string | null,
    dimension: BillingDimension,
    query: ListOrdersDto,
    report: BillingReport,
    actor?: ReportActorScope,
  ): Promise<{ orders: BillingOrder[]; receipts?: ReceiptFilter }> {
    const receipts = await this.receiptFilterOf(tenantId, report, query, actor);
    const { where } = await this.buildOrderWhere(
      report === 'collection'
        ? {
            ...query,
            paymentMode: undefined,
            dateFrom: undefined,
            dateTo: undefined,
          }
        : query,
      tenantId,
      activeBranchId,
      // Classification (dept/cat/subcat) filters are relaxed to a coarse "has a
      // classifiable line" clause here and matched exactly (master-aware) in-app
      // below, so a filtered report reconciles even when the mapping lives on the
      // master catalogue rather than the branch copy.
      { classificationCoarse: true },
    );
    let scoped = this.applyDimensionScope(where, dimension);
    if (report === 'collection') {
      // Realization view: only orders that actually collected money (in the
      // filtered mode / period).
      scoped = { AND: [scoped, this.receiptWhere(receipts)] };
    }
    if (report === 'refund') {
      // Refund view: only orders with a refund ledger entry.
      scoped = {
        AND: [
          scoped,
          {
            payments: {
              some: {
                deletedAt: null,
                entryType: PaymentEntryType.REFUND,
              },
            },
          },
        ],
      };
    }
    if (report === 'outstanding') {
      // A cancelled APPOINTMENT keeps the order status APPOINTMENT (the Appointments
      // screen cancels only the appointment), so it is left out by its appointment status.
      scoped = {
        AND: [
          scoped,
          { NOT: { appointment: { is: { status: 'CANCELLED' } } } },
        ],
      };
      // Outstanding view: a cancelled order owes nothing (as in patient dues). The order amount is not zeroed when it is
      // cancelled, so its old balance would still read as due, and a cancellation charge only ever comes out of money
      // already paid, so there is no unpaid charge to chase. Left out whatever `statuses` the caller sends (the Finance
      // screen used to ask for CANCELLED on purpose). Also what the dashboard Outstandings figure already does.
      scoped = {
        AND: [scoped, { status: { not: OrderStatus.CANCELLED } }],
      };
    }
    if (report === 'cancel') {
      // Cancel view: only cancelled orders (enforced regardless of `statuses`).
      scoped = { AND: [scoped, { status: OrderStatus.CANCELLED }] };
    }
    if (actor) {
      // Registration › Reports: only the caller's own records. Exact for
      // creator / canceller; a pre-filter for refunder / collector, finished
      // in-app below (both depend on the ledger, which a `where` can't rank).
      scoped = {
        AND: [scoped, this.reportActorWhere(report, actor.personId)],
      };
    }
    // `id` breaks `createdAt` ties: every records page re-runs this query and
    // slices it in memory, so the order must be identical across requests or a
    // page boundary could repeat one row and skip another.
    let orders = await this.prisma.order.findMany({
      where: scoped,
      include: BILLING_ORDER_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if (report === 'outstanding') {
      // Outstanding view: only orders that still owe money. `due` is a derived
      // figure (net − paid, paid incl. wallet), so it's gated in-app — this is
      // the single dataset feeding cards/records/grouped, so they all reconcile.
      orders = orders.filter(
        (o) => this.orderLevelFigures(o, 'outstanding').due > 0,
      );
      // An order's due can also be settled through a consolidated invoice, whose
      // payments post to the invoice ledger — never back to the order's own
      // PaymentDetails. Drop orders linked to a fully-paid (COMPLETED) invoice so
      // the Outstanding view reflects invoice settlement too. Invoiced-but-unpaid
      // orders stay (money is still owed until the invoice completes); a cancelled
      // invoice soft-deletes its links, so those orders reappear automatically.
      const settled = await this.invoiceSettledOrderIds(
        tenantId,
        orders.map((o) => o.id),
      );
      if (settled.size > 0) {
        orders = orders.filter((o) => !settled.has(o.id));
      }
    }
    if (report === 'collection') {
      // Realization view: WALLET is excluded from collection `paid`
      // (orderLevelFigures), but the DB scope above admits any PAYMENT row —
      // including wallet-mode ones. An order paid ONLY via wallet therefore nets
      // to `paid = 0` here; drop it in-app (mirrors the outstanding gate) so the
      // detail list never shows unrelated ₹0 rows and records/cards/count all
      // reconcile off this single dataset.
      orders = orders.filter(
        (o) => this.orderLevelFigures(o, 'collection').paid > 0,
      );
      // Exact receipt match: at least one receipt by this collector, in this mode
      // and period (the order's other receipts are dropped per row / share).
      if (receipts) {
        orders = orders.filter(
          (o) => this.collectionPayments(o, receipts).length > 0,
        );
      }
    }
    if (actor && report === 'refund') {
      // Exact actor match for a ledger-derived actor: the refunder the Refund
      // report shows.
      orders = orders.filter(
        (o) => this.reportActorId('refund', o) === actor.personId,
      );
    }
    // A master-classification fallback is needed when the active dimension is a
    // classification dimension OR when a classification FILTER (dept/cat/subcat)
    // is set — because in either case a line's group/match id may live on the
    // master catalogue, not the branch copy.
    const classFilterActive = !!(
      query.departmentId ||
      query.categoryId ||
      query.subCategoryId
    );
    const classMap =
      this.needsClassificationFallback(dimension) || classFilterActive
        ? await this.buildClassificationFallback(orders)
        : undefined;

    if (classFilterActive) {
      // Exact classification FILTER: the DB pre-filter only guaranteed "has a
      // classifiable line" (buildOrderWhere `classificationCoarse`), because the
      // mapping often lives on the master catalogue, which a Prisma `where` can't
      // express. Keep an order only if one of its allocated lines resolves
      // (branch scalar OR master fallback) to EVERY set classification filter, so
      // the filtered report reconciles: cards = Σ records = Σ groups.
      orders = orders.filter((o) =>
        this.allocateOrderLines(o, report, classMap).some(
          (l) =>
            (!query.departmentId || l.departmentId === query.departmentId) &&
            (!query.categoryId || l.categoryId === query.categoryId) &&
            (!query.subCategoryId || l.subCategoryId === query.subCategoryId),
        ),
      );
    }

    if (this.isItemDimension(dimension)) {
      // Item dimensions (lab-test / lab-panel / department / category /
      // subcategory) must scope to orders that ACTUALLY carry a line matching the
      // dimension — the DB scope only guarantees "has a catalogue line", and a
      // classification often lives on the master (resolved via classMap), which a
      // Prisma `where` can't express. Filtering here (the single dataset feeding
      // records/cards/grouped) means the detail lists only relevant orders, cards
      // = Σ records, and each group's orderCount = unique orders with a matching
      // line — no unrelated ₹0 orders.
      orders = orders.filter((o) =>
        this.allocateOrderLines(o, report, classMap).some((l) =>
          this.lineMatchesDimension(l, dimension),
        ),
      );
    }
    return { orders, receipts };
  }

  /**
   * Order ids whose outstanding due has been consolidated into a fully-paid
   * (COMPLETED) invoice. Keyed on the active (non-deleted) InvoiceSourceOrder
   * link → non-cancelled invoice; a cancelled invoice soft-deletes its links,
   * so its orders drop out of this set and return to the Outstanding report.
   * @param tenantId tenant scope (from JWT / RLS context)
   * @param orderIds candidate order ids (the already-scoped outstanding set)
   * @returns set of order ids to exclude from the Outstanding report
   */
  private async invoiceSettledOrderIds(
    tenantId: string,
    orderIds: string[],
  ): Promise<Set<string>> {
    if (orderIds.length === 0) return new Set();
    const links = await this.prisma.invoiceSourceOrder.findMany({
      where: {
        tenantId,
        orderId: { in: orderIds },
        deletedAt: null,
        invoice: {
          deletedAt: null,
          paymentStatus: InvoicePaymentStatus.COMPLETED,
        },
      },
      select: { orderId: true },
    });
    return new Set(links.map((l) => l.orderId));
  }

  /**
   * Map of order id → its active invoice's number, for every order in `orderIds`
   * that has an invoice generated for it. "Invoiced" = an active (non-deleted)
   * `InvoiceSourceOrder` link to a non-deleted invoice — regardless of the
   * invoice's payment status. This is the same relationship the invoice
   * double-invoice guard keys on; cancelling an invoice soft-deletes its links,
   * so its orders drop out of this map (returning to editable/cancellable).
   * Drives `hasInvoice`/`invoiceCode` on order responses and the update/cancel
   * guard (`assertNotInvoiced`).
   * @param tenantId tenant scope (from JWT / RLS context)
   * @param orderIds candidate order ids
   * @returns map of order id → invoice number (only invoiced orders are present)
   */
  private async invoicedOrderCodes(
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, string>> {
    if (orderIds.length === 0) return new Map();
    const links = await this.prisma.invoiceSourceOrder.findMany({
      where: {
        tenantId,
        orderId: { in: orderIds },
        deletedAt: null,
        invoice: { deletedAt: null },
      },
      select: { orderId: true, invoice: { select: { invoiceNo: true } } },
    });
    return new Map(links.map((l) => [l.orderId, l.invoice.invoiceNo]));
  }

  /**
   * Which of these orders the lab side currently stops from being cancelled - the
   * rule {@link assertLabAllowsCancel} enforces (a validated result at any
   * branch), read without locking for the Billings screen.
   * @param tenantId tenant scope
   * @param orderIds the page's orders
   * @returns order id → reason (orders that can be cancelled are absent)
   */
  private async cancelBlockedReasons(
    tenantId: string,
    orderIds: string[],
  ): Promise<Map<string, 'RESULT_DONE'>> {
    const reasons = new Map<string, 'RESULT_DONE'>();
    if (orderIds.length === 0) return reasons;
    const validated = await this.prisma.labReport.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...CANCEL_BLOCKING_REPORT_WHERE,
        orderItem: { orderId: { in: orderIds } },
      },
      select: { orderItem: { select: { orderId: true } } },
    });
    for (const r of validated) {
      reasons.set(r.orderItem.orderId, 'RESULT_DONE');
    }
    return reasons;
  }

  /**
   * What decides whether an order line may still be removed: the effective status of every
   * live report on it and the status of every live sample carrying it (a panel line: every
   * member's). A live provisional copy counts even if Edit Report sent the working copy back
   * to Saved. One loader for the edit-form lock list and both update guards, so they never
   * disagree.
   * @param client the Prisma client or the open transaction
   * @param tenantId tenant scope
   * @param itemIds the order item ids to look at
   */
  private async loadRemovalFacts(
    client: Pick<Prisma.TransactionClient, 'labReport' | 'orderSampleTest'>,
    tenantId: string,
    itemIds: string[],
  ): Promise<
    Map<
      string,
      { reportStatuses: LabReportStatus[]; sampleStatuses: SampleStatus[] }
    >
  > {
    const [reports, links] = await Promise.all([
      client.labReport.findMany({
        where: { orderItemId: { in: itemIds }, tenantId, deletedAt: null },
        select: {
          orderItemId: true,
          status: true,
          lastReleasedVersionId: true,
        },
      }),
      client.orderSampleTest.findMany({
        where: {
          orderItemId: { in: itemIds },
          tenantId,
          deletedAt: null,
          sample: { deletedAt: null },
        },
        select: { orderItemId: true, sample: { select: { status: true } } },
      }),
    ]);
    const facts = new Map<
      string,
      { reportStatuses: LabReportStatus[]; sampleStatuses: SampleStatus[] }
    >();
    const slot = (id: string) => {
      let f = facts.get(id);
      if (!f) {
        f = { reportStatuses: [], sampleStatuses: [] };
        facts.set(id, f);
      }
      return f;
    };
    for (const r of reports) {
      // A released Provisional version still out blocks the removal even when Edit Report
      // sent the working copy back to Saved (CR-04, decision B6-a).
      slot(r.orderItemId).reportStatuses.push(effectiveReportStatus(r));
    }
    for (const l of links)
      slot(l.orderItemId).sampleStatuses.push(l.sample.status);
    return facts;
  }

  /**
   * The order lines that can no longer be removed on Update Order. Same rule as the Delete
   * choice in Sync price (`deleteEligibility`): refused once the lab has started on the line,
   * that is an accepted sample, or any live report (even a Saved or Validation Pending one),
   * and always once a report is approved or published. A test not collected, or collected but
   * not yet accepted, can still be removed. Exposed on the get-one response so the edit form
   * can lock the remove button instead of failing on submit.
   * @param tenantId tenant scope
   * @param orderItemIds live order item ids of the order
   * @returns the ids of the lines whose removal the server would refuse
   */
  private async removeBlockedItemIds(
    tenantId: string,
    orderItemIds: string[],
  ): Promise<string[]> {
    if (orderItemIds.length === 0) return [];
    const facts = await this.loadRemovalFacts(
      this.prisma,
      tenantId,
      orderItemIds,
    );
    return orderItemIds.filter(
      (itemId) =>
        !deleteEligibility(
          facts.get(itemId) ?? { reportStatuses: [], sampleStatuses: [] },
        ).canDelete,
    );
  }

  /**
   * Guard for Update Order: throw if any of the lines being removed has lab work behind it
   * (see `removeBlockedItemIds` for the rule). Called twice by `update`: first without a lock
   * (fail fast), then inside the transaction after the lines' reports are locked `FOR UPDATE`.
   * @param client the Prisma client or the open transaction
   * @param tenantId tenant scope
   * @param removeIds the order item ids the update removes
   * @throws TestNotDeletableAfterReportException (422) the first removed line that is locked
   */
  private async assertRemovedItemsDeletable(
    client: Pick<
      Prisma.TransactionClient,
      'labReport' | 'orderItem' | 'orderSampleTest'
    >,
    tenantId: string,
    removeIds: string[],
  ): Promise<void> {
    const facts = await this.loadRemovalFacts(client, tenantId, removeIds);
    for (const removedId of removeIds) {
      const verdict = deleteEligibility(
        facts.get(removedId) ?? { reportStatuses: [], sampleStatuses: [] },
      );
      if (!verdict.canDelete) {
        const li = await client.orderItem.findFirst({
          where: { id: removedId, tenantId },
          select: {
            branchLabTest: { select: { testName: true } },
            branchLabPanel: { select: { panelName: true } },
            direct: true,
          },
        });
        const name =
          li?.branchLabTest?.testName ??
          li?.branchLabPanel?.panelName ??
          li?.direct ??
          null;
        throw new TestNotDeletableAfterReportException(
          removedId,
          name,
          verdict.reason,
        );
      }
    }
  }

  /**
   * Guard: throw if an invoice has already been generated for this order. Invoice
   * generation is the definitive point at which an order becomes immutable — an
   * invoiced order can be neither updated nor cancelled, regardless of payment
   * status. The frontend disables these actions too; this is the non-bypassable
   * backstop. Cancelling the invoice soft-deletes its link and unlocks the order.
   * @param tenantId tenant scope (from JWT / RLS context)
   * @param orderId the order being updated/cancelled
   * @param action which operation is being attempted (drives the message)
   * @throws OrderAlreadyInvoicedException (409) when an active invoice link exists
   */
  async assertNotInvoiced(
    tenantId: string,
    orderId: string,
    action: 'update' | 'cancel' | 'refund',
  ): Promise<void> {
    const invoiced = await this.prisma.invoiceSourceOrder.findFirst({
      where: {
        tenantId,
        orderId,
        deletedAt: null,
        invoice: { deletedAt: null },
      },
      select: { id: true },
    });
    if (invoiced) {
      throw new OrderAlreadyInvoicedException(orderId, action);
    }
  }

  /**
   * Paginated detailed records for a Billing dimension.
   *
   * - **Order-level dimensions** (`all`/`userwise`/`b2b`/`ref-by`/referral/
   *   `discount`/date/home-collection) → **one row per order**, money = the order's
   *   order-level figures.
   * - **Item-level dimensions** (`lab-test`/`lab-panel`/`department`/`category`/
   *   `subcategory`) → **one row per matching test/panel line**, so the detail shows
   *   only the specific test/panel that belongs to the active tab (a test in 2
   *   orders → 2 rows; on department/category/subcategory the other, unmapped tests
   *   in the same order are excluded). Each row carries just that line's item + its
   *   allocated money, so `Σ rows === cards`.
   *
   * Field names mirror the order-list row so the frontend mapper is shared.
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from the JWT profile)
   * @param dimension the active Billing tab
   * @param query filters + pagination
   * @param actor Registration › Reports only: keep just this person's records
   *   (on Collection, just the receipts they collected) — see {@link ReportActorScope}
   */
  async billingRecords(
    tenantId: string,
    activeBranchId: string | null,
    report: BillingReport,
    dimension: BillingDimension,
    query: ListOrdersDto,
    actor?: ReportActorScope,
  ): Promise<PaginatedResult<BillingRecordRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Tenant timezone drives the report's "Date & Time" column so a stored
    // UTC/midnight value renders as the correct branch-local wall clock.
    const { timezone } = await this.tenantService.getLocale(tenantId);
    const { orders, receipts } = await this.loadBillingOrders(
      tenantId,
      activeBranchId,
      dimension,
      query,
      report,
      actor,
    );

    if (this.isItemDimension(dimension)) {
      // One row per matching allocated line. `allocateOrderLines` preserves the
      // order of `order.items`, so line k ↔ items[k] — each row carries just that
      // line's raw item (so the FE shows the specific test/panel name) and the
      // line's allocated figures.
      const classMap = this.needsClassificationFallback(dimension)
        ? await this.buildClassificationFallback(orders)
        : undefined;
      const rows: BillingRecordRow[] = [];
      for (const o of orders) {
        const allocated = this.reportLines(o, report, classMap, receipts);
        for (let k = 0; k < allocated.length; k++) {
          const l = allocated[k]!;
          if (!this.lineMatchesDimension(l, dimension)) continue;
          const item = o.items[k];
          rows.push({
            ...o,
            items: item ? [item] : [],
            grossAmount: l.gross,
            discountAmount: l.discount,
            netAmount: l.net,
            tdsAmount: l.tds,
            dueAmount: l.due,
            paidAmount: l.paid,
            cash: l.cash,
            upi: l.upi,
            bankTransfer: l.bankTransfer,
            debitCard: l.debitCard,
            creditCard: l.creditCard,
            refundAmount: l.refundAmount,
            cancelAmount: l.cancelAmount,
          });
        }
      }
      const total = rows.length;
      const data = rows.slice((page - 1) * limit, page * limit);
      await this.enrichReportRows(report, data, timezone);
      return { data, total, page, limit };
    }

    // Collection report (order-level dimensions) is re-grained to ONE ROW PER
    // COLLECTED PAYMENT: each physical receipt is an independently selectable /
    // settleable record. Every other report stays one row per order.
    if (report === 'collection') {
      // Flatten matched orders → their qualifying payment rows (PAYMENT entry,
      // physical mode, positive amount — WALLET/REFUND excluded, matching the
      // Collection `paid` definition), narrowed to the filtered receipts.
      const payRows: {
        order: BillingOrder;
        payment: BillingOrder['payments'][number];
        orderPaid: number;
        fig: BillingFigures;
      }[] = [];
      for (const o of orders) {
        const fig = this.orderLevelFigures(o, 'collection');
        for (const p of this.collectionPayments(o, receipts)) {
          // The TDS part of a share written from an invoice receipt is not cash: a share that is only TDS is not a
          // collected receipt, so it is not listed.
          const cash =
            toNum(p.paidAmount) -
            (p.invoicePaymentId ? toNum(p.tdsDeduction) : 0);
          if (cash <= 0) continue;
          payRows.push({ order: o, payment: p, orderPaid: fig.paid, fig });
        }
      }
      const total = payRows.length;
      const pageRows = payRows.slice((page - 1) * limit, page * limit);
      const reserved = await this.getReservedForPayments(
        this.prisma,
        tenantId,
        pageRows.map((r) => r.payment.id),
      );
      const data = pageRows.map(({ order: o, payment: p, orderPaid, fig }) => {
        // Prorate order figures by this payment's share of the order's collected
        // (cash only: the TDS part of an invoice-written share was not received).
        const paidAmount =
          toNum(p.paidAmount) -
          (p.invoicePaymentId ? toNum(p.tdsDeduction) : 0);
        const factor = orderPaid > 0 ? paidAmount / orderPaid : 0;
        const settlementSettled = reserved.get(p.id) ?? 0;
        const modeAmt = (m: PaymentMode) =>
          p.paymentMode === m ? paidAmount : 0;
        return {
          ...o,
          // To the paisa, like the cards, so the rows add up to them.
          grossAmount: roundToTwoDecimalPlaces(fig.gross * factor),
          discountAmount: roundToTwoDecimalPlaces(fig.discount * factor),
          netAmount: roundToTwoDecimalPlaces(fig.net * factor),
          tdsAmount: roundToTwoDecimalPlaces(fig.tds * factor),
          dueAmount: roundToTwoDecimalPlaces(fig.due * factor),
          paidAmount,
          cash: modeAmt(PaymentMode.CASH),
          upi: modeAmt(PaymentMode.UPI),
          bankTransfer: modeAmt(PaymentMode.BANK_TRANSFER),
          debitCard: modeAmt(PaymentMode.CARD),
          creditCard: modeAmt(PaymentMode.CREDIT),
          refundAmount: 0,
          cancelAmount: 0,
          settlementSettled,
          settlementRemaining: roundToTwoDecimalPlaces(
            Math.max(0, paidAmount - settlementSettled),
          ),
          paymentId: p.id,
          paymentMode: p.paymentMode,
          paymentReference: p.reference,
          paymentDate: p.paymentDate ?? p.createdAt,
          paymentRecordedAt: p.createdAt,
          paymentCollectedById: p.collectedBy ?? null,
        };
      });
      await this.enrichReportRows(report, data, timezone);
      return { data, total, page, limit };
    }

    // Order-level dimensions (non-collection): one row per order.
    const total = orders.length;
    const pageOrders = orders.slice((page - 1) * limit, page * limit);
    // Outstanding report: resolve which of the page's orders already carry an
    // active invoice, so the FE can disable their "Create Invoice" checkbox and
    // stop a second invoice being raised for the same record. Only the page's
    // orders are queried, so this stays cheap; other reports skip it.
    const invoiceCodes =
      report === 'outstanding'
        ? await this.invoicedOrderCodes(
            tenantId,
            pageOrders.map((o) => o.id),
          )
        : new Map<string, string>();
    const data = pageOrders.map((o) => {
      const f = this.dimensionFiguresForOrder(o, dimension, report);
      return {
        ...o,
        grossAmount: f.gross,
        discountAmount: f.discount,
        netAmount: f.net,
        tdsAmount: f.tds,
        dueAmount: f.due,
        paidAmount: f.paid,
        cash: f.cash,
        upi: f.upi,
        bankTransfer: f.bankTransfer,
        debitCard: f.debitCard,
        creditCard: f.creditCard,
        refundAmount: f.refundAmount,
        cancelAmount: f.cancelAmount,
        hasInvoice: invoiceCodes.has(o.id),
        invoiceCode: invoiceCodes.get(o.id) ?? null,
      };
    });
    await this.enrichReportRows(report, data, timezone);
    return { data, total, page, limit };
  }

  /**
   * Attach the Finance-report display fields every detailed-record row needs:
   *  - `dateTimeDisplay` — the row's `"YYYY-MM-DD HH:mm"` moment in the tenant's
   *    timezone. For Collection it's the payment's instant; for every other
   *    report it's the order's date+time (operator-entered `orderTime`, else the
   *    creation instant, resolved by {@link resolveOrderLocalDateTime}). This is
   *    the fix for the reports showing `00:00`: the FE used the date-only
   *    `orderDate`, which carries no time.
   *  - `responsibleUser` — the name of the person the report holds responsible:
   *    the order creator (Billing/Outstanding), the payment collector
   *    (Collection), the refunder (Refund) or the canceller (Cancel). Resolved in
   *    one batched `Person` lookup; null for historical rows with no recorded
   *    actor (never a made-up name).
   * @param report the active Finance report (selects the actor + date source)
   * @param rows the page's detailed-record rows (mutated in place)
   * @param timezone the tenant/branch IANA zone (from `TenantService.getLocale`)
   */
  private async enrichReportRows(
    report: BillingReport,
    rows: BillingRecordRow[],
    timezone: string | null,
  ): Promise<void> {
    // The same rule the Registration › Reports actor filter uses.
    const actorIdOf = (r: BillingRecordRow): string | null =>
      this.reportActorId(report, r);

    // One batched lookup covers BOTH the report's responsible actor AND every
    // row's order creator (`createdBy`), so "Order Created By" is resolved for
    // every report without a second round-trip.
    const names = await this.resolveActorNames([
      ...rows.map(actorIdOf),
      ...rows.map((r) => r.createdBy),
    ]);
    for (const r of rows) {
      const actorId = actorIdOf(r);
      // `resolveActorNames` only maps ids it actually found, so an unresolved id
      // becomes null rather than a raw UUID leaking to the client.
      r.responsibleUser = actorId ? (names.get(actorId) ?? null) : null;
      // That same actor's Person id, so the FE's Userwise PDF can group by person
      // (two users sharing a display name stay apart), as it does by `createdBy`.
      r.responsibleUserId = actorId;
      // The order's ORIGINAL creator — resolved for every report, not just the
      // ones whose responsible actor happens to be the creator — so each Finance
      // page can show a consistent "Order Created By" independent of who performed
      // the finance action (collect / refund / cancel).
      r.orderCreatedByName = r.createdBy
        ? (names.get(r.createdBy) ?? null)
        : null;

      // Collection's stored `paymentDate` is operator-entered and date-only (UTC
      // midnight), so it carries no time — resolve it the same way orders do:
      // when the payment was recorded on its own date, its real `createdAt`
      // instant is the true collection time; a back-dated receipt keeps the date
      // only. Every other report resolves the order's own date+time.
      const local =
        report === 'collection'
          ? resolveOrderLocalDateTime(
              {
                orderDate: r.paymentDate ?? r.createdAt,
                orderTime: null,
                // The payment's own instant, not the order's (item-level rows
                // carry no single payment and keep the order's).
                createdAt: r.paymentRecordedAt ?? r.createdAt,
              },
              timezone,
            ).local
          : resolveOrderLocalDateTime(r, timezone).local;
      r.dateTimeDisplay = this.formatReportMinute(local);
    }
  }

  /**
   * Format a tenant-local wall-clock instant (its UTC getters already hold the
   * branch-local time, per `toBranchLocalInstant`) as `"YYYY-MM-DD HH:mm"` for a
   * Finance report's "Date & Time" column.
   */
  private formatReportMinute(local: Date): string {
    const p = (n: number): string => String(n).padStart(2, '0');
    return (
      `${local.getUTCFullYear()}-${p(local.getUTCMonth() + 1)}-${p(local.getUTCDate())}` +
      ` ${p(local.getUTCHours())}:${p(local.getUTCMinutes())}`
    );
  }

  /**
   * Aggregate metric-card totals for a Billing dimension — summed over the SAME
   * scoped dataset {@link billingRecords} paginates, using the SAME per-order
   * figures, so `Σ detailed records === cards` for any tab + filters.
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from the JWT profile)
   * @param dimension the active Billing tab (defaults to `all`)
   * @param query the Billing filter set (same DTO as the list)
   * @param actor Registration › Reports only: total just this person's records
   *   (on Collection, just their share of each order) — see {@link ReportActorScope}
   * @returns gross/discount/net/paid/due/tds totals (minor units)
   */
  async billingSummary(
    tenantId: string,
    activeBranchId: string | null,
    report: BillingReport,
    dimension: BillingDimension,
    query: ListOrdersDto,
    actor?: ReportActorScope,
  ): Promise<BillingSummary> {
    const { orders, receipts } = await this.loadBillingOrders(
      tenantId,
      activeBranchId,
      dimension,
      query,
      report,
      actor,
    );
    const classMap = this.needsClassificationFallback(dimension)
      ? await this.buildClassificationFallback(orders)
      : undefined;
    const summary = this.zeroFigures();
    for (const o of orders) {
      this.addFigures(
        summary,
        this.dimensionFiguresForOrder(o, dimension, report, classMap, receipts),
      );
    }
    return summary;
  }

  /**
   * User-wise Billing aggregate for the Finance → Reports "User-wise" panel:
   * the same totals as {@link billingSummary} grouped by the order's creator
   * (`Order.createdBy`). Reuses {@link buildOrderWhere} for identical filtering,
   * resolves creator display names in one batched lookup, and returns one row per
   * user (orders with no recorded creator collapse into a single `''` bucket).
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from the JWT profile)
   * @param query the Billing filter set (same DTO as the list)
   * @param actor Registration › Reports only: a single row for this person,
   *   totalled exactly like {@link billingSummary} with the same actor (so the
   *   row equals the cards), or none when they have no records
   * @returns one aggregate row per creating user
   */
  async billingSummaryByUser(
    tenantId: string,
    activeBranchId: string | null,
    report: BillingReport,
    query: ListOrdersDto,
    actor?: ReportActorScope,
  ): Promise<BillingSummaryByUserRow[]> {
    // User-wise = the whole scoped dataset (no dimension scope) grouped by creator.
    const { orders, receipts } = await this.loadBillingOrders(
      tenantId,
      activeBranchId,
      'userwise',
      query,
      report,
      actor,
    );

    if (actor) {
      // Every order here is the caller's (by the report's own actor rule), so
      // the panel is one row: the caller, with the same totals as the cards.
      if (orders.length === 0) return [];
      const totals = this.zeroFigures();
      for (const o of orders) {
        this.addFigures(totals, this.reportFigures(o, report, receipts));
      }
      const names = await this.resolveActorNames([actor.personId]);
      return [
        {
          userId: actor.personId,
          userName: names.get(actor.personId) ?? 'Unknown',
          orderCount: orders.length,
          ...totals,
        },
      ];
    }

    type Acc = Omit<BillingSummaryByUserRow, 'userId' | 'userName'>;
    const byUser = new Map<string, Acc>();
    const ensure = (id: string): Acc => {
      let acc = byUser.get(id);
      if (!acc) {
        acc = { orderCount: 0, ...this.zeroFigures() };
        byUser.set(id, acc);
      }
      return acc;
    };

    for (const o of orders) {
      const acc = ensure(o.createdBy ?? '');
      acc.orderCount += 1;
      this.addFigures(acc, this.reportFigures(o, report, receipts));
    }

    const names = await this.resolveActorNames([...byUser.keys()]);
    return [...byUser.entries()].map(([userId, acc]) => ({
      userId,
      userName: userId ? (names.get(userId) ?? userId) : 'Unknown',
      ...acc,
    }));
  }

  /**
   * The scope every Registration › Reports route enforces for the caller: their
   * own records (by person) at their active branch. Shown read-only in the
   * page's User and Branch fields.
   * @param tenantId tenant scope (from JWT)
   * @param personId the caller (from JWT)
   * @param branchId the caller's active branch (from the JWT profile)
   */
  async registrationReportScope(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<{
    userId: string;
    userName: string | null;
    branchId: string;
    branchName: string | null;
  }> {
    const [names, branch] = await Promise.all([
      this.resolveActorNames([personId]),
      this.prisma.branch.findFirst({
        where: { id: branchId, tenantId, deletedAt: null },
        select: { name: true },
      }),
    ]);
    return {
      userId: personId,
      userName: names.get(personId) ?? null,
      branchId,
      branchName: branch?.name ?? null,
    };
  }

  /**
   * Grouped Billing summary for the Finance → Reports → Billing dimension panels.
   * Uses the SAME scoped dataset as {@link billingSummary}`(groupBy)`, so the group
   * rows always sum back to that tab's cards. Two families:
   *
   * - **Order-level** (`b2b` / `ref-by` / `internal-referral` /
   *   `external-referral`) — groups whole orders by the referral panel / doctor /
   *   internal / external referral; every money field is order-level. Orders
   *   without that referral are excluded.
   * - **Item-level** (`lab-test` / `lab-panel` / `department` / `category` /
   *   `subcategory`) — groups each order's **allocated** lines (see
   *   {@link allocateOrderLines}) by test / panel / classification, so
   *   gross/discount/net **and** paid/due/tds are all populated. Classification
   *   display names are resolved by id in one batched lookup.
   *
   * @param tenantId tenant scope (from JWT)
   * @param activeBranchId active branch (from the JWT profile)
   * @param groupBy the dimension to group by
   * @param query the Billing filter set (same DTO as the list)
   * @returns one aggregate row per group
   */
  async billingSummaryGrouped(
    tenantId: string,
    activeBranchId: string | null,
    report: BillingReport,
    groupBy: BillingGroupBy,
    query: ListOrdersDto,
  ): Promise<BillingGroupRow[]> {
    // Same scoped dataset as billingSummary(groupBy) — so grouped rows sum back
    // to the cards for that tab.
    const { orders, receipts } = await this.loadBillingOrders(
      tenantId,
      activeBranchId,
      groupBy,
      query,
      report,
    );

    const byGroup = new Map<
      string,
      BillingGroupRow & { orders: Set<string> }
    >();
    const ensure = (id: string, name: string) => {
      let row = byGroup.get(id);
      if (!row) {
        row = {
          id,
          name,
          orderCount: 0,
          ...this.zeroFigures(),
          orders: new Set<string>(),
        };
        byGroup.set(id, row);
      }
      return row;
    };
    const add = (row: BillingGroupRow, f: BillingFigures) =>
      this.addFigures(row, f);

    // Internal / external referral (by accession-transfer destination) and
    // outsource (by outsource center) group a re-sourced accession-transfer
    // dataset, not the order's own FK — handled apart.
    if (
      groupBy === 'internal-referral' ||
      groupBy === 'external-referral' ||
      groupBy === 'outsource'
    ) {
      return this.billingSummaryGroupedByReferralTransfer(
        tenantId,
        orders,
        groupBy,
        report,
        receipts,
      );
    }

    if (this.isItemDimension(groupBy)) {
      // Item-level dimensions (lab-test / lab-panel / department / category /
      // subcategory): group each order's ALLOCATED lines, so paid/due/tds carry
      // the same allocation the detailed records show.
      const classMap = this.needsClassificationFallback(groupBy)
        ? await this.buildClassificationFallback(orders)
        : undefined;
      for (const o of orders) {
        for (const l of this.reportLines(o, report, classMap, receipts)) {
          const id = this.lineGroupId(l, groupBy);
          if (!id) continue;
          // Classification names are resolved by id below; test/panel names are
          // already on the line.
          const row = ensure(id, this.lineGroupName(l, groupBy) ?? id);
          row.orders.add(o.id);
          add(row, l);
        }
      }
      if (
        groupBy === 'department' ||
        groupBy === 'category' ||
        groupBy === 'subcategory'
      ) {
        const names = await this.resolveClassificationNames(groupBy, [
          ...byGroup.keys(),
        ]);
        for (const [id, row] of byGroup) row.name = names.get(id) ?? id;
      }
    } else {
      // Order-level dimensions: group whole orders by referral panel / doctor.
      // (internal-/external-referral are handled by the transfer branch above.)
      for (const o of orders) {
        let id: string | null = null;
        let name = '';
        switch (groupBy) {
          case 'b2b':
            id = o.referralPanelId;
            name = o.referralPanel?.name ?? '';
            break;
          case 'ref-by':
            id = o.referredByDoctorId;
            name = [o.referredByDoctor?.firstName, o.referredByDoctor?.lastName]
              .filter(Boolean)
              .join(' ')
              .trim();
            break;
          case 'int-ref-user':
            id = o.internalReferralId;
            name = o.internalReferral?.fullName ?? '';
            break;
          case 'ext-ref-user':
            id = o.externalReferralId;
            name = o.externalReferral?.name ?? '';
            break;
        }
        if (!id) continue;
        const row = ensure(id, name || id);
        row.orders.add(o.id);
        add(row, this.reportFigures(o, report, receipts));
      }
    }

    return [...byGroup.values()].map(({ orders, ...r }) => ({
      ...r,
      orderCount: orders.size,
    }));
  }

  /**
   * Grouped Billing/Collection summary for the Internal / External Referral and
   * Outsource tabs, re-sourced to accession transfers (not the order's referral
   * FK): each scoped order (one that has an INTERNAL/EXTERNAL/OUTSOURCE
   * {@link SampleTransfer}) is attributed **order-level** to a single
   * destination — an internal transfer's destination branch, an external
   * transfer's partner, or an outsource transfer's outsource center. Money is
   * order-level (same model as the other order-level tabs), so within this tab
   * `cards = Σ records = Σ grouped`. Orders with several transfers are attributed
   * to their **primary** (oldest) transfer's destination.
   * @param tenantId tenant scope (defence-in-depth on the transfer query)
   * @param orders the already dimension-scoped orders (from {@link loadBillingOrders})
   * @param groupBy `internal-referral` | `external-referral` | `outsource`
   * @param report billing | collection | outstanding (drives the money model)
   * @param receipts Collection only: the receipts the view counts
   */
  private async billingSummaryGroupedByReferralTransfer(
    tenantId: string,
    orders: BillingOrder[],
    groupBy: 'internal-referral' | 'external-referral' | 'outsource',
    report: BillingReport,
    receipts?: ReceiptFilter,
  ): Promise<BillingGroupRow[]> {
    const kind =
      groupBy === 'internal-referral'
        ? TransferKind.INTERNAL
        : groupBy === 'external-referral'
          ? TransferKind.EXTERNAL
          : TransferKind.OUTSOURCE;
    const orderIds = orders.map((o) => o.id);
    if (!orderIds.length) return [];

    // Transfers for the scoped orders, oldest-first so each order resolves to its
    // primary (first) transfer's destination.
    const transfers = await this.prisma.sampleTransfer.findMany({
      where: {
        tenantId,
        deletedAt: null,
        kind,
        sample: { deletedAt: null, orderId: { in: orderIds } },
      },
      select: {
        destinationBranchId: true,
        externalPartnerRef: true,
        externalPartnerName: true,
        outsourceCenterId: true,
        sample: { select: { orderId: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    // One destination per order (its primary transfer).
    const destByOrder = new Map<string, { id: string; name: string }>();
    for (const t of transfers) {
      const orderId = t.sample.orderId;
      if (destByOrder.has(orderId)) continue;
      let id: string | null;
      let name: string;
      if (kind === TransferKind.INTERNAL) {
        id = t.destinationBranchId;
        name = ''; // resolved from Branch below
      } else if (kind === TransferKind.OUTSOURCE) {
        id = t.outsourceCenterId;
        name = ''; // resolved from OutsourceCenter below
      } else {
        id = t.externalPartnerRef ?? t.externalPartnerName;
        name = t.externalPartnerName ?? t.externalPartnerRef ?? '';
      }
      if (!id) continue;
      destByOrder.set(orderId, { id, name });
    }

    // Resolve internal destination branch display names in one batched lookup.
    if (kind === TransferKind.INTERNAL) {
      const branchIds = [
        ...new Set([...destByOrder.values()].map((d) => d.id)),
      ];
      if (branchIds.length) {
        const branches = await this.prisma.branch.findMany({
          where: { id: { in: branchIds } },
          select: { id: true, name: true },
        });
        const nameById = new Map(branches.map((b) => [b.id, b.name]));
        for (const d of destByOrder.values())
          d.name = nameById.get(d.id) ?? d.id;
      }
    }

    // Resolve outsource-center display names in one batched lookup.
    if (kind === TransferKind.OUTSOURCE) {
      const centerIds = [
        ...new Set([...destByOrder.values()].map((d) => d.id)),
      ];
      if (centerIds.length) {
        const centers = await this.prisma.outsourceCenter.findMany({
          where: { id: { in: centerIds } },
          select: { id: true, name: true },
        });
        const nameById = new Map(centers.map((c) => [c.id, c.name]));
        for (const d of destByOrder.values())
          d.name = nameById.get(d.id) ?? d.id;
      }
    }

    const byGroup = new Map<
      string,
      BillingGroupRow & { orders: Set<string> }
    >();
    for (const o of orders) {
      const dest = destByOrder.get(o.id);
      if (!dest) continue;
      let row = byGroup.get(dest.id);
      if (!row) {
        row = {
          id: dest.id,
          name: dest.name || dest.id,
          orderCount: 0,
          ...this.zeroFigures(),
          orders: new Set<string>(),
        };
        byGroup.set(dest.id, row);
      }
      row.orders.add(o.id);
      this.addFigures(row, this.reportFigures(o, report, receipts));
    }

    return [...byGroup.values()].map(({ orders, ...r }) => ({
      ...r,
      orderCount: orders.size,
    }));
  }

  /**
   * Refuse a change of a referral field (panel, referred-by doctor, internal or external
   * referral) while a settlement made for THAT field's party holds a payment of the order.
   * The payout goes to the party saved on the settlement, so the order must keep naming it;
   * a settlement for another party type does not lock the field. A field the patch does not
   * mention, or saves with the value the order already has, is not a change.
   * @param client the Prisma client, or the open transaction when called inside one
   * @param tenantId tenant scope
   * @param id the order
   * @param dto the incoming patch
   * @param current the order as stored
   * @throws OrderReferralSettlementLockedException (409) the first locked field
   */
  private async assertReferralChangesNotSettled(
    client: Pick<Prisma.TransactionClient, 'settlementSourcePayment'>,
    tenantId: string,
    id: string,
    dto: UpdateOrderDto,
    current: Record<ReferralField, string | null>,
  ): Promise<void> {
    for (const field of changedReferralFields(dto, current)) {
      const holding = await settlementsHoldingOrderPayments(
        client,
        tenantId,
        id,
        SETTLEMENT_PARTY_OF_FIELD[field],
      );
      if (holding.length > 0) {
        throw new OrderReferralSettlementLockedException(
          id,
          REFERRAL_FIELD_LABEL[field],
          holding,
        );
      }
    }
  }

  /**
   * Update an order. Scalars (incl. `status`) are patched; a provided section
   * object is upserted. When `items` is provided the set is **diff-applied** by
   * stable `OrderItem.id`: removed items are soft-deleted (and their accession
   * samples voided / non-final reports soft-deleted via the accession reconcile),
   * kept items have their mutable fields updated, and new items are created (and
   * accessioned when the order is already accessioned). Removing a test whose
   * report is already filled/generated is rejected. A recomputed net that drops
   * below the amount already paid is allowed — the surplus becomes a refundable
   * (negative) balance settled via the manual refund action. All in one transaction.
   * @param id order id
   * @param tenantId tenant scope
   * @param dto partial update
   * @throws OrderNotFoundException / reference 422s
   * @throws OrderAlreadyCancelledException (409) if the order is cancelled
   * @throws OrderAlreadyInvoicedException (409) if an invoice exists for the order
   * @throws TestNotDeletableAfterReportException (422) removing a test the lab has already started on (accepted sample or live report)
   */
  async update(
    id: string,
    tenantId: string,
    personId: string | null,
    dto: UpdateOrderDto,
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderWithRelations> {
    const current = await this.findById(id, tenantId);
    // A cancelled order is terminal — reject any update. Updating one would revive
    // it to an active state while its cancellation charge, refunds and released
    // phlebotomist slot stay as they were, leaving the balance/status inconsistent.
    // Mirrors the same guard in cancel().
    if (current.status === OrderStatus.CANCELLED) {
      throw new OrderAlreadyCancelledException(id);
    }
    // Invoice-lock: an invoiced order is immutable — reject any update.
    await this.assertNotInvoiced(tenantId, id, 'update');
    // Pregnant is per order and FEMALE-only, checked against the patient's
    // current gender (Create Order re-saves the patient before this PATCH).
    if (dto.isPregnant === true) {
      const patientGender = await this.assertPatient(
        tenantId,
        current.patientId,
      );
      this.assertPregnancyAllowed(
        dto.isPregnant,
        current.patientId,
        patientGender,
      );
    }
    await this.assertItems(tenantId, dto.items);
    // Lab test Age Restriction: new lines only, or every line when this update
    // finalizes the order (draft → ORDER, appointment check-in). Quotes skip it.
    if ((dto.status ?? current.status) !== OrderStatus.QUOTE) {
      const becomesOrder =
        dto.status === OrderStatus.ORDER &&
        current.status !== OrderStatus.ORDER;
      await this.assertAgeRestrictions(
        tenantId,
        current.patientId,
        linesToAgeCheck(dto.items, current.items, becomesOrder),
        dto.orderDate ?? current.orderDate,
      );
    }
    await this.assertReferrals(tenantId, dto, current.ptCategoryId ?? null);
    if (dto.diagnostics) {
      await this.assertDiagnostics(tenantId, dto.diagnostics);
    }
    if (dto.opd) {
      await this.assertOpd(tenantId, dto.opd);
    }
    if (dto.radiology) {
      await this.assertRadiology(tenantId, dto.radiology);
    }
    this.assertAppointmentSection(dto.status, dto);

    // A payment already reserved in a settlement belongs to the party the settlement was
    // made for (panel, referred-by doctor, internal or external referral). Changing the
    // matching referral field would leave that payout pointing at a party the order no
    // longer names. Only the field of the SAME party type is locked: a doctor settlement
    // does not stop a panel change. Reject the settlement first.
    // Fast refusal before any other work. Repeated inside the write transaction below, under
    // the order lock, because a settlement created at the same moment is not visible here.
    await this.assertReferralChangesNotSettled(
      this.prisma,
      tenantId,
      id,
      dto,
      current,
    );

    // Whole-combined-order edit: the Create Order screen hydrated BOTH sub-orders
    // of an already-combined (diagnostic + radiology) order and is saving the whole
    // order back (`combinedEdit`). Reconcile the whole family at once — diff items
    // per section (no duplicate lines), re-split billing per sub-order (collected
    // money preserved), and collapse to a standalone order when a section is
    // emptied with no money. Takes precedence over the cross-section path below;
    // the legacy single-section / cross-section edits are untouched.
    if (
      dto.combinedEdit &&
      (current.orderKind === OrderKind.PARENT ||
        current.orderKind === OrderKind.CHILD)
    ) {
      return this.applyCombinedWholeOrderEditInTx(
        id,
        tenantId,
        personId,
        dto,
        current,
        auditActor,
      );
    }

    // Cross-section normalization: when this edit adds tests from the OTHER
    // service section (a diagnostic test onto a radiology order, or vice-versa),
    // route each test to its section's sub-order instead of piling both onto the
    // edited order (which would surface it as a duplicate row in the other
    // Billings tab). A normal single-section edit returns null here and flows
    // through the standard path below unchanged; a billed order is refused with a
    // typed 422 (see planCrossSectionEdit).
    const crossSectionPlan = await this.planCrossSectionEdit(
      id,
      tenantId,
      current,
      dto,
    );
    if (crossSectionPlan) {
      return this.applyCrossSectionEditInTx(
        id,
        tenantId,
        personId,
        dto,
        current,
        crossSectionPlan,
        auditActor,
      );
    }

    const now = new Date();
    // Existing order: branch (sections/items inherit it), current status, any
    // already-linked appointment (so a status flip to APPOINTMENT can create one),
    // and the current diagnostics booking (to release/re-reserve the phleb slot).
    const existing = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        branchId: true,
        status: true,
        patientId: true,
        referredByDoctorId: true,
        referralPanelId: true,
        internalReferralId: true,
        externalReferralId: true,
        orderCode: true,
        externalOrderId: true,
        isBillGenerated: true,
        isEmergencyPricing: true,
        createdBy: true,
        updateHistory: true,
        appointmentId: true,
        appointmentAt: true,
        appointment: { select: { status: true } },
        diagnostics: {
          select: {
            isHomeVisit: true,
            phlebotomistId: true,
            collectionAt: true,
            appointmentAt: true,
          },
        },
      },
    });
    const branchId = existing?.branchId ?? null;
    const effectiveStatus = dto.status ?? existing?.status;

    // B2B bypass (mirrors create()): when the effective order carries a referral
    // panel — the patched value, or the stored one when the patch doesn't touch
    // it — the branch Registration Settings do not apply, so the finalize-time
    // Previous-Dues / Partial-Billing / Discount / TDS gates below are skipped.
    // The frontend applies the same bypass on the Create screen.
    const effectiveReferralPanelId =
      dto.referralPanelId !== undefined
        ? dto.referralPanelId
        : (existing?.referralPanelId ?? null);
    const isB2bOrder = Boolean(effectiveReferralPanelId);

    // Taking the panel OFF an order: from here on the branch's payment rules apply to it (a
    // panel order is exempt). On a PLACED order that is the one re-save where the "Clear
    // Previous Dues" amount is booked, exactly once, like the moment an order is first placed.
    const panelRemoved = Boolean(
      existing?.referralPanelId && !effectiveReferralPanelId,
    );

    // A Check-In (Appointments → Create Order → Confirm) commits the appointment
    // into the active, billable workflow even though the order keeps
    // `status = APPOINTMENT`. For every finalize-time registration gate below it
    // must be treated EXACTLY like an ORDER, so a checked-in appointment can never
    // bypass a rule a normal order would enforce. `dto.checkIn` is the transition;
    // an already checked-in appointment (re-saved later) stays "active" via its
    // linked appointment status. `isActiveOrder` therefore drives all the same
    // finalize gates for ORDER and checked-in APPOINTMENT alike.
    const isActiveOrder = isActiveOrderForGates({
      effectiveStatus,
      appointmentStatus: existing?.appointment?.status ?? null,
      checkIn: dto.checkIn === true,
    });

    // Emergency Pricing (Registration Settings). The decision is re-made on every
    // save while the record is not yet an active order (draft / quote→order /
    // appointment before check-in), so it reflects the moment the order really
    // becomes billable, then frozen once active so later edits keep the same
    // prices. A patch that doesn't replace `items` keeps the stored flag — the
    // stored line prices aren't re-priced, so the flag must not drift from them.
    // Quotations are never emergency-priced.
    const wasActiveOrder = isActiveOrderForGates({
      effectiveStatus: existing?.status,
      appointmentStatus: existing?.appointment?.status ?? null,
      checkIn: false,
    });
    const storedEmergencyPricing = existing?.isEmergencyPricing ?? false;
    const isEmergencyPricing =
      dto.items === undefined
        ? storedEmergencyPricing
        : effectiveStatus === OrderStatus.QUOTE
          ? false
          : wasActiveOrder
            ? storedEmergencyPricing
            : await this.resolveEmergencyPricingNow(
                tenantId,
                branchId,
                effectiveStatus,
              );
    this.assertEmergencyPricingExpectation(
      dto.emergencyPricing,
      isEmergencyPricing,
    );

    // Referral Panel Settings credit gate (Section 4) on the UPDATE path — mirrors
    // create() so finalizing a DRAFT/QUOTE/APPOINTMENT to ORDER (or adding items
    // to an existing order), AND checking an appointment in, cannot bypass a linked
    // Cash/Postpaid referral's Credit Limit / Credit Allowed Days. Excludes THIS
    // order from the balance (it is the one being edited); effective referral ids
    // use the patched value, else the stored one (same resolution as
    // effectiveReferralPanelId above).
    if (isActiveOrder) {
      await this.referralCredit.assertOrderCreationAllowed(
        tenantId,
        {
          referredByDoctorId:
            dto.referredByDoctorId !== undefined
              ? dto.referredByDoctorId
              : (existing?.referredByDoctorId ?? null),
          referralPanelId: effectiveReferralPanelId,
          internalReferralId:
            dto.internalReferralId !== undefined
              ? dto.internalReferralId
              : (existing?.internalReferralId ?? null),
          externalReferralId:
            dto.externalReferralId !== undefined
              ? dto.externalReferralId
              : (existing?.externalReferralId ?? null),
        },
        id,
      );
    }

    // Billing-menu permission gates (branch Registration Settings, keyed on the
    // record's original creator). Loaded once; only consulted when the order has
    // a branch, a known creator, and the actor differs from that creator.
    const billingSettings =
      branchId &&
      existing?.createdBy &&
      existing.createdBy !== personId &&
      (existing.status === OrderStatus.QUOTE ||
        effectiveStatus === OrderStatus.QUOTE ||
        dto.payments !== undefined)
        ? await this.registrationSettingsService.getForBranch(
            tenantId,
            branchId,
          )
        : null;
    // Quotation edit by another user (both the stored and the target status may be
    // QUOTE — either being a quote means quotation-edit rules apply).
    if (
      billingSettings &&
      (existing?.status === OrderStatus.QUOTE ||
        effectiveStatus === OrderStatus.QUOTE) &&
      !billingSettings.BillingMenu_AllowOtherUserToEditQuotation
    ) {
      throw new QuotationEditByOtherUserNotAllowedException(
        id,
        existing!.createdBy!,
        personId,
      );
    }

    // Full new-order field parity for finalization (e.g. draft → ORDER): validate
    // the EFFECTIVE order — the incoming patch merged over the persisted draft —
    // so a bare `{ status: "ORDER" }` still checks the draft's real items and
    // diagnostics. `items`/`diagnostics` fall back to what's already stored when
    // this patch omits them.
    const effectiveItemCount =
      dto.items !== undefined
        ? dto.items.length
        : await this.prisma.orderItem.count({
            where: { orderId: id, tenantId, deletedAt: null },
          });
    const effectiveDiagnostics = dto.diagnostics
      ? {
          isHomeVisit: dto.diagnostics.isHomeVisit ?? false,
          phlebotomistId: dto.diagnostics.phlebotomistId ?? null,
          collectionAt: dto.diagnostics.collectionAt
            ? new Date(dto.diagnostics.collectionAt)
            : null,
        }
      : (existing?.diagnostics ?? null);
    this.assertFinalizedOrder({
      status: effectiveStatus,
      itemCount: effectiveItemCount,
      diagnostics: effectiveDiagnostics,
    });

    // Home-visit slot reservation: the booking as it stands now vs. after this
    // patch. A cancelled appointment already released its slot, so it counts as no
    // current reservation. The diagnostics section is unchanged when the patch
    // omits it.
    const oldReservation =
      existing?.appointment?.status === AppointmentStatus.CANCELLED
        ? null
        : this.homeVisitReservation(
            existing?.status,
            branchId,
            existing?.diagnostics,
          );
    const newReservation = this.homeVisitReservation(
      effectiveStatus,
      branchId,
      dto.diagnostics ?? existing?.diagnostics,
    );
    const reservationUnchanged =
      oldReservation !== null &&
      newReservation !== null &&
      oldReservation.phlebotomistId === newReservation.phlebotomistId &&
      oldReservation.at.getTime() === newReservation.at.getTime();

    // Appointment date: prefer a scheduled section, then the top-level field;
    // `undefined` leaves it untouched (patch semantics).
    const sectionAppt =
      dto.diagnostics?.appointmentAt ??
      dto.opd?.appointmentAt ??
      dto.radiology?.appointmentAt ??
      dto.appointmentAt;
    const appointmentType = this.sectionAppointmentType(dto);

    // When the payment ledger is being replaced, recompute the stored payment
    // status from the incoming rows (same derivation as create).
    const payNet = roundToTwoDecimalPlaces(
      (dto.payments ?? []).reduce((s, p) => s + (p.netAmount ?? 0), 0),
    );
    const payPaid = roundToTwoDecimalPlaces(
      (dto.payments ?? []).reduce((s, p) => s + (p.paidAmount ?? 0), 0),
    );
    // Same overpayment guard as create, but relaxed: a surplus arising from the
    // order's net dropping below what was *already* paid (e.g. a test removed
    // whose payment was already collected) is allowed — it becomes a refundable
    // negative balance. Only collecting MORE than both net and the prior paid is
    // rejected as a genuine overpayment.
    const storedPaidAgg =
      dto.payments !== undefined
        ? await this.prisma.paymentDetails.aggregate({
            where: { orderId: id, tenantId, deletedAt: null },
            _sum: { paidAmount: true },
          })
        : null;
    const storedPaidTotal = roundToTwoDecimalPlaces(
      toNum(storedPaidAgg?._sum.paidAmount),
    );
    if (
      dto.payments !== undefined &&
      isDisallowedOverpayment(payPaid, payNet, storedPaidTotal)
    ) {
      throw new PaymentOverpaymentException(payNet, payPaid);
    }
    // A quote may keep what it already holds, but cannot take MORE money.
    if (dto.payments !== undefined) {
      assertQuoteTakesNoNewMoney(effectiveStatus, payPaid, storedPaidTotal);
    }
    // NEW money on an order billed to a Credit panel is refused (the panel pays through its invoice). Money already on
    // the order is untouched: a re-sent unchanged ledger, or a walk-in order with a payment being moved onto the panel,
    // adds nothing (`payPaid - storedPaidTotal` is 0) and is allowed.
    if (
      dto.payments !== undefined &&
      roundToTwoDecimalPlaces(payPaid - storedPaidTotal) > 0 &&
      (effectiveStatus === OrderStatus.ORDER || isActiveOrder)
    ) {
      await this.assertNoCreditPanelPayment(
        tenantId,
        effectiveReferralPanelId,
        id,
      );
    }
    // Generate Bill = No (either set by this patch or already stored): the order
    // may not carry a positive paid amount. Only bites when the ledger is part of
    // this patch — a non-payment edit leaves the stored totals untouched.
    const effectiveBillGenerated = resolveBillGenerated(
      effectiveStatus,
      dto.isBillGenerated,
      existing?.isBillGenerated,
    );
    if (dto.payments !== undefined && !effectiveBillGenerated && payPaid > 0) {
      throw new PaymentWithoutBillGeneratedException(payPaid);
    }
    // Appointment payments stay DRAFTS until check-in: while the booking is still
    // a NOT-yet-checked-in APPOINTMENT (so `isActiveOrder` is false — it is not
    // the Check-In commit and the appointment hasn't been checked in before), the
    // entered amount is remembered (`draftPaidAmount`) but not collected
    // (`paidAmount` 0). On Check-In — and on any edit AFTER check-in, when the
    // order is "active" — payments are collected normally (handled in the ledger
    // reconciliation below). Mirrors create()'s `deferAppointmentPayment`.
    const deferAppointmentPayment =
      effectiveStatus === OrderStatus.APPOINTMENT &&
      !isActiveOrder &&
      effectiveBillGenerated;
    // Generate Bill = No ⇒ the order is settled with nothing owed: force PAID and
    // zero the persisted ledger below (mirrors create()).
    const paymentStatus = !effectiveBillGenerated
      ? PaymentStatus.PAID
      : derivePaymentStatus(payNet, deferAppointmentPayment ? 0 : payPaid);

    // Collection by another user: when this patch replaces the ledger and the
    // collected total actually changes, a non-creator needs the branch setting on.
    // An unchanged ledger (a non-payment edit that re-sends the stored rows) is
    // allowed. `billingSettings` is only non-null for a non-creator actor.
    if (billingSettings && dto.payments !== undefined) {
      const storedPaid = await this.prisma.paymentDetails.aggregate({
        where: { orderId: id, tenantId, deletedAt: null },
        _sum: { paidAmount: true },
      });
      if (
        payPaid !==
          roundToTwoDecimalPlaces(toNum(storedPaid._sum.paidAmount)) &&
        !billingSettings.BillingMenu_AllowCollectionOfAmountByOtherUser
      ) {
        throw new PaymentCollectionByOtherUserNotAllowedException(
          id,
          existing!.createdBy!,
          personId,
        );
      }
    }

    // Billed orders: stored price of every kept (id-matched) catalogue line,
    // keyed by test/panel id — see shouldFreezeKeptLines. Also drives the
    // kept-line write below, which then leaves price + snapshot untouched.
    const freezeKept = shouldFreezeKeptLines(wasActiveOrder);
    const keptFrozenPrices = new Map<string, number>();
    const keptFrozenItemIds = new Set<string>();
    if (freezeKept && dto.items !== undefined) {
      const incomingIds = dto.items
        .map((i) => (i as { id?: string }).id)
        .filter((v): v is string => Boolean(v));
      if (incomingIds.length) {
        const stored = await this.prisma.orderItem.findMany({
          where: {
            id: { in: incomingIds },
            orderId: id,
            tenantId,
            deletedAt: null,
            direct: null,
          },
          select: {
            id: true,
            unitPrice: true,
            branchLabTestId: true,
            branchLabPanelId: true,
          },
        });
        for (const row of stored) {
          keptFrozenItemIds.add(row.id);
          const key = row.branchLabTestId ?? row.branchLabPanelId;
          if (key) keptFrozenPrices.set(key, row.unitPrice);
        }
      }
    }

    // Enforce the branch's Previous-Dues + Partial-Billing + TDS/Discount rules
    // when a draft is finalized (or an order re-saved) to `status = ORDER`, OR when
    // an appointment is checked in (`isActiveOrder`). Uses the incoming ledger/items
    // when this patch replaces them, otherwise the order's stored rows — so the
    // checks run against the order's effective state. Skipped when no bill is
    // generated — there is nothing to bill, so the gates must not block the order.
    // For B2B orders (`isB2bOrder`) only the Previous-Dues + Partial-Billing check
    // below is skipped; TDS/Discount stays enforced.
    if (isActiveOrder && branchId && effectiveBillGenerated) {
      const effectivePayments: DiscountTdsPaymentRow[] =
        dto.payments !== undefined
          ? dto.payments
          : (
              await this.prisma.paymentDetails.findMany({
                where: { orderId: id, tenantId, deletedAt: null },
                select: {
                  netAmount: true,
                  paidAmount: true,
                  orderDiscount: true,
                  tdsDeduction: true,
                },
              })
            ).map((p) => ({
              netAmount: toNum(p.netAmount),
              paidAmount: toNum(p.paidAmount),
              orderDiscount: toNum(p.orderDiscount),
              tdsDeduction: toNum(p.tdsDeduction),
            }));

      // Effective items + their unit prices: the incoming items (re-priced from
      // the branch catalogue) when the patch replaces them, else the stored rows
      // (whose `unitPrice` was already snapshotted at create/last save).
      let effectiveItems: OrderItemDto[];
      let itemPrices: Map<string, number>;
      if (dto.items !== undefined) {
        effectiveItems = dto.items;
        itemPrices = await this.loadItemUnitPrices(
          tenantId,
          branchId,
          dto.items,
          isEmergencyPricing,
        );
        // An already-billed order keeps its kept lines at the price they were
        // sold at: gate/discount maths must see the stored price, not today's
        // master price.
        for (const [catalogId, price] of keptFrozenPrices) {
          itemPrices.set(catalogId, price);
        }
      } else {
        const stored = await this.prisma.orderItem.findMany({
          where: { orderId: id, tenantId, deletedAt: null },
          select: {
            branchLabTestId: true,
            branchLabPanelId: true,
            direct: true,
            unitPrice: true,
            discount: true,
            discountMode: true,
            discountValue: true,
          },
        });
        effectiveItems = stored.map((s) => ({
          branchLabTestId: s.branchLabTestId ?? undefined,
          branchLabPanelId: s.branchLabPanelId ?? undefined,
          direct: s.direct ?? undefined,
          unitPrice: s.unitPrice,
          discount: toNum(s.discount),
          discountMode: s.discountMode ?? undefined,
          discountValue: s.discountValue ?? undefined,
        }));
        itemPrices = new Map(
          stored.map((s) => [
            s.branchLabTestId ?? s.branchLabPanelId ?? '',
            s.unitPrice,
          ]),
        );
      }

      const hasDiscount = this.orderHasDiscount(
        effectiveItems,
        effectivePayments,
      );
      const settings = await this.registrationSettingsService.getForBranch(
        tenantId,
        branchId,
      );

      // Appointment check-in payment gating (Registration Settings →
      // Appointment). "Check-in for paid only" blocks checking in an unpaid or
      // partially-paid appointment; its mutually-exclusive counterpart (or
      // neither flag) permits it. Enforced ONLY on the Check-In action
      // (`dto.checkIn`) — plain appointment creation is never blocked by payment
      // (see create()). NOT enforced for a panel order (`isB2bOrder`, the panel of the
      // request or, if it sends none, the stored one): a panel pays through its own
      // terms (a Credit panel by invoice, and it can take no counter payment at all),
      // like the previous-dues and partial-billing rules below. A walk-in appointment
      // still has to be fully paid. Uses the effective ledger (incoming rows, else the
      // stored ones) so the status reflects reality.
      if (
        dto.checkIn === true &&
        !isB2bOrder &&
        settings.Appointment_AllowCheckInForPaidAppointmentsOnly
      ) {
        const net = roundToTwoDecimalPlaces(
          effectivePayments.reduce((s, p) => s + (p.netAmount ?? 0), 0),
        );
        const paid = roundToTwoDecimalPlaces(
          effectivePayments.reduce((s, p) => s + (p.paidAmount ?? 0), 0),
        );
        if (derivePaymentStatus(net, paid) !== PaymentStatus.PAID) {
          throw new AppointmentPaymentRequiredException(net, paid);
        }
      }

      // Previous-Dues + Partial-Billing — skipped for B2B orders (`isB2bOrder`),
      // whose credit terms are governed by the referral panel instead.
      if (existing?.patientId && !isB2bOrder) {
        await this.assertBillingRules({
          tenantId,
          branchId,
          status: OrderStatus.ORDER,
          patientId: existing.patientId,
          payments: effectivePayments,
          previousDuesCleared: dto.previousDuesCleared ?? 0,
          excludeOrderId: id,
          settings,
          hasDiscount,
        });
      }

      this.assertDiscountAndTdsRules({
        status: OrderStatus.ORDER,
        branchId,
        settings,
        items: effectiveItems,
        payments: effectivePayments,
        itemPrices,
      });
    }

    // External Order/Quote id on update: only editable when the branch's format
    // is NONE (manual entry). When a format is configured the id is
    // auto-generated once (on create, or here when finalizing an order that
    // never got one) and is otherwise immutable. Purpose follows the effective
    // status (a quote uses the QUOTATION format + counter).
    const isQuoteUpd = effectiveStatus === OrderStatus.QUOTE;
    const externalIdPurposeUpd = isQuoteUpd
      ? ExternalIdPurpose.QUOTATION
      : ExternalIdPurpose.ORDER;
    const externalIdFormatUpd = branchId
      ? await this.externalIdService.getConfiguredFormat(
          tenantId,
          branchId,
          externalIdPurposeUpd,
        )
      : ExternalIdFormat.NONE;
    const externalIdIsManualUpd = externalIdFormatUpd === ExternalIdFormat.NONE;
    // Manual value supplied in this patch (undefined = not touched).
    const manualExternalIdUpd =
      dto.externalOrderId !== undefined
        ? dto.externalOrderId.trim() || null
        : undefined;
    // A manual external Order/Quote id is optional here too — never required to
    // finalize an order/quote. Any supplied value is still persisted and
    // uniqueness-checked below.

    // Item diff (keep/add/remove) + deletion-eligibility guard — only when the
    // patch replaces items. Uses stable OrderItem ids sent by the FE.
    let itemDiff: ReturnType<typeof diffOrderItems> | null = null;
    if (dto.items !== undefined) {
      const liveItems = await this.prisma.orderItem.findMany({
        where: { orderId: id, tenantId, deletedAt: null },
        select: { id: true },
      });
      itemDiff = diffOrderItems(
        liveItems.map((i) => i.id),
        dto.items as IncomingOrderItem[],
      );
      if (itemDiff.removeIds.length > 0) {
        // Early, cheap check so a refused removal fails before any price loading. It reads
        // without a lock, so the same check runs again inside the update transaction below,
        // after the removed lines' reports are locked (a technician's Approve or Release can
        // commit in the gap between the two).
        await this.assertRemovedItemsDeletable(
          this.prisma,
          tenantId,
          itemDiff.removeIds,
        );
      }
    }

    // Tenant timezone for re-classifying the order date (see classifyOrderDate).
    const { timezone } = await this.tenantService.getLocale(tenantId);

    // The referral (or Patient Category) decides which pricing lists the order follows. The form sends the
    // lists it resolved; when a caller names a referral / category but sends NO lists, resolve them here, so
    // the stored lists always match the referral that is written with them (they drive "Prices not synced").
    // "Named", not "changed": two saves racing each other must not leave one save's panel with the other's
    // lists. Resolved BEFORE the transaction: the resolver uses its own connection (RLS-blind inside).
    const referralContextChanged =
      dto.referralPanelId !== undefined ||
      dto.referredByDoctorId !== undefined ||
      dto.internalReferralId !== undefined ||
      dto.externalReferralId !== undefined ||
      dto.ptCategoryId !== undefined;
    const resolvedLists =
      this.referralLists &&
      branchId &&
      referralContextChanged &&
      dto.branchLabTestListId === undefined &&
      dto.branchLabPanelListId === undefined
        ? await this.referralLists.resolve(tenantId, branchId, {
            referralPanelId: effectiveReferralPanelId ?? undefined,
            referredByDoctorId:
              (dto.referredByDoctorId !== undefined
                ? dto.referredByDoctorId
                : current.referredByDoctorId) ?? undefined,
            internalReferralId:
              (dto.internalReferralId !== undefined
                ? dto.internalReferralId
                : current.internalReferralId) ?? undefined,
            externalReferralId:
              (dto.externalReferralId !== undefined
                ? dto.externalReferralId
                : current.externalReferralId) ?? undefined,
            ptCategoryId:
              (dto.ptCategoryId !== undefined
                ? dto.ptCategoryId
                : current.ptCategoryId) ?? undefined,
          })
        : null;

    await this.prisma.withTenant(tenantId, async (tx) => {
      // Re-check the removal rule under a row lock: lock the removed lines' reports (the same
      // lock a technician's Approve / Release / Validate takes), then read their status. A
      // lab write that is mid-commit makes this wait and then see its result; one that starts
      // after is refused by the lab side because the line is removed (assertReportWritable).
      if (itemDiff && itemDiff.removeIds.length > 0) {
        await tx.$queryRaw`SELECT lr.id FROM lab_reports lr WHERE lr.order_item_id IN (${Prisma.join(itemDiff.removeIds)}) AND lr.tenant_id = ${tenantId} AND lr.deleted_at IS NULL FOR UPDATE OF lr`;
        await this.assertRemovedItemsDeletable(
          tx,
          tenantId,
          itemDiff.removeIds,
        );
      }
      // Order Audit Trail: lock the order row now (the order update below takes the
      // same lock a moment later anyway), so two saves of one order run one after the
      // other and each diff starts from what the previous save committed.
      const auditBefore = this.orderAuditTrail
        ? await this.lockedAuditSnapshot(tx, tenantId, id)
        : null;
      // Settlement lock, authoritative copy: take the order row lock (a no-op when the audit
      // snapshot above already holds it) and look again. Creating a settlement links its
      // payments to this order row, which waits on this lock; so a settlement that was
      // being created while the early check ran has committed by now and is seen here.
      if (changedReferralFields(dto, current).length > 0) {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${id} AND tenant_id = ${tenantId} FOR UPDATE`;
        await this.assertReferralChangesNotSettled(
          tx,
          tenantId,
          id,
          dto,
          current,
        );
      }
      // Collects the ids of newly-created order items so the sample reconciler
      // knows which items to add samples for when the order is already accessioned.
      const addedItemIds: string[] = [];

      // Resolve the external-id value to persist (undefined = leave untouched).
      let externalOrderIdUpdate: string | null | undefined;
      if (branchId) {
        if (externalIdIsManualUpd) {
          externalOrderIdUpdate = manualExternalIdUpd;
          if (externalOrderIdUpdate) {
            const dup = await tx.order.findFirst({
              where: {
                branchId,
                externalOrderId: externalOrderIdUpdate,
                deletedAt: null,
                id: { not: id },
              },
              select: { id: true },
            });
            if (dup) {
              throw new DuplicateExternalOrderIdException(
                externalOrderIdUpdate,
              );
            }
          }
        } else if (!existing?.externalOrderId) {
          // Configured format but the order never got an id (e.g. created as a
          // DRAFT before a format was set) — mint one now, atomically.
          const branchRow = await tx.branch.findUnique({
            where: { id: branchId },
            select: { shortName: true },
          });
          externalOrderIdUpdate = await this.externalIdService.generateInTx(
            tx,
            tenantId,
            branchId,
            externalIdPurposeUpd,
            externalIdFormatUpd,
            branchRow?.shortName ?? '',
          );
        }
      }

      // Flipping an existing order to APPOINTMENT without a linked lifecycle
      // record yet — create + link one (initial status NEW) in the same tx.
      const appointmentId =
        effectiveStatus === OrderStatus.APPOINTMENT &&
        !existing?.appointmentId &&
        appointmentType
          ? await this.appointmentService.createInTx(
              tx,
              tenantId,
              branchId,
              personId,
              { appointmentType },
            )
          : undefined;

      // Append this edit to the order's Timeline history (1-based iteration),
      // authoritative because it is written inside the update transaction.
      const prevUpdateHistory = Array.isArray(existing?.updateHistory)
        ? (existing.updateHistory as unknown[])
        : [];
      const nextUpdateHistory = [
        ...prevUpdateHistory,
        {
          iteration: prevUpdateHistory.length + 1,
          at: now.toISOString(),
          by: personId ?? null,
        },
      ];

      await tx.order.update({
        where: { id },
        data: {
          status: dto.status,
          updatedBy: personId,
          updateHistory: nextUpdateHistory as Prisma.InputJsonValue,
          appointmentId,
          externalOrderId: externalOrderIdUpdate,
          // Recompute only when the payment ledger is part of this patch;
          // leave the stored status untouched otherwise.
          paymentStatus: dto.payments !== undefined ? paymentStatus : undefined,
          orderDate: dto.orderDate ? new Date(dto.orderDate) : undefined,
          // Re-classify (BACKTRACKED / ADVANCE_DATED / CURRENT) whenever the order
          // date changes; leave the stored value untouched otherwise.
          orderDateType: dto.orderDate
            ? classifyOrderDate(dto.orderDate, timezone)
            : undefined,
          orderType: dto.orderType,
          billingType: dto.billingType,
          isUrgentBill: dto.isUrgentBill,
          isEmergencyPricing,
          isBillGenerated: dto.isBillGenerated,
          isPregnant: dto.isPregnant,
          orderNotes: dto.orderNotes,
          orderTime: dto.orderTime,
          // Replace the billing sub-form when provided; leave untouched otherwise.
          billingDetails:
            dto.billingDetails !== undefined
              ? (dto.billingDetails as Prisma.InputJsonValue)
              : undefined,
          quotationStatus: dto.quotationStatus,
          quotationValidTill: dto.quotationValidTill
            ? new Date(dto.quotationValidTill)
            : undefined,
          // Update the appointment time from the scheduled section / top-level
          // field (leave untouched when none supplied). Set the type per section
          // when status is in the patch; clear it when leaving APPOINTMENT.
          appointmentAt: sectionAppt ? new Date(sectionAppt) : undefined,
          appointmentType:
            dto.status === undefined
              ? undefined
              : dto.status === OrderStatus.APPOINTMENT
                ? (appointmentType ?? AppointmentType.DIAGNOSTIC)
                : null,
          referredByDoctorId: dto.referredByDoctorId,
          referralPanelId: dto.referralPanelId,
          b2bClient: dto.b2bClient,
          internalReferralId: dto.internalReferralId,
          externalReferralId: dto.externalReferralId,
          branchLabTestListId:
            dto.branchLabTestListId ??
            resolvedLists?.branchLabTestListId ??
            undefined,
          branchLabPanelListId:
            dto.branchLabPanelListId ??
            resolvedLists?.branchLabPanelListId ??
            undefined,
          ptCategoryId: dto.ptCategoryId,
          branchRadiologyTestListId:
            dto.branchRadiologyTestListId ??
            resolvedLists?.branchRadiologyTestListId ??
            undefined,
          branchRadiologyPanelListId:
            dto.branchRadiologyPanelListId ??
            resolvedLists?.branchRadiologyPanelListId ??
            undefined,
        },
      });

      if (dto.items !== undefined && itemDiff) {
        // Soft-delete only the items that were genuinely removed (not all of
        // them then re-create, which would destroy accession linkage).
        if (itemDiff.removeIds.length > 0) {
          await tx.orderItem.updateMany({
            where: {
              id: { in: itemDiff.removeIds },
              orderId: id,
              tenantId,
              deletedAt: null,
            },
            data: { deletedAt: now },
          });
        }
        // Update kept items. On an already-billed order the line keeps the price
        // and catalogue snapshot it was sold with (master-data edits/syncs must
        // never alter it); before billing (DRAFT/APPOINTMENT/QUOTE) it still
        // follows the current list.
        const repriceKept = itemDiff.keep.filter(
          (k) => !keptFrozenItemIds.has(k.id),
        );
        const keepPrices = await this.loadItemUnitPrices(
          tenantId,
          branchId,
          repriceKept.map((k) => k.incoming as OrderItemDto),
          isEmergencyPricing,
        );
        const keepSnapshots = await this.loadCatalogSnapshots(
          tenantId,
          branchId,
          repriceKept.map((k) => k.incoming as OrderItemDto),
        );
        for (const { id: itemId, incoming } of itemDiff.keep) {
          const i = incoming as OrderItemDto;
          const frozen = keptFrozenItemIds.has(itemId);
          const catalogKey =
            i.branchLabTestId ??
            i.branchLabPanelId ??
            i.branchRadiologyTestId ??
            i.branchRadiologyPanelId ??
            '';
          await tx.orderItem.update({
            where: { id: itemId },
            data: {
              ...(frozen
                ? {}
                : {
                    unitPrice: i.direct
                      ? (i.unitPrice ?? 0)
                      : (keepPrices.get(catalogKey) ?? 0),
                    catalogSnapshot: this.snapshotJson(
                      keepSnapshots.get(catalogKey),
                    ),
                  }),
              ...lineDiscountFields(i, effectiveBillGenerated),
              outsourceCenterId: i.outsourceCenterId ?? null,
            },
          });
        }
        // Create newly-added items and collect their ids for sample reconcile.
        if (itemDiff.add.length > 0) {
          const addPrices = await this.loadItemUnitPrices(
            tenantId,
            branchId,
            itemDiff.add,
            isEmergencyPricing,
          );
          const addSnapshots = await this.loadCatalogSnapshots(
            tenantId,
            branchId,
            itemDiff.add,
          );
          for (const raw of itemDiff.add) {
            const i = raw as OrderItemDto;
            const created = await tx.orderItem.create({
              select: { id: true },
              data: {
                tenantId,
                branchId,
                orderId: id,
                branchLabTestId: i.branchLabTestId ?? null,
                branchLabPanelId: i.branchLabPanelId ?? null,
                branchRadiologyTestId: i.branchRadiologyTestId ?? null,
                branchRadiologyPanelId: i.branchRadiologyPanelId ?? null,
                direct: i.direct ?? null,
                // Partial panel selection for a newly-added line (empty = all;
                // always empty on a test/direct line). Kept lines keep their
                // stored selection — member selection isn't edited post-creation.
                selectedMemberBranchLabTestIds: i.branchLabPanelId
                  ? (i.selectedMemberBranchLabTestIds ?? [])
                  : [],
                unitPrice: i.direct
                  ? (i.unitPrice ?? 0)
                  : (addPrices.get(
                      i.branchLabTestId ??
                        i.branchLabPanelId ??
                        i.branchRadiologyTestId ??
                        i.branchRadiologyPanelId ??
                        '',
                    ) ?? 0),
                catalogSnapshot: this.snapshotJson(
                  addSnapshots.get(
                    i.branchLabTestId ?? i.branchLabPanelId ?? '',
                  ),
                ),
                ...lineDiscountFields(i, effectiveBillGenerated),
                outsourceCenterId: i.outsourceCenterId ?? null,
              },
            });
            addedItemIds.push(created.id);
          }
        }
      }

      await this.moveScheduledSectionsInTx(tx, tenantId, id, dto);
      if (dto.diagnostics) {
        const data = this.diagnosticsData(
          dto.diagnostics,
          tenantId,
          branchId,
          id,
        );
        await tx.orderDiagnostics.upsert({
          where: { orderId: id },
          create: data,
          update: this.stripKeys(data),
        });
      }
      if (dto.opd) {
        const data = this.opdData(dto.opd, tenantId, branchId, id);
        await tx.orderOpd.upsert({
          where: { orderId: id },
          create: data,
          update: this.stripKeys(data),
        });
      }
      if (dto.radiology) {
        const data = this.radiologyData(dto.radiology, tenantId, branchId, id);
        await tx.orderRadiology.upsert({
          where: { orderId: id },
          create: data,
          update: this.stripKeys(data),
        });
      }

      // Reconcile the payment ledger when provided — WITHOUT rewriting history.
      // Payments are immutable records: we never delete + recreate PAYMENT rows
      // (that churned transaction ids, reset paymentDate, and re-stamped
      // collectedBy as the editor, silently changing historical collection
      // reports). Instead we (1) refresh the order financial snapshot on the
      // single canonical (oldest) PAYMENT row in place — its snapshot columns
      // only, never its amount/mode/reference/date/collector — and (2) append any
      // genuinely-new collection as a fresh row. REFUND rows are untouched.
      if (dto.payments !== undefined) {
        if (deferAppointmentPayment) {
          // Pre-check-in appointment edit: the booking's whole ledger is still
          // uncollected (every row has `paidAmount` 0), so replace it wholesale —
          // soft-delete ALL existing PAYMENT rows (REFUNDs untouched) and re-store
          // the entered amount as a fresh DRAFT (remembered, not collected).
          await tx.paymentDetails.updateMany({
            where: {
              orderId: id,
              tenantId,
              deletedAt: null,
              entryType: PaymentEntryType.PAYMENT,
            },
            data: { deletedAt: new Date() },
          });
          await tx.paymentDetails.createMany({
            data: dto.payments.map((p) => ({
              tenantId,
              branchId,
              orderId: id,
              ...p,
              id: undefined,
              entryType: PaymentEntryType.PAYMENT,
              // Remember the entered amount but collect nothing yet.
              draftPaidAmount: roundToTwoDecimalPlaces(p.paidAmount ?? 0),
              paidAmount: 0,
              remainingBalance: roundToTwoDecimalPlaces(p.payableAmount ?? 0),
              paymentDate: p.paymentDate ? new Date(p.paymentDate) : null,
              collectedBy: null,
            })),
          });
        } else {
          // CHECK-IN commit (and every ORDER save): a draft row carries no
          // collected money (`paidAmount` 0) and is about to be replaced by the
          // confirmed collection, so soft-delete only the draft rows first. Any
          // ordinary unpaid ₹0 canonical row is left in place to keep carrying the
          // order's net snapshot; the reconciliation below records the confirmed
          // amount as a real collected payment (its first fresh row carrying the
          // snapshot when no canonical row remains). REFUND rows are untouched.
          await tx.paymentDetails.updateMany({
            where: {
              orderId: id,
              tenantId,
              deletedAt: null,
              entryType: PaymentEntryType.PAYMENT,
              draftPaidAmount: { gt: 0 },
            },
            data: { deletedAt: new Date() },
          });
          const liveRows = await tx.paymentDetails.findMany({
            where: {
              orderId: id,
              tenantId,
              deletedAt: null,
              entryType: PaymentEntryType.PAYMENT,
            },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
          const liveIds = liveRows.map((r) => r.id);
          const { add } = diffOrderPayments(liveIds, dto.payments);

          // The order-level financial snapshot rides on the first incoming row
          // (the FE's `buildPaymentsDto` convention). Generate Bill = No ⇒ zero
          // every money field except the gross `totalAmount`, so the order carries
          // no due and reads as settled (mirrors create()).
          const snapshotSrc = dto.payments[0];
          const noBillZero = {
            orderDiscount: 0,
            netDiscount: 0,
            netAmount: 0,
            payableAmount: 0,
            remainingBalance: 0,
            tdsDeduction: 0,
            visitingCharges: 0,
            deductFromWallet: 0,
            deductFromPoints: 0,
          };
          const snapshotData: Prisma.PaymentDetailsUpdateInput | null =
            snapshotSrc
              ? {
                  totalAmount: snapshotSrc.totalAmount ?? 0,
                  orderDiscount: snapshotSrc.orderDiscount ?? 0,
                  orderDiscountMode: snapshotSrc.orderDiscountMode ?? null,
                  orderDiscountValue: snapshotSrc.orderDiscountValue ?? null,
                  netDiscount: snapshotSrc.netDiscount ?? 0,
                  netAmount: snapshotSrc.netAmount ?? 0,
                  payableAmount: snapshotSrc.payableAmount ?? 0,
                  remainingBalance: snapshotSrc.remainingBalance ?? 0,
                  visitingCharges: snapshotSrc.visitingCharges ?? 0,
                  tdsDeduction: snapshotSrc.tdsDeduction ?? 0,
                  deductFromWallet: snapshotSrc.deductFromWallet ?? 0,
                  deductFromPoints: snapshotSrc.deductFromPoints ?? 0,
                  ...(!effectiveBillGenerated ? noBillZero : {}),
                }
              : null;

          const canonicalId = liveIds[0] ?? null;

          // (1) Snapshot update, in place, on the canonical row — snapshot columns
          // only. Its paidAmount / paymentMode / reference / paymentDate /
          // collectedBy / id / createdAt are deliberately left untouched.
          if (canonicalId && snapshotData) {
            await tx.paymentDetails.update({
              where: { id: canonicalId },
              data: snapshotData,
            });
          }

          // (2) Append genuinely-new collections. Only the money NOT already on the
          // ledger is appended (`payPaid − storedPaidTotal`), so a re-sent unchanged
          // ledger — or an older client that omits row ids — can never fabricate a
          // duplicate receipt. The first created row carries the snapshot ONLY when
          // the order had no canonical row to hold it (e.g. first collection on a
          // previously-unpaid order).
          let snapshotCarried = canonicalId !== null;
          let remainingNew = roundToTwoDecimalPlaces(
            Math.max(0, payPaid - storedPaidTotal),
          );
          const rowsToCreate: Prisma.PaymentDetailsCreateManyInput[] = [];
          for (const p of add) {
            const carriesSnapshot = !snapshotCarried;
            const want = effectiveBillGenerated
              ? roundToTwoDecimalPlaces(p.paidAmount ?? 0)
              : 0;
            const paid = Math.min(want, remainingNew);
            // A new row that neither adds money nor is needed to carry the snapshot
            // is not a payment — skip it.
            if (!carriesSnapshot && paid <= 0) continue;
            rowsToCreate.push({
              tenantId,
              branchId,
              orderId: id,
              entryType: PaymentEntryType.PAYMENT,
              paidAmount: paid,
              paymentMode: p.paymentMode,
              reference: p.reference ?? null,
              paymentDate: p.paymentDate ? new Date(p.paymentDate) : null,
              collectedBy: personId,
              ...(carriesSnapshot && snapshotData
                ? {
                    totalAmount: snapshotSrc?.totalAmount ?? 0,
                    orderDiscount: snapshotSrc?.orderDiscount ?? 0,
                    orderDiscountMode: snapshotSrc?.orderDiscountMode ?? null,
                    orderDiscountValue: snapshotSrc?.orderDiscountValue ?? null,
                    netDiscount: snapshotSrc?.netDiscount ?? 0,
                    netAmount: snapshotSrc?.netAmount ?? 0,
                    payableAmount: snapshotSrc?.payableAmount ?? 0,
                    remainingBalance: snapshotSrc?.remainingBalance ?? 0,
                    visitingCharges: snapshotSrc?.visitingCharges ?? 0,
                    tdsDeduction: snapshotSrc?.tdsDeduction ?? 0,
                    deductFromWallet: snapshotSrc?.deductFromWallet ?? 0,
                    deductFromPoints: snapshotSrc?.deductFromPoints ?? 0,
                    ...(!effectiveBillGenerated ? noBillZero : {}),
                  }
                : {}),
            });
            remainingNew = roundToTwoDecimalPlaces(remainingNew - paid);
            if (carriesSnapshot) snapshotCarried = true;
          }
          if (rowsToCreate.length) {
            await tx.paymentDetails.createMany({ data: rowsToCreate });
          }
        }
      }

      // The order-level paymentStatus set earlier used only the incoming PAYMENT
      // rows. Now that the ledger is rebuilt (PAYMENT replaced, REFUND rows
      // preserved), recompute paymentStatus AND refundStatus from the EFFECTIVE
      // ledger so a refunded-then-edited order keeps its refund state and balance.
      if (dto.payments !== undefined) {
        const ledger = await tx.paymentDetails.aggregate({
          where: { orderId: id, tenantId, deletedAt: null },
          _sum: {
            paidAmount: true,
            netAmount: true,
            refundAmount: true,
            refundCharge: true,
          },
        });
        const orderRow = await tx.order.findUnique({
          where: { id },
          select: { cancellationCharge: true },
        });
        const paidSum = toNum(ledger._sum.paidAmount);
        const netSum = toNum(ledger._sum.netAmount);
        const refundSum = toNum(ledger._sum.refundAmount);
        const refundChargeSum = toNum(ledger._sum.refundCharge);
        const cancellationCharge = toNum(orderRow?.cancellationCharge);
        const effectivePaid = computeEffectivePaid(
          paidSum,
          cancellationCharge,
          refundSum,
          refundChargeSum,
        );
        await tx.order.update({
          where: { id },
          data: {
            paymentStatus: derivePaymentStatus(netSum, effectivePaid),
            refundStatus: deriveRefundStatus(
              paidSum,
              cancellationCharge,
              refundSum,
              refundChargeSum,
            ),
          },
        });
      }

      // Billing Status: items, discount, ledger and/or status may all have
      // changed in this patch, so always recompute off the final state.
      await recomputeBillStatusInTx(tx, tenantId, id);
      // Keep a combined order's parent aggregate in sync when this is a child.
      await this.syncParentAggregateInTx(tx, tenantId, id);

      // Re-point the phlebotomist slot reservation when the booking changed
      // (reschedule / phlebotomist swap / home-visit toggle / status flip). Skip
      // when nothing about the booking changed so we don't re-validate (and
      // possibly reject) an untouched past appointment.
      if (!reservationUnchanged) {
        if (oldReservation) {
          await this.slotReservation.releaseInTx(
            tx,
            tenantId,
            oldReservation.branchId,
            oldReservation.phlebotomistId,
            oldReservation.at,
          );
        }
        if (newReservation) {
          await this.slotReservation.reserveInTx(
            tx,
            tenantId,
            newReservation.branchId,
            newReservation.phlebotomistId,
            newReservation.at,
          );
          // Keep the existing collection's denormalized time/phlebotomist in step
          // with the rescheduled order, so a later collection-side action releases
          // the correct slot (no-op when no live collection exists).
          await this.homeVisitCollections.syncScheduleForOrderInTx(
            tx,
            tenantId,
            id,
            newReservation.at,
            newReservation.phlebotomistId,
          );
        }
      }

      // Check-In (Appointments → Create Order → Confirm): advance the linked
      // appointment to CHECKED_IN so the order enters the active workflow. The
      // order itself stays `status = APPOINTMENT`. Idempotent — a no-op when the
      // appointment is already checked in / in progress / completed / cancelled.
      if (
        dto.checkIn &&
        existing?.appointmentId &&
        existing.appointment &&
        PRE_CHECKIN_APPOINTMENT_STATUSES.includes(existing.appointment.status)
      ) {
        await this.appointmentService.transitionStatusInTx(
          tx,
          tenantId,
          branchId,
          existing.appointmentId,
          personId,
          AppointmentStatus.CHECKED_IN,
          'Checked in',
        );
      }

      // Generate / reconcile accession samples. Samples enter accession when the
      // order is confirmed as a diagnostic ORDER, or when an appointment is checked
      // in (`dto.checkIn`) — an APPOINTMENT does NOT enter accession before check-in.
      // Once accessioned, an item-set change reconciles the delta regardless of the
      // order's status (a checked-in appointment stays `status = APPOINTMENT`).
      const hasDiagnostics = Boolean(dto.diagnostics ?? existing?.diagnostics);
      if (hasDiagnostics) {
        const alreadyAccessioned =
          (await tx.orderSample.count({
            where: { orderId: id, tenantId, deletedAt: null },
          })) > 0;
        const shouldGenerate =
          this.shouldGenerateSamples(effectiveStatus, hasDiagnostics) ||
          Boolean(dto.checkIn);
        if (alreadyAccessioned && dto.items !== undefined && itemDiff) {
          // Already accessioned + item set changed -> reconcile the delta only (add
          // new samples for added items, tombstone samples for removed ones).
          await this.orderSamples.reconcileForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            id,
            {
              addedItemIds,
              removedItemIds: itemDiff.removeIds,
              now,
            },
          );
        } else if (!alreadyAccessioned && shouldGenerate) {
          // First-time generation for the whole final item set (idempotent). Do
          // NOT also reconcile here — the added items are already part of the
          // order, so generating the whole order covers them.
          await this.orderSamples.generateForOrderInTx(
            tx,
            tenantId,
            branchId,
            personId,
            id,
          );
        }
      }
      // Radiology worklist handoff on a confirmed order (parallel to accession,
      // skipping specimen collection). `generateStudiesForOrderInTx` is per-item
      // idempotent, so it creates studies for newly-added radiology items and
      // skips those already covered; removed radiology items are tombstoned.
      if (
        effectiveStatus === OrderStatus.ORDER ||
        effectiveStatus === OrderStatus.APPOINTMENT
      ) {
        if (
          dto.items !== undefined &&
          itemDiff &&
          itemDiff.removeIds.length > 0
        ) {
          await this.radiologyStudies?.tombstoneStudiesForRemovedItemsInTx(
            tx,
            tenantId,
            itemDiff.removeIds,
          );
        }
        await this.radiologyStudies?.generateStudiesForOrderInTx(
          tx,
          tenantId,
          branchId,
          personId,
          id,
        );
      }
      // Create the home-visit Collection Schedule record if this update confirms a
      // home-visit order (e.g. DRAFT → ORDER/APPOINTMENT). Idempotent + guarded, so
      // it is a no-op for an order that already has a collection or isn't a home visit.
      await this.homeVisitCollections.createForOrderInTx(
        tx,
        tenantId,
        branchId,
        personId,
        id,
      );

      // Cross-order settlement — applied only on a TRANSITION, so the cleared amount is
      // settled exactly once: a draft finalized to ORDER, an appointment checked in
      // (`dto.checkIn`, sent once on Confirm), or the panel taken off a placed order (the
      // moment the branch's previous-dues rule starts to apply to it, and demands the
      // amount). Never on any other re-save of an already-active order.
      if (
        ((existing?.status !== OrderStatus.ORDER &&
          effectiveStatus === OrderStatus.ORDER) ||
          dto.checkIn === true ||
          (panelRemoved && isActiveOrder)) &&
        branchId &&
        existing?.patientId &&
        effectiveBillGenerated &&
        (dto.previousDuesCleared ?? 0) > 0
      ) {
        await this.settlePreviousDuesInTx(
          tx,
          tenantId,
          existing.patientId,
          dto.previousDuesCleared ?? 0,
          id,
          existing.orderCode,
          this.settlementPaymentMode(dto.payments),
          dto.orderDate ? new Date(dto.orderDate) : new Date(),
          personId,
          branchId,
        );
      }

      // Order Audit Trail: one row for this save, old → new for every tracked field
      // and every added / removed / edited line (written with the save, atomically).
      if (auditBefore) {
        await this.orderAuditTrail?.recordDiffInTx(tx, {
          tenantId,
          actor: auditActor ?? { personId, branchId },
          orderId: id,
          before: auditBefore,
          event: 'ORDER_UPDATED',
        });
      }
    });

    // Fire-and-forget: if this order is an appointment and its time actually
    // changed, inform the patient of the reschedule (lab_move_appointment).
    // Handled by ClinicalEventListener; the collection-reschedule path emits the
    // same event, so behaviour is identical regardless of how the move happened.
    if (existing?.appointmentId && sectionAppt) {
      const newAt = new Date(sectionAppt);
      const oldMs = existing.appointmentAt
        ? new Date(existing.appointmentAt).getTime()
        : null;
      if (newAt.getTime() !== oldMs) {
        void this.eventEmitter.emitAsync('appointment.moved', {
          tenantId,
          branchId,
          orderId: id,
          patientId: existing.patientId,
          orderCode: existing.orderCode,
          newAppointmentAt: newAt,
        });
      }
    }

    // A draft order finalized as a real order (draft to ORDER) completes a patient who is still a
    // DRAFT (decided 2026-12-02), exactly like creating an order directly. Never throws.
    if (
      dto.status === OrderStatus.ORDER &&
      current.status !== OrderStatus.ORDER
    ) {
      await this.patientService.completeDraft(tenantId, current.patientId, {
        branchId: current.branchId ?? null,
        actorId: personId,
      });
    }

    return this.findById(id, tenantId);
  }

  /**
   * Mark an order item's sample as collected. Idempotent — if the item is
   * already collected the original `collectedAt`/`collectedBy` are preserved.
   * Both the order and the item are validated against the caller's tenant first.
   *
   * Beyond the order-item `collectedAt` flag, this also drives the real accession
   * sample lifecycle: the item's linked `OrderSample`(s) still in a
   * collectable status are transitioned to `COLLECTED` — and the sample barcode
   * is generated at this point (sequential + grouping-aware), the barcode now
   * being produced on collection rather than at order creation — and, because a
   * sample is one physical tube shared by several tests, every sibling order item
   * on a transitioned sample is stamped collected too
   * (`OrderSampleService.collectForOrderItemInTx`). Both writes share one
   * `withTenant` transaction so they commit atomically under the same RLS tenant
   * context. Safe no-op when the order has no samples yet (e.g. a DRAFT /
   * non-diagnostic order): only `collectedAt` is set.
   * @param orderId order the item belongs to
   * @param itemId order item id
   * @param tenantId tenant scope (from JWT)
   * @param actorId acting person id (recorded as `collectedBy`), may be null
   * @param opts `print` is retained for the front-end label dialog; it no longer
   *   gates the barcode, which is assigned on every collect
   * @returns the fully-composed order after the update
   * @throws OrderNotFoundException / OrderItemNotFoundException
   */
  async collectItem(
    orderId: string,
    itemId: string,
    tenantId: string,
    actorId: string | null,
    opts: { print?: boolean } = {},
  ): Promise<OrderWithRelations> {
    await this.findById(orderId, tenantId);
    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, orderId, tenantId, deletedAt: null },
      select: { id: true, collectedAt: true },
    });
    if (!item) {
      throw new OrderItemNotFoundException(orderId, itemId);
    }
    // Department restriction: a user may collect only samples in their department
    // scope (or unassigned) — the same rule that scopes the Accession In-House /
    // Technician Reporting listings. Enforced here (not in the shared InTx bridge)
    // so only this user-initiated collect is gated, not internal auto-collect.
    await this.orderSamples.assertOrderItemSamplesInDepartmentScope(
      tenantId,
      actorId,
      itemId,
    );
    await this.prisma.withTenant(tenantId, async (tx) => {
      // Guard only the order-item stamp; the accession bridge runs regardless
      // (its own status filter is idempotent), otherwise a sample shared with an
      // already-collected sibling would be left stuck at NEW.
      if (!item.collectedAt) {
        await tx.orderItem.update({
          where: { id: itemId },
          data: { collectedAt: new Date(), collectedBy: actorId },
        });
      }
      await this.orderSamples.collectForOrderItemInTx(
        tx,
        tenantId,
        actorId,
        itemId,
        { print: !!opts.print },
      );
    });
    return this.findById(orderId, tenantId);
  }

  /**
   * Collect a whole **group** of the order's accession samples in one shot — the
   * group-wise counterpart of {@link collectItem}, backing the Product Overview
   * modal's grouped Test Details (Collect / Collect & Print on a group's flat
   * `sampleIds`). Every collectable sample in the set is transitioned to
   * COLLECTED and its sibling order items stamped collected, all in one
   * `withTenant` transaction (`OrderSampleService.collectSamplesInTx`). Idempotent
   * — already-collected samples are skipped. The sample barcode is generated here,
   * on collection (sequential + grouping-aware, one shared barcode per group),
   * rather than at order creation.
   * @param orderId the order the samples belong to (validated against the tenant)
   * @param sampleIds the group's accession sample ids to collect
   * @param tenantId tenant scope (from JWT)
   * @param actorId acting person id (recorded as `collectedBy`), may be null
   * @param opts `print` is retained for the front-end label dialog; it no longer
   *   gates the barcode, which is assigned on every collect
   * @returns the fully-composed order after the update
   * @throws OrderNotFoundException if the order is missing/soft-deleted/other tenant
   */
  async collectGroup(
    orderId: string,
    sampleIds: string[],
    tenantId: string,
    actorId: string | null,
    opts: {
      print?: boolean;
      tubeType?: string;
      notes?: string;
      attachmentUrl?: string;
    } = {},
  ): Promise<OrderWithRelations> {
    await this.findById(orderId, tenantId);
    // Department restriction (same rule as the In-House listing): refuse any
    // sample in the group that is outside the caller's department scope.
    await this.orderSamples.assertSamplesInDepartmentScope(
      tenantId,
      actorId,
      sampleIds,
    );
    await this.prisma.withTenant(tenantId, (tx) =>
      this.orderSamples.collectSamplesInTx(tx, tenantId, actorId, sampleIds, {
        print: !!opts.print,
        tubeType: opts.tubeType,
        notes: opts.notes,
        attachmentUrl: opts.attachmentUrl,
      }),
    );
    return this.findById(orderId, tenantId);
  }

  /**
   * Cancel an order — set `status = CANCELLED` (terminal). Optionally retains a
   * `cancellationCharge` (deducted from the order's effective paid amount) and,
   * when `dto.refund` is present, refunds part of the paid amount back to the
   * patient (a REFUND ledger row). The refund is capped at the refundable balance
   * (`paid − cancellationCharge − refunds already made`). The order and its full
   * payment ledger are preserved (unlike `remove`); `paymentStatus` is recomputed
   * off the new effective paid amount.
   * @param id order id
   * @param tenantId tenant scope
   * @param actorId acting person id (recorded as `updatedBy`), may be null
   * @param dto cancellation charge + optional refund leg
   * @returns the fully-composed order after cancellation
   * @throws OrderNotFoundException if missing/soft-deleted/other tenant
   * @throws OrderAlreadyCancelledException if already cancelled
   * @throws OrderAlreadyInvoicedException (409) if an invoice exists for the order
   * @throws OrderCancelBlockedByResultException (409) if any report is Result Done / Approved / Published
   * @throws CancellationChargeExceedsPaidException if the charge exceeds paid
   * @throws RefundExceedsRefundableException if the refund exceeds the refundable balance
   */
  async cancel(
    id: string,
    tenantId: string,
    actorId: string | null,
    dto: CancelOrderDto,
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderWithRelations> {
    const existing = await this.findById(id, tenantId);
    if (existing.status === OrderStatus.CANCELLED) {
      throw new OrderAlreadyCancelledException(id);
    }
    // Invoice-lock: an invoiced order is immutable — reject cancellation.
    await this.assertNotInvoiced(tenantId, id, 'cancel');
    // Branch Registration Settings gate the whole flow (UI + API). Null when the
    // order has no branch — then we stay permissive and trust the request body.
    const settings = existing.branchId
      ? await this.registrationSettingsService.getForBranch(
          tenantId,
          existing.branchId,
        )
      : null;
    if (settings && !settings.CancellationAndRefund_AllowOrderCancellation) {
      throw new OrderCancellationNotAllowedException(id);
    }
    // Cancellation by another user: a non-creator needs the branch setting on.
    // Legacy orders with no creator, and orders with no branch, stay permissive.
    if (
      settings &&
      existing.createdBy &&
      existing.createdBy !== actorId &&
      !settings.BillingMenu_AllowCancellationByOtherUser
    ) {
      throw new OrderCancellationByOtherUserNotAllowedException(
        id,
        existing.createdBy,
        actorId,
      );
    }
    // Effective cancellation charge: when the setting is off, force 0 (any body
    // value is ignored); when on, use the supplied value or default to the
    // configured amount. No settings (no branch) → trust the body as before.
    const cancellationCharge = settings
      ? settings.CancellationAndRefund_CancellationChargesApplicable
        ? roundToTwoDecimalPlaces(
            Number(
              dto.cancellationCharge ??
                settings.CancellationAndRefund_CancellationChargesAmount ??
                0,
            ),
          )
        : 0
      : (dto.cancellationCharge ?? 0);
    // Booking context for releasing the phlebotomist slot + cancelling the linked
    // appointment lifecycle record.
    const booking = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        branchId: true,
        status: true,
        appointmentId: true,
        appointment: { select: { status: true, branchId: true } },
        diagnostics: {
          select: {
            isHomeVisit: true,
            phlebotomistId: true,
            collectionAt: true,
            appointmentAt: true,
          },
        },
      },
    });
    // The home-visit collection linked to this order (if any). A collection whose
    // slot was already freed when IT was cancelled first must not trigger a second
    // release here — the shared slot/day counter would be double-decremented.
    const bookingCollection = await this.prisma.homeVisitCollection.findFirst({
      where: { orderId: id, tenantId, deletedAt: null },
      select: { status: true },
    });
    // The slot held by this booking (null if its appointment or its collection
    // already released it). Computed from the pre-cancel state; released below
    // whether or not an appointment is linked (a walk-in ORDER holds a slot with
    // no appointment).
    const reservation =
      booking?.appointment?.status === AppointmentStatus.CANCELLED ||
      bookingCollection?.status === CollectionStatus.CANCELLED
        ? null
        : this.homeVisitReservation(
            booking?.status,
            booking?.branchId ?? null,
            booking?.diagnostics,
          );
    await this.prisma.withTenant(tenantId, async (tx) => {
      // Take the order row first (FOR UPDATE). A receiving branch's Accept takes it
      // FOR SHARE before it re-checks the status, so the two are serialised: whichever
      // lands second sees the other's final answer (an accept can no longer create a
      // copy on an order that was cancelled a moment earlier). The lock order is
      // always order row, then its reports, so the two paths cannot deadlock.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${id} AND tenant_id = ${tenantId} FOR UPDATE`;
      // Order Audit Trail: the order as it is before the cancellation (row locked above).
      const auditBefore = await this.orderAuditTrail?.snapshot(
        tx,
        tenantId,
        id,
      );
      // Lab rule next, with the order's reports locked, so nothing can be
      // validated between this check and the status flip below.
      await this.assertLabAllowsCancel(tx, tenantId, id);
      // Ledger sums drive the charge/refund guards + the paymentStatus recompute.
      const agg = await tx.paymentDetails.aggregate({
        where: { orderId: id, tenantId, deletedAt: null },
        _sum: {
          netAmount: true,
          paidAmount: true,
          refundAmount: true,
          refundCharge: true,
        },
      });
      const netSum = toNum(agg._sum.netAmount);
      const paidSum = toNum(agg._sum.paidAmount);
      const refundSum = toNum(agg._sum.refundAmount);
      const refundChargeSum = toNum(agg._sum.refundCharge);

      if (cancellationCharge > paidSum) {
        throw new CancellationChargeExceedsPaidException(
          paidSum,
          cancellationCharge,
        );
      }

      await tx.order.update({
        where: { id },
        data: {
          status: OrderStatus.CANCELLED,
          cancellationCharge,
          updatedBy: actorId,
        },
      });

      // Optional refund leg: bounded by the post-charge refundable balance.
      let newRefundSum = refundSum;
      if (dto.refund) {
        if (settings && !settings.CancellationAndRefund_AllowRefund) {
          throw new RefundNotAllowedException(id);
        }
        const refundable = computeEffectivePaid(
          paidSum,
          cancellationCharge,
          refundSum,
          refundChargeSum,
        );
        // Partial refunds off → the full refundable amount must be refunded.
        if (
          settings &&
          !settings.CancellationAndRefund_AllowPartialRefund &&
          dto.refund.amount !== refundable
        ) {
          throw new PartialRefundNotAllowedException(
            refundable,
            dto.refund.amount,
          );
        }
        if (dto.refund.amount > refundable) {
          throw new RefundExceedsRefundableException(
            refundable,
            dto.refund.amount,
          );
        }
        await tx.paymentDetails.create({
          data: {
            tenantId,
            branchId: existing.branchId,
            orderId: id,
            entryType: PaymentEntryType.REFUND,
            refundAmount: dto.refund.amount,
            paidAmount: 0,
            paymentMode: dto.refund.paymentMode,
            reference: dto.refund.reference ?? null,
            paymentDate: dto.refund.paymentDate
              ? new Date(dto.refund.paymentDate)
              : new Date(),
            collectedBy: actorId,
          },
        });
        // A refund issued back to the WALLET returns the money to the patient's
        // wallet (a REFUND ledger entry) instead of being handed out physically —
        // "money paid from the wallet goes back to the wallet". Credited once, in
        // this same transaction.
        if (dto.refund.paymentMode === PaymentMode.WALLET) {
          await this.patientWalletService?.refundToWalletInTx(tx, {
            tenantId,
            patientId: existing.patientId,
            amount: dto.refund.amount,
            branchId: existing.branchId,
            orderId: id,
            paymentDetailsId: null,
            actorId,
            actorName: null,
            comment: `Refund to wallet (order ${existing.orderCode} cancelled)`,
          });
        }
        newRefundSum += dto.refund.amount;
      }

      // Recompute paymentStatus off the effective (retained) paid amount, and
      // the refund state alongside it so a paid-then-refunded order folds to
      // "Refunded" rather than reading "Not Paid".
      const effectivePaid = computeEffectivePaid(
        paidSum,
        cancellationCharge,
        newRefundSum,
        refundChargeSum,
      );
      await tx.order.update({
        where: { id },
        data: {
          paymentStatus: derivePaymentStatus(netSum, effectivePaid),
          refundStatus: deriveRefundStatus(
            paidSum,
            cancellationCharge,
            newRefundSum,
            refundChargeSum,
          ),
        },
      });
      await recomputeBillStatusInTx(tx, tenantId, id);
      // Keep a combined order's parent aggregate in sync when this is a child.
      await this.syncParentAggregateInTx(tx, tenantId, id);

      // Cancel the linked appointment too (+ history) so a cancelled order no
      // longer occupies a phlebotomist slot.
      if (
        booking?.appointmentId &&
        booking.appointment?.status !== AppointmentStatus.CANCELLED
      ) {
        await tx.appointment.update({
          where: { id: booking.appointmentId },
          data: { status: AppointmentStatus.CANCELLED, updatedBy: actorId },
        });
        await tx.appointmentStatusHistory.create({
          data: {
            tenantId,
            branchId: booking.appointment?.branchId ?? booking.branchId,
            appointmentId: booking.appointmentId,
            status: AppointmentStatus.CANCELLED,
            notes: 'Order cancelled',
            changedBy: actorId,
          },
        });
      }
      // Cancel the linked home-visit collection too (+ history) so a cancelled
      // order's visit no longer shows as pending on the Collection Schedule, and a
      // later collection-side cancel becomes a guarded no-op (no double release).
      // This does NOT release the slot — that happens exactly once below.
      await this.homeVisitCollections.cancelForOrderInTx(
        tx,
        tenantId,
        actorId,
        id,
        'Order cancelled',
      );
      // Release the phlebotomist slot the (now-cancelled) order held.
      if (reservation) {
        await this.slotReservation.releaseInTx(
          tx,
          tenantId,
          reservation.branchId,
          reservation.phlebotomistId,
          reservation.at,
        );
      }
      if (auditBefore) {
        await this.orderAuditTrail?.recordDiffInTx(tx, {
          tenantId,
          actor: auditActor ?? {
            personId: actorId,
            branchId: existing.branchId,
          },
          orderId: id,
          before: auditBefore,
          event: 'ORDER_CANCELLED',
          extraChanges: refundAuditChanges(dto.refund),
        });
      }
    });
    // Fire-and-forget: inform the patient the order was cancelled (mentioning the
    // refund when one was issued). Handled by ClinicalEventListener.
    void this.eventEmitter.emitAsync('order.cancelled', {
      tenantId,
      branchId: existing.branchId,
      orderId: id,
      patientId: existing.patientId,
      orderCode: existing.orderCode,
      refundAmount: dto.refund?.amount ?? null,
    });
    return this.findById(id, tenantId);
  }

  /**
   * The lab's say in whether an order may be cancelled, run inside the cancel
   * transaction: refused when any live report of the order - at ANY branch - is
   * CURRENTLY Result Done, Approved or Published (one validated test among many is
   * enough; Validation Pending, Error Reported and Result Rejected do not count).
   * A sample that is out at another branch does NOT block the cancel: the work is
   * frozen and the sent sample is wound down (Retrieve / Reject / Repeat / Return /
   * Discard stay allowed on a cancelled order).
   * The order's live reports are locked first (`FOR UPDATE`, the same row lock a
   * technician's validate takes), so a concurrent validate waits and then fails
   * its own cancelled-order check instead of finishing a cancelled order.
   * @throws OrderCancelBlockedByResultException a report is already validated
   */
  private async assertLabAllowsCancel(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT lr.id FROM lab_reports lr JOIN order_items oi ON oi.id = lr.order_item_id WHERE oi.order_id = ${orderId} AND lr.tenant_id = ${tenantId} AND lr.deleted_at IS NULL FOR UPDATE OF lr`;
    const validated = await tx.labReport.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        ...CANCEL_BLOCKING_REPORT_WHERE,
        orderItem: { orderId },
      },
      select: { id: true },
    });
    if (validated) throw new OrderCancelBlockedByResultException(orderId);
  }

  /**
   * Whether the order's referral panel is a Credit (postpaid) panel - the panel's own
   * client type is the source of truth, the same field Create Order uses to label the
   * order. False for an order with no panel or a Cash / Prepaid panel.
   * @param tenantId tenant scope
   * @param referralPanelId the order's panel, or null
   */
  private async isCreditPanelOrder(
    tenantId: string,
    referralPanelId: string | null,
  ): Promise<boolean> {
    if (!referralPanelId) return false;
    // A panel that was deleted after the order was made is still the order's panel, and a Credit panel stays a
    // Credit panel for the order (the payment check and the refund rule must agree), so deleted rows are read too.
    const panel = await this.prisma.referralPanel.findFirst({
      where: { id: referralPanelId, tenantId },
      select: { clientType: true },
    });
    return panel?.clientType === ReferralClientType.POSTPAID;
  }

  /**
   * Refuse to take new money on an order billed to a Credit (postpaid) panel: the panel's payment is recorded on its
   * invoice, not as an ordinary payment on the order. Called BEFORE any transaction starts (a lookup made inside
   * `withTenant` on this service's own connection would see no rows under enforced row-level security).
   * @param tenantId tenant scope
   * @param referralPanelId the order's (effective) panel, or null/undefined for a walk-in
   * @param orderId the order being paid, null for an order that does not exist yet (Create Order)
   * @throws CreditPanelPaymentBlockedException when the panel is a Credit panel
   */
  private async assertNoCreditPanelPayment(
    tenantId: string,
    referralPanelId: string | null | undefined,
    orderId: string | null,
  ): Promise<void> {
    if (await this.isCreditPanelOrder(tenantId, referralPanelId ?? null)) {
      throw new CreditPanelPaymentBlockedException(orderId, 'order');
    }
  }

  /**
   * Refund part of an order's paid amount **without** cancelling it (the standalone
   * "Refund Without Cancellation" action). Writes a REFUND ledger row and recomputes
   * `paymentStatus` off the new effective paid amount. Supports partial/multiple
   * refunds and also tops up refunds on an already-cancelled order. The refund plus
   * any `refundCharge` is capped at the order's current refundable balance
   * (`paid − cancellationCharge − refunds already made`, beyond what the patient still
   * owes). On a Credit panel's order the panel owes the amount, so the patient's whole
   * payment is refundable (the user enters the amount, since the ledger does not record
   * who paid); afterwards the panel's receivable is the full order amount again.
   * @param id order id
   * @param tenantId tenant scope
   * @param actorId acting person id (recorded as `updatedBy`), may be null
   * @param dto refund amount + mode (+ optional retained refund charge)
   * @returns the fully-composed order after the refund
   * @throws OrderNotFoundException if missing/soft-deleted/other tenant
   * @throws NothingToRefundException if the order has no refundable balance
   * @throws RefundExceedsRefundableException if the refund exceeds the refundable balance
   */
  async refund(
    id: string,
    tenantId: string,
    actorId: string | null,
    dto: RefundOrderDto,
    auditActor?: OrderAuditActorInput,
  ): Promise<OrderWithRelations> {
    const existing = await this.findById(id, tenantId);
    // An invoiced order's money is managed by the invoice: no refund until the invoice
    // is cancelled.
    await this.assertNotInvoiced(tenantId, id, 'refund');
    // Branch settings gate the flow. Null when the order has no branch → permissive.
    const settings = existing.branchId
      ? await this.registrationSettingsService.getForBranch(
          tenantId,
          existing.branchId,
        )
      : null;
    if (settings && !settings.CancellationAndRefund_AllowRefund) {
      throw new RefundNotAllowedException(id);
    }
    // Effective refund charge: off → force 0; on → supplied value or configured
    // default. No settings (no branch) → trust the body as before.
    const refundCharge = settings
      ? settings.CancellationAndRefund_RefundChargesApplicable
        ? roundToTwoDecimalPlaces(
            Number(
              dto.refundCharge ??
                settings.CancellationAndRefund_RefundChargesAmount ??
                0,
            ),
          )
        : 0
      : (dto.refundCharge ?? 0);
    const creditPanelPayer = await this.isCreditPanelOrder(
      tenantId,
      existing.referralPanelId,
    );
    await this.prisma.withTenant(tenantId, async (tx) => {
      // Order Audit Trail: lock the order row and take its state before the refund,
      // so two refunds of one order are recorded one after the other.
      const auditBefore = this.orderAuditTrail
        ? await this.lockedAuditSnapshot(tx, tenantId, id)
        : null;
      const agg = await tx.paymentDetails.aggregate({
        where: { orderId: id, tenantId, deletedAt: null },
        _sum: {
          netAmount: true,
          paidAmount: true,
          refundAmount: true,
          refundCharge: true,
        },
      });
      const netSum = toNum(agg._sum.netAmount);
      const paidSum = toNum(agg._sum.paidAmount);
      const refundSum = toNum(agg._sum.refundAmount);
      const refundChargeSum = toNum(agg._sum.refundCharge);

      // Refund-without-cancellation may only return the OVERPAID surplus — the
      // effective paid beyond what the (current) order still owes (`netSum`).
      // Refunding below the net owed would leave an active order underpaid; that
      // is a cancellation, not a refund. When a paid test is removed the net
      // shrinks, exposing exactly that test's value as the refundable surplus.
      // A CANCELLED order owes nothing, so its whole retained amount is
      // refundable (the documented refund top-up on a cancelled order) — using
      // the un-zeroed ledger net here made every such top-up throw
      // NothingToRefund.
      // On a Credit panel's order the panel owes the amount, not the patient: what the
      // patient paid is refundable (see `patientOwedForRefund`).
      const effectivePaidNow = computeEffectivePaid(
        paidSum,
        toNum(existing.cancellationCharge),
        refundSum,
        refundChargeSum,
      );
      const owed = patientOwedForRefund({
        cancelled: existing.status === OrderStatus.CANCELLED,
        creditPanelPayer,
        net: netSum,
      });
      const refundable = roundToTwoDecimalPlaces(
        Math.max(0, effectivePaidNow - owed),
      );
      if (refundable <= 0) {
        throw new NothingToRefundException(id);
      }
      // Round the derived bounds to 2dp before comparing: a refundable balance
      // or refund charge containing paise makes `refundable − refundCharge` /
      // `amount + refundCharge` land at e.g. 666.5999… in float, which would
      // wrongly reject an exact-to-the-paisa refund. Whole-rupee amounts are
      // unaffected.
      const refundableToPatient = roundToTwoDecimalPlaces(
        refundable - refundCharge,
      );
      const totalOutflow = roundToTwoDecimalPlaces(dto.amount + refundCharge);
      // Partial refunds off → the full refundable-to-patient amount
      // (refundable − refund charge) must be refunded in one go.
      if (
        settings &&
        !settings.CancellationAndRefund_AllowPartialRefund &&
        dto.amount !== refundableToPatient
      ) {
        throw new PartialRefundNotAllowedException(
          refundableToPatient,
          dto.amount,
        );
      }
      if (totalOutflow > refundable) {
        throw new RefundExceedsRefundableException(refundable, totalOutflow);
      }

      await tx.paymentDetails.create({
        data: {
          tenantId,
          branchId: existing.branchId,
          orderId: id,
          entryType: PaymentEntryType.REFUND,
          refundAmount: dto.amount,
          refundCharge,
          paidAmount: 0,
          paymentMode: dto.paymentMode,
          reference: dto.reference ?? null,
          paymentDate: dto.paymentDate ? new Date(dto.paymentDate) : new Date(),
          collectedBy: actorId,
        },
      });
      // Refund issued to the WALLET returns the money to the patient's wallet
      // (one REFUND ledger entry, this same transaction) — e.g. when a paid test
      // is removed and the wallet-paid amount is returned.
      if (dto.paymentMode === PaymentMode.WALLET) {
        await this.patientWalletService?.refundToWalletInTx(tx, {
          tenantId,
          patientId: existing.patientId,
          amount: dto.amount,
          branchId: existing.branchId,
          orderId: id,
          paymentDetailsId: null,
          actorId,
          actorName: null,
          comment: `Refund to wallet (order ${existing.orderCode})`,
        });
      }

      const newRefundSum = refundSum + dto.amount;
      const newRefundChargeSum = refundChargeSum + refundCharge;
      const effectivePaid = computeEffectivePaid(
        paidSum,
        toNum(existing.cancellationCharge),
        newRefundSum,
        newRefundChargeSum,
      );
      await tx.order.update({
        where: { id },
        data: {
          paymentStatus: derivePaymentStatus(netSum, effectivePaid),
          // Fold the refund state into the order so the billing/refund lists
          // read "Refunded" / "Partially Refunded" rather than "Not Paid".
          refundStatus: deriveRefundStatus(
            paidSum,
            toNum(existing.cancellationCharge),
            newRefundSum,
            newRefundChargeSum,
          ),
          updatedBy: actorId,
        },
      });
      await recomputeBillStatusInTx(tx, tenantId, id);
      if (auditBefore) {
        await this.orderAuditTrail?.recordDiffInTx(tx, {
          tenantId,
          actor: auditActor ?? {
            personId: actorId,
            branchId: existing.branchId,
          },
          orderId: id,
          before: auditBefore,
          event: 'ORDER_REFUNDED',
          extraChanges: refundAuditChanges(dto),
        });
      }
      // Keep a combined order's parent aggregate in sync when this is a child.
      await this.syncParentAggregateInTx(tx, tenantId, id);
    });
    // Fire-and-forget: confirm the refund to the patient. Handled by ClinicalEventListener.
    void this.eventEmitter.emitAsync('order.refunded', {
      tenantId,
      branchId: existing.branchId,
      orderId: id,
      patientId: existing.patientId,
      orderCode: existing.orderCode,
      refundAmount: dto.amount,
    });
    return this.findById(id, tenantId);
  }

  // ── Combined order pay-all / refund-all ─────────────────────────────────────
  //
  // A combined (diagnostic + radiology) order is a PARENT with two CHILD
  // sub-orders, each carrying its own ledger. These two endpoints settle/refund
  // across all of a parent's sub-orders in ONE transaction so a mid-way failure
  // never leaves some children written and others not. They reuse the same
  // per-order math as the single receive-payment/refund paths
  // (`computePendingBalance` / `computeRefundableBalance`) and recompute the
  // parent aggregate once at the end.

  /**
   * Resolve the PARENT of a combined order from either the parent id or one of
   * its child ids, returning the light parent fields the pay-all/refund-all gates
   * need. Child sub-orders + their live ledgers are (re)loaded inside each write
   * transaction, never here, so the authoritative balances can't go stale.
   * @param id a parent or child order id
   * @param tenantId tenant scope
   * @returns the resolved parent id + `{ id, createdBy, branchId }`
   * @throws OrderNotFoundException if `id` doesn't resolve
   * @throws NotACombinedOrderException if the resolved order is not a PARENT
   */
  private async resolveCombinedParent(
    id: string,
    tenantId: string,
  ): Promise<{
    parentId: string;
    parent: { id: string; createdBy: string | null; branchId: string | null };
  }> {
    const anchor = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { id: true, orderKind: true, parentOrderId: true },
    });
    if (!anchor) {
      throw new OrderNotFoundException(id);
    }
    const parentId =
      anchor.orderKind === OrderKind.CHILD && anchor.parentOrderId
        ? anchor.parentOrderId
        : anchor.id;
    const parent = await this.prisma.order.findFirst({
      where: { id: parentId, tenantId, deletedAt: null },
      select: { id: true, orderKind: true, createdBy: true, branchId: true },
    });
    if (!parent || parent.orderKind !== OrderKind.PARENT) {
      throw new NotACombinedOrderException(id);
    }
    return {
      parentId,
      parent: {
        id: parent.id,
        createdBy: parent.createdBy,
        branchId: parent.branchId,
      },
    };
  }

  /**
   * Recompute and persist a CHILD sub-order's `paymentStatus` / `refundStatus` /
   * `billStatus` from its current ledger, WITHOUT syncing the parent — the
   * combined pay-all/refund-all call the parent aggregate recompute once after all
   * children are written. Mirrors the single-path per-order recompute.
   * @param tx active tenant-scoped transaction client
   * @param tenantId tenant scope
   * @param orderId the child order to recompute
   */
  private async recomputeChildStatusInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const [agg, order] = await Promise.all([
      tx.paymentDetails.aggregate({
        where: { orderId, tenantId, deletedAt: null },
        _sum: {
          netAmount: true,
          paidAmount: true,
          refundAmount: true,
          refundCharge: true,
        },
      }),
      tx.order.findFirst({
        where: { id: orderId, tenantId },
        select: { cancellationCharge: true },
      }),
    ]);
    const cancellationCharge = order?.cancellationCharge.toNumber() ?? 0;
    const net = agg._sum.netAmount?.toNumber() ?? 0;
    const paidSum = agg._sum.paidAmount?.toNumber() ?? 0;
    const refundSum = agg._sum.refundAmount?.toNumber() ?? 0;
    const refundChargeSum = agg._sum.refundCharge?.toNumber() ?? 0;
    const effectivePaid = computeEffectivePaid(
      paidSum,
      cancellationCharge,
      refundSum,
      refundChargeSum,
    );
    await tx.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: derivePaymentStatus(net, effectivePaid),
        refundStatus: deriveRefundStatus(
          paidSum,
          cancellationCharge,
          refundSum,
          refundChargeSum,
        ),
      },
    });
    await recomputeBillStatusInTx(tx, tenantId, orderId);
  }

  /**
   * Enforce the collection-by-other-user gate for a combined pay-all, mirroring
   * the single receive-payment path (`PaymentDetailsService.assertCanCollect` +
   * the `REG_SETTLE_PAYMENT_OTHERS` permission). A non-creator may only collect
   * when the branch setting allows it AND they hold the permission.
   * @throws PaymentCollectionByOtherUserNotAllowedException when the setting is off
   */
  private async assertCanCollectCombined(
    tenantId: string,
    parent: { id: string; createdBy: string | null; branchId: string | null },
    actor: {
      personId: string;
      branchId: string | null;
      profileKey: string | null;
    },
  ): Promise<void> {
    if (
      !parent.createdBy ||
      parent.createdBy === actor.personId ||
      !parent.branchId
    ) {
      return;
    }
    const settings = await this.registrationSettingsService.getForBranch(
      tenantId,
      parent.branchId,
    );
    if (!settings.BillingMenu_AllowCollectionOfAmountByOtherUser) {
      throw new PaymentCollectionByOtherUserNotAllowedException(
        parent.id,
        parent.createdBy,
        actor.personId,
      );
    }
    await this.permissionCheck?.assert(
      {
        tenantId,
        personId: actor.personId,
        branchId: actor.branchId,
        profileKey: actor.profileKey,
      },
      PERMISSION_KEYS.REG_SETTLE_PAYMENT_OTHERS,
    );
  }

  /**
   * Receive a single combined payment across a parent order's CHILD sub-orders,
   * written atomically. `id` may be the parent or either child. Supply exactly one
   * of `dto.totalAmount` (auto-distributed by the creation-ratio — each
   * sub-order's net — capped at its remaining balance, overflow spilling to the
   * other) or `dto.allocations` (explicit per-sub-order amounts). Every allocation
   * is validated server-side against the sub-order's actual pending balance; on
   * any failure nothing is written. Cancelled sub-orders are skipped.
   * @param id a parent or child order id
   * @param tenantId tenant scope (from JWT)
   * @param actor the collecting user (person id + active branch/profile)
   * @param dto the combined payment body
   * @returns the parent's sub-orders, fully composed, with their new balances
   * @throws OrderNotFoundException / NotACombinedOrderException
   * @throws CombinedPaymentInvalidException if the body is malformed / amount ≤ 0
   * @throws SubOrderNotInParentException / SubOrderOverpaymentException
   * @throws PaymentCollectionByOtherUserNotAllowedException per the collection gate
   */
  async payAll(
    id: string,
    tenantId: string,
    actor: {
      personId: string;
      branchId: string | null;
      profileKey: string | null;
    },
    dto: PayAllOrdersDto,
  ): Promise<OrderWithRelations[]> {
    const { parentId, parent } = await this.resolveCombinedParent(id, tenantId);
    await this.assertCanCollectCombined(tenantId, parent, actor);

    const hasTotal = dto.totalAmount != null;
    const hasAllocations = (dto.allocations?.length ?? 0) > 0;
    if (hasTotal === hasAllocations) {
      throw new CombinedPaymentInvalidException(
        'Supply exactly one of totalAmount or allocations',
      );
    }

    // All reads + validation + writes run in one transaction so the authoritative
    // balances can't go stale and a partial failure rolls everything back.
    const applied = await this.prisma.withTenant(tenantId, async (tx) => {
      const children = await tx.order.findMany({
        where: { parentOrderId: parentId, tenantId, deletedAt: null },
        select: {
          id: true,
          status: true,
          branchId: true,
          cancellationCharge: true,
          payments: {
            where: { deletedAt: null },
            select: {
              netAmount: true,
              paidAmount: true,
              refundAmount: true,
              refundCharge: true,
            },
          },
        },
        orderBy: { section: 'asc' },
      });
      // Only active sub-orders can take a payment (a cancelled one is skipped).
      const eligible = children.filter(
        (c) => c.status !== OrderStatus.CANCELLED,
      );
      if (eligible.length === 0) {
        throw new CombinedPaymentInvalidException(
          'This order has no active sub-orders to collect a payment for',
        );
      }
      const state = eligible.map((c) => {
        const agg = sumLedgerRows(c.payments);
        const pending = Math.max(
          0,
          computePendingBalance(agg, toNum(c.cancellationCharge)),
        );
        return { child: c, net: agg.netAmount, pending };
      });

      // Resolve the per-sub-order amounts.
      let amounts: Array<{
        child: (typeof state)[number]['child'];
        amount: number;
      }>;
      if (hasTotal) {
        const dist = distributeCappedByWeight(
          dto.totalAmount as number,
          state.map((s) => ({ weight: s.net, cap: s.pending })),
        );
        amounts = state.map((s, i) => ({
          child: s.child,
          amount: dist[i] ?? 0,
        }));
      } else {
        const byId = new Map(state.map((s) => [s.child.id, s]));
        amounts = (dto.allocations ?? []).map((a) => {
          const s = byId.get(a.orderId);
          if (!s) {
            throw new SubOrderNotInParentException(parentId, a.orderId);
          }
          const amount = roundToTwoDecimalPlaces(a.paidAmount);
          if (amount > roundToTwoDecimalPlaces(s.pending + 0.005)) {
            throw new SubOrderOverpaymentException(
              a.orderId,
              s.pending,
              amount,
            );
          }
          return { child: s.child, amount };
        });
      }

      const totalToCollect = roundToTwoDecimalPlaces(
        amounts.reduce((sum, a) => sum + a.amount, 0),
      );
      if (totalToCollect <= 0) {
        throw new CombinedPaymentInvalidException(
          'The payment amount must be greater than 0',
        );
      }

      const rows = amounts.filter((a) => a.amount > 0);
      for (const a of rows) {
        await tx.paymentDetails.create({
          data: {
            tenantId,
            branchId: a.child.branchId,
            orderId: a.child.id,
            entryType: PaymentEntryType.PAYMENT,
            paidAmount: a.amount,
            paymentMode: dto.paymentMode,
            reference: dto.reference ?? null,
            notes: dto.notes ?? null,
            paymentDate: dto.paymentDate
              ? new Date(dto.paymentDate)
              : new Date(),
            collectedBy: actor.personId,
          },
        });
        await this.recomputeChildStatusInTx(tx, tenantId, a.child.id);
      }
      // Re-aggregate the parent once, after every child row is written.
      await recomputeParentAggregateInTx(tx, tenantId, parentId);
      return rows.map((a) => ({
        orderId: a.child.id,
        branchId: a.child.branchId,
        amount: a.amount,
      }));
    });

    // Fire-and-forget: acknowledge each sub-order payment to the patient.
    for (const a of applied) {
      void this.eventEmitter.emitAsync('payment.received', {
        tenantId,
        branchId: a.branchId,
        orderId: a.orderId,
        amount: a.amount,
        paymentMode: dto.paymentMode,
      });
    }
    return this.findSubOrders(parentId, tenantId);
  }

  /**
   * Refund across a parent order's CHILD sub-orders, written atomically. `id` may
   * be the parent or either child. Each `dto.allocations[]` entry is validated per
   * sub-order against that sub-order's refundable balance and its branch's
   * `Allow Refund` / `Allow Partial Refund` / `Refund Charges Applicable`
   * settings — exactly as the single refund path does; on any failure nothing is
   * written. Entries with a 0 amount are skipped; at least one must be positive.
   * @param id a parent or child order id
   * @param tenantId tenant scope (from JWT)
   * @param actorId the acting user's `Person.id` (from JWT)
   * @param dto the combined refund body (per-sub-order amounts + charges)
   * @returns the parent's sub-orders, fully composed, with their new balances
   * @throws OrderNotFoundException / NotACombinedOrderException
   * @throws CombinedPaymentInvalidException if no positive refund amount is given
   * @throws SubOrderNotInParentException / NothingToRefundException
   * @throws RefundNotAllowedException / PartialRefundNotAllowedException
   * @throws RefundExceedsRefundableException if a refund exceeds the refundable balance
   */
  async refundAll(
    id: string,
    tenantId: string,
    actorId: string | null,
    dto: RefundAllOrdersDto,
  ): Promise<OrderWithRelations[]> {
    const { parentId } = await this.resolveCombinedParent(id, tenantId);

    const applied = await this.prisma.withTenant(tenantId, async (tx) => {
      const children = await tx.order.findMany({
        where: { parentOrderId: parentId, tenantId, deletedAt: null },
        select: {
          id: true,
          status: true,
          branchId: true,
          cancellationCharge: true,
          patientId: true,
          orderCode: true,
          payments: {
            where: { deletedAt: null },
            select: {
              netAmount: true,
              paidAmount: true,
              refundAmount: true,
              refundCharge: true,
            },
          },
        },
        orderBy: { section: 'asc' },
      });
      const byId = new Map(children.map((c) => [c.id, c]));

      // Validate every allocation first (nothing is written until all pass).
      const planned: Array<{
        child: (typeof children)[number];
        amount: number;
        refundCharge: number;
      }> = [];
      for (const a of dto.allocations) {
        const child = byId.get(a.orderId);
        if (!child) {
          throw new SubOrderNotInParentException(parentId, a.orderId);
        }
        const amount = roundToTwoDecimalPlaces(a.amount);
        if (amount <= 0) continue; // a 0 row just skips that sub-order
        const settings = child.branchId
          ? await this.registrationSettingsService.getForBranch(
              tenantId,
              child.branchId,
            )
          : null;
        if (settings && !settings.CancellationAndRefund_AllowRefund) {
          throw new RefundNotAllowedException(a.orderId);
        }
        const refundCharge = settings
          ? settings.CancellationAndRefund_RefundChargesApplicable
            ? roundToTwoDecimalPlaces(
                Number(
                  a.refundCharge ??
                    settings.CancellationAndRefund_RefundChargesAmount ??
                    0,
                ),
              )
            : 0
          : (a.refundCharge ?? 0);
        const refundable = computeRefundableBalance(
          sumLedgerRows(child.payments),
          toNum(child.cancellationCharge),
          child.status,
        );
        if (refundable <= 0) {
          throw new NothingToRefundException(a.orderId);
        }
        const refundableToPatient = roundToTwoDecimalPlaces(
          refundable - refundCharge,
        );
        if (
          settings &&
          !settings.CancellationAndRefund_AllowPartialRefund &&
          amount !== refundableToPatient
        ) {
          throw new PartialRefundNotAllowedException(
            refundableToPatient,
            amount,
          );
        }
        const totalOutflow = roundToTwoDecimalPlaces(amount + refundCharge);
        if (totalOutflow > refundable) {
          throw new RefundExceedsRefundableException(refundable, totalOutflow);
        }
        planned.push({ child, amount, refundCharge });
      }
      if (planned.length === 0) {
        throw new CombinedPaymentInvalidException(
          'Enter a refund amount for at least one sub-order',
        );
      }

      for (const p of planned) {
        await tx.paymentDetails.create({
          data: {
            tenantId,
            branchId: p.child.branchId,
            orderId: p.child.id,
            entryType: PaymentEntryType.REFUND,
            refundAmount: p.amount,
            refundCharge: p.refundCharge,
            paidAmount: 0,
            paymentMode: dto.paymentMode,
            reference: dto.reference ?? null,
            paymentDate: dto.paymentDate
              ? new Date(dto.paymentDate)
              : new Date(),
            collectedBy: actorId,
          },
        });
        // Each sub-order's wallet-refund share returns to the shared patient wallet.
        if (dto.paymentMode === PaymentMode.WALLET) {
          await this.patientWalletService?.refundToWalletInTx(tx, {
            tenantId,
            patientId: p.child.patientId,
            amount: p.amount,
            branchId: p.child.branchId,
            orderId: p.child.id,
            paymentDetailsId: null,
            actorId,
            actorName: null,
            comment: 'Refund to wallet (combined order)',
          });
        }
        await this.recomputeChildStatusInTx(tx, tenantId, p.child.id);
      }
      await recomputeParentAggregateInTx(tx, tenantId, parentId);
      return planned.map((p) => ({
        orderId: p.child.id,
        branchId: p.child.branchId,
        patientId: p.child.patientId,
        orderCode: p.child.orderCode,
        amount: p.amount,
      }));
    });

    // Fire-and-forget: confirm each sub-order refund to the patient.
    for (const p of applied) {
      void this.eventEmitter.emitAsync('order.refunded', {
        tenantId,
        branchId: p.branchId,
        orderId: p.orderId,
        patientId: p.patientId,
        orderCode: p.orderCode,
        refundAmount: p.amount,
      });
    }
    return this.findSubOrders(parentId, tenantId);
  }

  /**
   * Soft-delete a DRAFT order and cascade soft-delete its items, sections, and
   * payments, in one transaction. Only a draft can be deleted: every other status
   * is part of the lab's record and is cancelled instead. The status is checked up
   * front AND claimed atomically inside the transaction (`status = DRAFT` in the
   * update's own filter), so a draft that someone finalized a moment earlier (a
   * stale Drafts list) is refused rather than deleted.
   * @param id order id
   * @param tenantId tenant scope
   * @throws OrderNotFoundException if missing/soft-deleted/other tenant
   * @throws OrderNotDeletableException (409) if the order is not a draft
   */
  async remove(id: string, tenantId: string): Promise<Order> {
    const current = await this.findById(id, tenantId);
    if (current.status !== OrderStatus.DRAFT) {
      throw new OrderNotDeletableException(id, current.status);
    }
    // Booking context so a soft-deleted order releases the phlebotomist slot it
    // held (unless its appointment was already cancelled — that already released).
    const booking = await this.prisma.order.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: {
        branchId: true,
        status: true,
        sourceQuotationId: true,
        appointment: { select: { status: true } },
        diagnostics: {
          select: {
            isHomeVisit: true,
            phlebotomistId: true,
            collectionAt: true,
            appointmentAt: true,
          },
        },
      },
    });
    const reservation =
      booking?.appointment?.status === AppointmentStatus.CANCELLED
        ? null
        : this.homeVisitReservation(
            booking?.status,
            booking?.branchId ?? null,
            booking?.diagnostics,
          );
    const now = new Date();
    return this.prisma.withTenant(tenantId, async (tx) => {
      // Claim the order while it is STILL a draft. If it was finalized between the
      // check above and now, nothing matches and the whole delete is refused.
      const claimed = await tx.order.updateMany({
        where: { id, tenantId, status: OrderStatus.DRAFT, deletedAt: null },
        data: { deletedAt: now },
      });
      if (claimed.count !== 1) throw new OrderNotDeletableException(id);
      const where = { orderId: id, tenantId, deletedAt: null };
      await Promise.all([
        tx.orderItem.updateMany({ where, data: { deletedAt: now } }),
        tx.orderDiagnostics.updateMany({ where, data: { deletedAt: now } }),
        tx.orderOpd.updateMany({ where, data: { deletedAt: now } }),
        tx.orderRadiology.updateMany({ where, data: { deletedAt: now } }),
        tx.paymentDetails.updateMany({ where, data: { deletedAt: now } }),
        tx.homeVisitCollection.updateMany({ where, data: { deletedAt: now } }),
      ]);
      if (reservation) {
        await this.slotReservation.releaseInTx(
          tx,
          tenantId,
          reservation.branchId,
          reservation.phlebotomistId,
          reservation.at,
        );
      }
      // Deleting a DRAFT order that was saved from a quote (Convert → Save as
      // Draft) abandons the conversion: reopen the source quote so it can be
      // converted again. A finalized/cancelled order is a real business event and
      // leaves its quote CONVERTED.
      if (booking?.status === OrderStatus.DRAFT && booking.sourceQuotationId) {
        await this.reopenSourceQuotationInTx(
          tx,
          tenantId,
          booking.sourceQuotationId,
          id,
        );
      }
      return tx.order.findUniqueOrThrow({ where: { id } });
    });
  }

  /**
   * Put a CONVERTED source quote back to DRAFT (open, convertible again) once the
   * draft order made from it has been deleted — but only if no other live order
   * still points at the quote (e.g. a second conversion, or a finalized order).
   */
  private async reopenSourceQuotationInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    sourceQuotationId: string,
    deletedOrderId: string,
  ): Promise<void> {
    const otherLiveOrders = await tx.order.count({
      where: {
        tenantId,
        sourceQuotationId,
        deletedAt: null,
        id: { not: deletedOrderId },
      },
    });
    if (otherLiveOrders > 0) return;
    await tx.order.updateMany({
      where: {
        id: sourceQuotationId,
        tenantId,
        deletedAt: null,
        quotationStatus: QuotationStatus.CONVERTED,
      },
      data: { quotationStatus: QuotationStatus.DRAFT },
    });
  }

  // ── Reference validation ────────────────────────────────────────────────────

  /**
   * Assert the patient exists (active, same tenant).
   * @returns the patient's gender (`null` when not recorded), for
   *          {@link assertPregnancyAllowed}
   * @throws OrderPatientNotFoundException if it doesn't resolve
   */
  private async assertPatient(
    tenantId: string,
    patientId: string,
  ): Promise<Gender | null> {
    const patient = await this.prisma.patient.findFirst({
      where: { id: patientId, tenantId, deletedAt: null },
      select: { id: true, gender: true },
    });
    if (!patient) {
      throw new OrderPatientNotFoundException(patientId);
    }
    return patient.gender;
  }

  /**
   * An order may be flagged pregnant only when its patient is FEMALE. `false` /
   * omitted is always allowed.
   * @param isPregnant the requested `isPregnant` value from the DTO
   * @param patientId the order's patient (for the error context)
   * @param gender that patient's current gender
   * @throws OrderPregnancyRequiresFemalePatientException when `isPregnant` is
   *         `true` and the patient is not FEMALE
   */
  private assertPregnancyAllowed(
    isPregnant: boolean | undefined,
    patientId: string,
    gender: Gender | null,
  ): void {
    if (isPregnant === true && gender !== Gender.FEMALE) {
      throw new OrderPregnancyRequiresFemalePatientException(patientId, gender);
    }
  }

  /**
   * Validate every order item: exactly one of test id / panel id / direct entry,
   * and that each referenced branch lab test / panel is an active row in the
   * caller's tenant (the `direct` free-text value needs no reference check).
   * @throws InvalidOrderItemException / OrderBranchLabTestNotFoundException /
   *         OrderBranchLabPanelNotFoundException
   */
  /**
   * Lab test "Age Restriction" gate. Every restricted test among `lines` — a
   * test line's own test, and every member of a panel line — must admit the
   * patient's age on the order date (min inclusive, max covers its whole unit).
   * Returns without touching the patient when no line is restricted, so orders
   * of unrestricted tests pay nothing extra.
   * @param tenantId tenant scope
   * @param patientId the order's patient
   * @param lines the catalogue lines to check (direct lines are ignored)
   * @param orderDate the order date (DTO ISO string or stored `Date`)
   * @throws OrderTestAgeRestrictedException when the age is outside a range
   * @throws OrderPatientAgeRequiredException when the patient has no DOB/age
   */
  private async assertAgeRestrictions(
    tenantId: string,
    patientId: string,
    lines: AgeGateLine[],
    orderDate: string | Date | null | undefined,
  ): Promise<void> {
    const lookup = await this.loadAgeGateLookup(tenantId, lines);
    const restricted = restrictedTestsOf(lines, lookup);
    const first = restricted[0];
    if (!first) return;

    const patient = await this.prisma.patient.findFirst({
      where: { id: patientId, tenantId, deletedAt: null },
      select: { dateOfBirth: true, age: true, ageType: true, createdAt: true },
    });
    // The order's own day (back-dated orders age the patient on that day).
    const today = new Date();
    const onDay =
      (orderDate ? orderDayOf(orderDate) : null) ??
      new Date(
        Date.UTC(
          today.getUTCFullYear(),
          today.getUTCMonth(),
          today.getUTCDate(),
        ),
      );
    // The tenant zone is only needed to read the creation day of an age-only
    // patient (DOB implied from the age told on that day).
    const timeZone =
      patient && !patient.dateOfBirth
        ? (await this.tenantService.getLocale(tenantId)).timezone
        : null;
    const dob = patient ? exactBirthDate(patient, onDay, timeZone) : null;
    if (!dob) {
      throw new OrderPatientAgeRequiredException(
        patientId,
        first.panelName ?? first.test.testName,
      );
    }
    const violations = findAgeViolations(lines, lookup, dob, onDay);
    if (violations.length > 0) {
      const patientAge = formatAgeOn(dob, onDay) ?? 'unknown';
      throw new OrderTestAgeRestrictedException(
        ageViolationMessage(patientAge, violations),
        { patientId, patientAge, violations },
      );
    }
  }

  /**
   * Restricted branch tests behind `lines` plus each panel line's members and
   * name — what {@link assertAgeRestrictions} needs. Batched: at most three
   * queries, none when there are no catalogue lines.
   * @param tenantId tenant scope
   * @param lines the catalogue lines to check
   */
  private async loadAgeGateLookup(
    tenantId: string,
    lines: AgeGateLine[],
  ): Promise<AgeGateLookup> {
    const lookup: AgeGateLookup = {
      restricted: new Map<string, RestrictedTest>(),
      panelMembers: new Map<string, string[]>(),
      panelNames: new Map<string, string>(),
    };
    const testIds = new Set<string>();
    const panelIds = new Set<string>();
    for (const line of lines) {
      if (line.branchLabTestId) testIds.add(line.branchLabTestId);
      else if (line.branchLabPanelId) panelIds.add(line.branchLabPanelId);
    }
    if (testIds.size === 0 && panelIds.size === 0) return lookup;

    if (panelIds.size > 0) {
      const junctions = await this.prisma.branchLabPanelTest.findMany({
        where: {
          tenantId,
          branchLabPanelId: { in: [...panelIds] },
          deletedAt: null,
        },
        select: { branchLabPanelId: true, branchLabTestId: true },
        orderBy: { sortOrder: 'asc' },
      });
      for (const j of junctions) {
        const members = lookup.panelMembers.get(j.branchLabPanelId) ?? [];
        members.push(j.branchLabTestId);
        lookup.panelMembers.set(j.branchLabPanelId, members);
        testIds.add(j.branchLabTestId);
      }
    }
    if (testIds.size === 0) return lookup;

    const tests = await this.prisma.branchLabTest.findMany({
      where: {
        tenantId,
        id: { in: [...testIds] },
        deletedAt: null,
        isAgeRestricted: true,
      },
      select: {
        id: true,
        testName: true,
        isAgeRestricted: true,
        minAgeValue: true,
        minAgeUnit: true,
        maxAgeValue: true,
        maxAgeUnit: true,
      },
    });
    for (const t of tests) {
      const limit = toAgeLimit(t);
      if (limit) lookup.restricted.set(t.id, { testName: t.testName, limit });
    }
    if (lookup.restricted.size === 0 || panelIds.size === 0) return lookup;

    const panels = await this.prisma.branchLabPanel.findMany({
      where: { tenantId, id: { in: [...panelIds] } },
      select: { id: true, panelName: true },
    });
    for (const p of panels) lookup.panelNames.set(p.id, p.panelName);
    return lookup;
  }

  private async assertItems(
    tenantId: string,
    items?: OrderItemDto[],
  ): Promise<void> {
    if (!items?.length) {
      return;
    }
    const testIds: string[] = [];
    const panelIds: string[] = [];
    const radTestIds: string[] = [];
    const radPanelIds: string[] = [];
    for (const item of items) {
      const sources = [
        Boolean(item.branchLabTestId),
        Boolean(item.branchLabPanelId),
        Boolean(item.branchRadiologyTestId),
        Boolean(item.branchRadiologyPanelId),
        Boolean(item.direct),
      ].filter(Boolean).length;
      if (sources !== 1) {
        throw new InvalidOrderItemException(
          sources === 0
            ? 'none of branchLabTestId, branchLabPanelId, branchRadiologyTestId, branchRadiologyPanelId or direct was provided'
            : 'more than one of branchLabTestId, branchLabPanelId, branchRadiologyTestId, branchRadiologyPanelId or direct was provided',
        );
      }
      if (item.branchLabTestId) testIds.push(item.branchLabTestId);
      if (item.branchLabPanelId) panelIds.push(item.branchLabPanelId);
      if (item.branchRadiologyTestId)
        radTestIds.push(item.branchRadiologyTestId);
      if (item.branchRadiologyPanelId)
        radPanelIds.push(item.branchRadiologyPanelId);

      // A partial member selection is only meaningful for a panel line — a
      // test/direct line has no member tests to select from.
      if (
        item.selectedMemberBranchLabTestIds?.length &&
        !item.branchLabPanelId
      ) {
        throw new InvalidPanelMemberSelectionException(
          'selectedMemberBranchLabTestIds may only be sent on a lab panel line',
        );
      }

      // `unitPrice` is only meaningful for a free-text direct line — a
      // catalogue line's price is always resolved server-side from the
      // active pricing list, never trusted from the client, so a payload
      // that tries to set it here is rejected outright.
      if (item.unitPrice !== undefined && !item.direct) {
        throw new InvalidOrderItemException(
          'unitPrice may only be sent for a direct entry line',
        );
      }

      // discountMode/discountValue are a pair — either both present (a
      // technician actively chose a mode and typed a number) or both absent
      // (no discount, or a legacy caller only sending the computed `discount`
      // amount). A PERCENT value is additionally capped at 100 here, since the
      // DTO's own @Max is a generous ceiling shared with AMOUNT mode.
      const hasMode = item.discountMode !== undefined;
      const hasValue = item.discountValue !== undefined;
      if (hasMode !== hasValue) {
        throw new InvalidOrderItemException(
          'discountMode and discountValue must both be provided together, or both omitted',
        );
      }
      if (
        item.discountMode === DiscountMode.PERCENT &&
        (item.discountValue ?? 0) > 100
      ) {
        throw new InvalidOrderItemException(
          'discountValue cannot exceed 100 when discountMode is PERCENT',
        );
      }
    }
    await Promise.all([
      this.assertBranchLabTests(tenantId, testIds),
      this.assertBranchLabPanels(tenantId, panelIds),
      // A panel whose every member test is disabled has nothing to process and
      // must be removed from the order (runs for every panel line, not only
      // partial ones).
      this.assertPanelsHaveEnabledMembers(tenantId, panelIds),
      this.assertBranchRadiologyTests(tenantId, radTestIds),
      this.assertBranchRadiologyPanels(tenantId, radPanelIds),
    ]);
    await Promise.all(
      items
        .filter((item) => item.outsourceCenterId)
        .map((item) => this.assertOutsourceCenter(tenantId, item)),
    );
    await Promise.all(
      items
        .filter((item) => item.selectedMemberBranchLabTestIds?.length)
        .map((item) => this.assertPanelMemberSelection(tenantId, item)),
    );
  }

  /**
   * Validate a panel line's partial member selection
   * (`selectedMemberBranchLabTestIds`). Only called for a panel line that
   * carries a non-empty selection (empty/omitted = all members, nothing to
   * check). Enforces the partial-billing gate (CLAUDE.md feature decision):
   * every selected id must be a member of this panel; dropping a member requires
   * both the panel's `isAllowPartialBilling` and that member's
   * `BranchLabPanelTest.isRemovable`, capped at `maxTestsRemovable` removals; and
   * at least one member must remain. Selecting every member is always allowed.
   * @throws InvalidPanelMemberSelectionException on any violation
   */
  private async assertPanelMemberSelection(
    tenantId: string,
    item: OrderItemDto,
  ): Promise<void> {
    const panelId = item.branchLabPanelId!;
    const selected = [...new Set(item.selectedMemberBranchLabTestIds ?? [])];
    const [panel, members] = await Promise.all([
      this.prisma.branchLabPanel.findFirst({
        where: { id: panelId, tenantId, deletedAt: null },
        select: { isAllowPartialBilling: true, maxTestsRemovable: true },
      }),
      this.prisma.branchLabPanelTest.findMany({
        where: { branchLabPanelId: panelId, tenantId, deletedAt: null },
        select: { branchLabTestId: true, isRemovable: true },
      }),
    ]);
    if (!panel) {
      // assertBranchLabPanels already guards existence, but keep this defensive.
      throw new OrderBranchLabPanelNotFoundException([panelId]);
    }
    const memberById = new Map(members.map((m) => [m.branchLabTestId, m]));

    // Every selected id must be a real member of this panel.
    const foreign = selected.filter((id) => !memberById.has(id));
    if (foreign.length) {
      throw new InvalidPanelMemberSelectionException(
        'one or more selected tests are not members of this panel',
        { panelId, foreign },
      );
    }

    // Disabled members (BranchLabTest.isActive = false) are forcibly excluded
    // from processing, so they are NOT part of the selectable universe — the gates
    // below apply only to the ENABLED members. (Otherwise dropping a disabled
    // member would wrongly count as a partial-billing removal on a mixed panel.)
    const memberIds = members.map((m) => m.branchLabTestId);
    const activeIds = new Set(
      (
        await this.prisma.branchLabTest.findMany({
          where: {
            id: { in: memberIds },
            tenantId,
            deletedAt: null,
            isActive: true,
          },
          select: { id: true },
        })
      ).map((t) => t.id),
    );
    const enabled = members.filter((m) => activeIds.has(m.branchLabTestId));
    const selectedEnabled = selected.filter((id) => activeIds.has(id));

    // At least one ENABLED member must remain on the order. (An all-disabled
    // panel is already rejected by assertPanelsHaveEnabledMembers.)
    if (selectedEnabled.length === 0) {
      throw new InvalidPanelMemberSelectionException(
        'at least one active member test must be selected',
        { panelId },
      );
    }

    // Selecting every enabled member is always allowed — no removal, no gating.
    if (selectedEnabled.length === enabled.length) {
      return;
    }

    // Partial selection: a strict subset of the enabled members. Validate the
    // dropped members against the panel's partial-billing controls.
    const selectedSet = new Set(selectedEnabled);
    const removed = enabled.filter((m) => !selectedSet.has(m.branchLabTestId));
    if (!panel.isAllowPartialBilling) {
      throw new InvalidPanelMemberSelectionException(
        'this panel does not allow partial billing (all member tests must be selected)',
        { panelId },
      );
    }
    const nonRemovable = removed
      .filter((m) => !m.isRemovable)
      .map((m) => m.branchLabTestId);
    if (nonRemovable.length) {
      throw new InvalidPanelMemberSelectionException(
        'one or more deselected tests are not removable',
        { panelId, nonRemovable },
      );
    }
    // maxTestsRemovable = 0 means "no limit" (a panel that allows partial billing
    // but caps removals at 0 would be unusable), so the cap only bites when > 0.
    if (
      panel.maxTestsRemovable > 0 &&
      removed.length > panel.maxTestsRemovable
    ) {
      throw new InvalidPanelMemberSelectionException(
        'too many tests deselected for this panel',
        {
          panelId,
          removed: removed.length,
          maxTestsRemovable: panel.maxTestsRemovable,
        },
      );
    }
  }

  /**
   * Reject any lab panel on the order whose member tests are ALL disabled (every
   * member's `BranchLabTest.isActive = false`) — there's nothing that can be
   * processed, so the panel must be removed. Runs for every panel line (full or
   * partial selection). A mixed panel (≥1 enabled member) passes; its disabled
   * members are excluded from sample generation downstream
   * (`AccessionSampleService.panelConstituentTests`). A genuinely member-less
   * panel is left alone (unchanged behaviour).
   * @throws OrderPanelAllTestsDisabledException naming the offending panel
   */
  private async assertPanelsHaveEnabledMembers(
    tenantId: string,
    panelIds: string[],
  ): Promise<void> {
    const unique = [...new Set(panelIds)];
    if (unique.length === 0) {
      return;
    }
    const [panels, junctions] = await Promise.all([
      this.prisma.branchLabPanel.findMany({
        where: { id: { in: unique }, tenantId, deletedAt: null },
        select: { id: true, panelName: true },
      }),
      this.prisma.branchLabPanelTest.findMany({
        where: { branchLabPanelId: { in: unique }, tenantId, deletedAt: null },
        select: { branchLabPanelId: true, branchLabTestId: true },
      }),
    ]);
    const memberIds = [...new Set(junctions.map((j) => j.branchLabTestId))];
    const activeIds = new Set(
      memberIds.length
        ? (
            await this.prisma.branchLabTest.findMany({
              where: {
                id: { in: memberIds },
                tenantId,
                deletedAt: null,
                isActive: true,
              },
              select: { id: true },
            })
          ).map((t) => t.id)
        : [],
    );
    const hasMembers = new Set<string>();
    const hasActive = new Set<string>();
    for (const j of junctions) {
      hasMembers.add(j.branchLabPanelId);
      if (activeIds.has(j.branchLabTestId)) hasActive.add(j.branchLabPanelId);
    }
    for (const p of panels) {
      if (hasMembers.has(p.id) && !hasActive.has(p.id)) {
        throw new OrderPanelAllTestsDisabledException(p.id, p.panelName);
      }
    }
  }

  /**
   * Validate an item's chosen outsource center: must be an active center in
   * this tenant, and configured to handle this item's specific test/panel
   * (`OutsourceCenter.labTestId`/`labPanelId`, resolved through
   * `BranchLabTest.sourceLabTestId`/`BranchLabPanel.sourceLabPanelId` since
   * order items reference the branch-level catalogue snapshot, not the
   * tenant-level master row `OutsourceCenter` points to).
   * @throws OrderOutsourceCenterNotFoundException / OrderOutsourceCenterNotEligibleException
   */
  private async assertOutsourceCenter(
    tenantId: string,
    item: OrderItemDto,
  ): Promise<void> {
    const outsourceCenterId = item.outsourceCenterId!;
    const center = await this.prisma.outsourceCenter.findFirst({
      where: {
        id: outsourceCenterId,
        tenantId,
        isActive: true,
        deletedAt: null,
      },
      select: { id: true, labTestId: true, labPanelId: true },
    });
    if (!center) {
      throw new OrderOutsourceCenterNotFoundException(outsourceCenterId);
    }

    let sourceLabTestId: string | null = null;
    let sourceLabPanelId: string | null = null;
    if (item.branchLabTestId) {
      const branchLabTest = await this.prisma.branchLabTest.findFirst({
        where: { id: item.branchLabTestId, tenantId, deletedAt: null },
        select: { sourceLabTestId: true },
      });
      sourceLabTestId = branchLabTest?.sourceLabTestId ?? null;
    } else if (item.branchLabPanelId) {
      const branchLabPanel = await this.prisma.branchLabPanel.findFirst({
        where: { id: item.branchLabPanelId, tenantId, deletedAt: null },
        select: { sourceLabPanelId: true },
      });
      sourceLabPanelId = branchLabPanel?.sourceLabPanelId ?? null;
    }

    const eligible =
      (sourceLabTestId && center.labTestId === sourceLabTestId) ||
      (sourceLabPanelId && center.labPanelId === sourceLabPanelId);
    if (!eligible) {
      throw new OrderOutsourceCenterNotEligibleException(
        outsourceCenterId,
        item.branchLabTestId ?? item.branchLabPanelId ?? 'direct',
      );
    }
  }

  /**
   * Validate the order-level referral references: referral doctor + referral
   * panel, plus the internal / external referral records — all tenant-scoped.
   * Only supplied ids are checked.
   * @throws OrderReferralDoctorNotFoundException /
   *         OrderReferralPanelNotFoundException /
   *         OrderInternalReferralNotFoundException /
   *         OrderExternalReferralNotFoundException
   */
  private async assertReferrals(
    tenantId: string,
    dto: CreateOrderDto | UpdateOrderDto,
    storedPtCategoryId?: string | null,
  ): Promise<void> {
    // The Patient Category the pricing lists were resolved with. Checked when it is NEW (Create, or an
    // Update that changes it): an order whose category was deleted later can still be saved with the
    // value it already has.
    if (dto.ptCategoryId && dto.ptCategoryId !== storedPtCategoryId) {
      const category = await this.prisma.ptCategory.findFirst({
        where: { id: dto.ptCategoryId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!category) {
        throw new OrderPtCategoryNotFoundException(dto.ptCategoryId);
      }
    }
    if (dto.referredByDoctorId) {
      await this.assertReferralDoctor(tenantId, dto.referredByDoctorId);
    }
    if (dto.referralPanelId) {
      await this.assertReferralPanel(tenantId, dto.referralPanelId);
    }
    if (dto.internalReferralId) {
      await this.assertInternalReferral(tenantId, dto.internalReferralId);
    }
    if (dto.externalReferralId) {
      await this.assertExternalReferral(tenantId, dto.externalReferralId);
    }
  }

  /** @throws OrderReferralDoctorNotFoundException if the referral doctor doesn't resolve. */
  private async assertReferralDoctor(
    tenantId: string,
    referredByDoctorId: string,
  ): Promise<void> {
    const doctor = await this.prisma.referralDoctor.findFirst({
      where: { id: referredByDoctorId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!doctor) {
      throw new OrderReferralDoctorNotFoundException(referredByDoctorId);
    }
  }

  /** @throws OrderReferralPanelNotFoundException if the referral panel doesn't resolve. */
  private async assertReferralPanel(
    tenantId: string,
    referralPanelId: string,
  ): Promise<void> {
    const panel = await this.prisma.referralPanel.findFirst({
      where: { id: referralPanelId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!panel) {
      throw new OrderReferralPanelNotFoundException(referralPanelId);
    }
  }

  /** @throws OrderInternalReferralNotFoundException if it doesn't resolve. */
  private async assertInternalReferral(
    tenantId: string,
    internalReferralId: string,
  ): Promise<void> {
    const referral = await this.prisma.internalReferral.findFirst({
      where: { id: internalReferralId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!referral) {
      throw new OrderInternalReferralNotFoundException(internalReferralId);
    }
  }

  /** @throws OrderExternalReferralNotFoundException if it doesn't resolve. */
  private async assertExternalReferral(
    tenantId: string,
    externalReferralId: string,
  ): Promise<void> {
    const referral = await this.prisma.externalReferral.findFirst({
      where: { id: externalReferralId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!referral) {
      throw new OrderExternalReferralNotFoundException(externalReferralId);
    }
  }

  /**
   * Assert a person exists and is active. `Person` is platform-level (no tenant
   * filter). Reused for the radiology technician reference.
   * @throws OrderPersonNotFoundException if it doesn't resolve
   */
  private async assertPerson(field: string, personId: string): Promise<void> {
    const person = await this.prisma.person.findFirst({
      where: { id: personId, deletedAt: null, isActive: true },
      select: { id: true },
    });
    if (!person) {
      throw new OrderPersonNotFoundException(field, personId);
    }
  }

  /** @throws OrderBranchLabTestNotFoundException if any id is missing/foreign. */
  private async assertBranchLabTests(
    tenantId: string,
    ids: string[],
  ): Promise<void> {
    const unique = [...new Set(ids)];
    if (!unique.length) {
      return;
    }
    const found = await this.prisma.branchLabTest.findMany({
      where: { id: { in: unique }, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      const foundIds = new Set(found.map((r) => r.id));
      throw new OrderBranchLabTestNotFoundException(
        unique.filter((id) => !foundIds.has(id)),
      );
    }
  }

  /** @throws OrderBranchLabPanelNotFoundException if any id is missing/foreign. */
  private async assertBranchLabPanels(
    tenantId: string,
    ids: string[],
  ): Promise<void> {
    const unique = [...new Set(ids)];
    if (!unique.length) {
      return;
    }
    const found = await this.prisma.branchLabPanel.findMany({
      where: { id: { in: unique }, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      const foundIds = new Set(found.map((r) => r.id));
      throw new OrderBranchLabPanelNotFoundException(
        unique.filter((id) => !foundIds.has(id)),
      );
    }
  }

  /** @throws OrderBranchRadiologyTestNotFoundException if any id is missing/foreign. */
  private async assertBranchRadiologyTests(
    tenantId: string,
    ids: string[],
  ): Promise<void> {
    const unique = [...new Set(ids)];
    if (!unique.length) {
      return;
    }
    const found = await this.prisma.branchRadiologyTest.findMany({
      where: { id: { in: unique }, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      const foundIds = new Set(found.map((r) => r.id));
      throw new OrderBranchRadiologyTestNotFoundException(
        unique.filter((id) => !foundIds.has(id)),
      );
    }
  }

  /** @throws OrderBranchRadiologyPanelNotFoundException if any id is missing/foreign. */
  private async assertBranchRadiologyPanels(
    tenantId: string,
    ids: string[],
  ): Promise<void> {
    const unique = [...new Set(ids)];
    if (!unique.length) {
      return;
    }
    const found = await this.prisma.branchRadiologyPanel.findMany({
      where: { id: { in: unique }, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      const foundIds = new Set(found.map((r) => r.id));
      throw new OrderBranchRadiologyPanelNotFoundException(
        unique.filter((id) => !foundIds.has(id)),
      );
    }
  }

  /** Validate the diagnostics section's foreign refs. */
  private async assertDiagnostics(
    tenantId: string,
    d: OrderDiagnosticsDto,
  ): Promise<void> {
    if (d.diagnosticPanelId) {
      const panel = await this.prisma.labPanel.findFirst({
        where: { id: d.diagnosticPanelId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!panel) {
        throw new OrderDiagnosticPanelNotFoundException(d.diagnosticPanelId);
      }
    }
    if (d.phlebotomistId) {
      await this.assertPerson('phlebotomistId', d.phlebotomistId);
    }
  }

  /**
   * Validate the OPD section's consultant doctor + optional department and
   * category.
   */
  private async assertOpd(tenantId: string, opd: OrderOpdDto): Promise<void> {
    const doctor = await this.prisma.doctor.findFirst({
      where: {
        id: opd.doctorId,
        tenantId,
        deletedAt: null,
        doctorType: DoctorType.CONSULTANT,
      },
      select: { id: true },
    });
    if (!doctor) {
      throw new OrderConsultantDoctorNotFoundException(opd.doctorId);
    }
    if (opd.departmentId) {
      await this.assertDepartment(tenantId, opd.departmentId);
    }
    if (opd.categoryId) {
      await this.assertCategory(tenantId, opd.categoryId);
    }
  }

  /**
   * Validate the radiology section's radiologist (a staff `Person`) +
   * department/category refs.
   */
  private async assertRadiology(
    tenantId: string,
    r: OrderRadiologyDto,
  ): Promise<void> {
    await this.assertPerson('radiologistId', r.radiologistId);
    if (r.radiologistDepartmentId) {
      await this.assertDepartment(tenantId, r.radiologistDepartmentId);
    }
    if (r.radiologistCategoryId) {
      await this.assertCategory(tenantId, r.radiologistCategoryId);
    }
    if (r.radiologyTechnicianId) {
      await this.assertPerson('radiologyTechnicianId', r.radiologyTechnicianId);
    }
  }

  /** @throws OrderDepartmentNotFoundException if the department doesn't resolve. */
  private async assertDepartment(
    tenantId: string,
    departmentId: string,
  ): Promise<void> {
    const dept = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!dept) {
      throw new OrderDepartmentNotFoundException(departmentId);
    }
  }

  /** @throws OrderCategoryNotFoundException if the category doesn't resolve. */
  private async assertCategory(
    tenantId: string,
    categoryId: string,
  ): Promise<void> {
    const category = await this.prisma.category.findFirst({
      where: { id: categoryId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!category) {
      throw new OrderCategoryNotFoundException(categoryId);
    }
  }

  // ── Section data builders ─────────────────────────────────────────────────────

  /**
   * When an order is saved with status APPOINTMENT it must have exactly one
   * scheduled service section — a Diagnostic, OPD, or Radiology section carrying
   * an `appointmentAt`. The order's top-level `appointmentAt` + `appointmentType`
   * are derived from that section (see {@link resolveAppointment}).
   * @throws AppointmentSectionRequiredException when no section carries an
   *   appointment time
   */
  private assertAppointmentSection(
    status: OrderStatus | undefined,
    dto: {
      diagnostics?: OrderDiagnosticsDto;
      opd?: OrderOpdDto;
      radiology?: OrderRadiologyDto;
    },
  ): void {
    if (status !== OrderStatus.APPOINTMENT) {
      return;
    }
    const hasScheduledSection =
      Boolean(dto.diagnostics?.appointmentAt) ||
      Boolean(dto.opd?.appointmentAt) ||
      Boolean(dto.radiology?.appointmentAt);
    if (!hasScheduledSection) {
      throw new AppointmentSectionRequiredException();
    }
    // The time is mandatory too: a date-only value (e.g. "2026-12-05") carries no
    // time component, so reject it rather than silently booking midnight.
    const hasTime = (v?: string): boolean => !v || /[T ]\d{2}:\d{2}/.test(v);
    if (
      !hasTime(dto.diagnostics?.appointmentAt) ||
      !hasTime(dto.opd?.appointmentAt) ||
      !hasTime(dto.radiology?.appointmentAt)
    ) {
      throw new AppointmentSectionRequiredException();
    }
  }

  /**
   * Enforce everything a live (non-draft) order requires. Shared by new-order
   * creation and draft finalization so both perform identical checks. Operates
   * on the EFFECTIVE order — the incoming patch merged over the persisted draft
   * — so a draft can never be finalized while incomplete. A no-op for `DRAFT` /
   * `CANCELLED`, keeping drafts freely saveable.
   * @throws OrderRequiresItemsException / OrderHomeVisitPhlebotomistRequiredException /
   *         OrderHomeVisitSlotRequiredException
   */
  private assertFinalizedOrder(input: {
    status: OrderStatus | undefined;
    itemCount: number;
    diagnostics?: {
      isHomeVisit: boolean;
      phlebotomistId: string | null;
      collectionAt: Date | null;
    } | null;
  }): void {
    const { status } = input;
    if (
      status !== OrderStatus.ORDER &&
      status !== OrderStatus.QUOTE &&
      status !== OrderStatus.APPOINTMENT
    ) {
      return;
    }
    if (input.itemCount < 1) {
      throw new OrderRequiresItemsException();
    }
    const d = input.diagnostics;
    if (d?.isHomeVisit) {
      if (!d.phlebotomistId) {
        throw new OrderHomeVisitPhlebotomistRequiredException();
      }
      if (!d.collectionAt) {
        throw new OrderHomeVisitSlotRequiredException();
      }
    }
  }

  /**
   * The appointment type implied by whichever service section is present on the
   * payload (Diagnostic → OPD → Radiology precedence). Returns null when no
   * section is present.
   */
  private sectionAppointmentType(dto: {
    diagnostics?: OrderDiagnosticsDto;
    opd?: OrderOpdDto;
    radiology?: OrderRadiologyDto;
  }): AppointmentType | null {
    if (dto.diagnostics) return AppointmentType.DIAGNOSTIC;
    if (dto.opd) return AppointmentType.OPD;
    if (dto.radiology) return AppointmentType.RADIOLOGY;
    return null;
  }

  /**
   * Derive the order's top-level `appointmentAt` + `appointmentType` for a create.
   * For an APPOINTMENT order these come from the scheduled section (Diagnostic →
   * OPD → Radiology precedence); otherwise fall back to any explicit top-level
   * `appointmentAt` and leave the type unset.
   */
  private resolveAppointment(dto: {
    status?: OrderStatus;
    appointmentAt?: string;
    diagnostics?: OrderDiagnosticsDto;
    opd?: OrderOpdDto;
    radiology?: OrderRadiologyDto;
  }): { appointmentAt: Date | null; appointmentType: AppointmentType | null } {
    if (dto.status === OrderStatus.APPOINTMENT) {
      if (dto.diagnostics?.appointmentAt) {
        return {
          appointmentAt: new Date(dto.diagnostics.appointmentAt),
          appointmentType: AppointmentType.DIAGNOSTIC,
        };
      }
      if (dto.opd?.appointmentAt) {
        return {
          appointmentAt: new Date(dto.opd.appointmentAt),
          appointmentType: AppointmentType.OPD,
        };
      }
      if (dto.radiology?.appointmentAt) {
        return {
          appointmentAt: new Date(dto.radiology.appointmentAt),
          appointmentType: AppointmentType.RADIOLOGY,
        };
      }
    }
    return {
      appointmentAt: dto.appointmentAt ? new Date(dto.appointmentAt) : null,
      appointmentType: null,
    };
  }

  private diagnosticsData(
    d: OrderDiagnosticsDto,
    tenantId: string,
    branchId: string | null,
    orderId: string,
  ): Prisma.OrderDiagnosticsUncheckedCreateInput {
    return {
      tenantId,
      branchId,
      orderId,
      prescriptionUrl: d.prescriptionUrl ?? null,
      diagnosticPanelId: d.diagnosticPanelId ?? null,
      sampleSource: d.sampleSource ?? undefined,
      sampleCollectionCharges: d.sampleCollectionCharges ?? undefined,
      logisticsSuppliedBy: d.logisticsSuppliedBy ?? null,
      isFasting: d.isFasting ?? undefined,
      isHomeVisit: d.isHomeVisit ?? undefined,
      collectionAddress: d.collectionAddress ?? null,
      phlebotomistId: d.phlebotomistId ?? null,
      visitCharges: d.visitCharges ?? undefined,
      collectionAt: d.collectionAt ? new Date(d.collectionAt) : null,
      appointmentAt: d.appointmentAt ? new Date(d.appointmentAt) : null,
      geoLocation: d.geoLocation ?? null,
    };
  }

  /** Build the create-data for the OPD section. */
  private opdData(
    opd: OrderOpdDto,
    tenantId: string,
    branchId: string | null,
    orderId: string,
  ): Prisma.OrderOpdUncheckedCreateInput {
    return {
      tenantId,
      branchId,
      orderId,
      departmentId: opd.departmentId ?? null,
      categoryId: opd.categoryId ?? null,
      doctorId: opd.doctorId,
      consultantType: opd.consultantType ?? null,
      visitType: opd.visitType ?? null,
      consultationAt: opd.consultationAt ? new Date(opd.consultationAt) : null,
      appointmentAt: opd.appointmentAt ? new Date(opd.appointmentAt) : null,
    };
  }

  /** Build the create-data for the radiology section. */
  private radiologyData(
    r: OrderRadiologyDto,
    tenantId: string,
    branchId: string | null,
    orderId: string,
  ): Prisma.OrderRadiologyUncheckedCreateInput {
    return {
      tenantId,
      branchId,
      orderId,
      radiologistId: r.radiologistId,
      radiologistDepartmentId: r.radiologistDepartmentId ?? null,
      radiologistCategoryId: r.radiologistCategoryId ?? null,
      radiologyTechnicianId: r.radiologyTechnicianId ?? null,
      appointmentAt: r.appointmentAt ? new Date(r.appointmentAt) : null,
    };
  }

  /** Strip the identity keys that must not change on a section upsert-update. */
  private stripKeys<T extends { tenantId: string; orderId: string }>(
    data: T,
  ): Omit<T, 'tenantId' | 'orderId'> {
    const rest = { ...data };
    delete (rest as Partial<T>).tenantId;
    delete (rest as Partial<T>).orderId;
    return rest;
  }

  /** Count active items per order, keyed by order id (batched; no N+1). */
  private async countItemsByOrder(
    tenantId: string,
    ids: string[],
  ): Promise<Map<string, { total: number; collected: number }>> {
    const map = new Map<string, { total: number; collected: number }>();
    if (!ids.length) {
      return map;
    }
    // Exclude bill-only tests/panels — they're billed but never enter the lab
    // workflow, so they must not inflate the Order Console's item/collected
    // counts (or make a fully-collected order read as partially collected,
    // since a bill-only item is never collected). Direct items (no catalogue
    // ref) are unaffected.
    const excludeBillOnly = {
      NOT: {
        OR: [
          { branchLabTest: { isBillOnlyTest: true } },
          { branchLabPanel: { isBillOnlyTest: true } },
        ],
      },
    };
    const [grouped, collectedGrouped] = await Promise.all([
      this.prisma.orderItem.groupBy({
        by: ['orderId'],
        where: {
          orderId: { in: ids },
          tenantId,
          deletedAt: null,
          ...excludeBillOnly,
        },
        _count: { _all: true },
      }),
      this.prisma.orderItem.groupBy({
        by: ['orderId'],
        where: {
          orderId: { in: ids },
          tenantId,
          deletedAt: null,
          collectedAt: { not: null },
          ...excludeBillOnly,
        },
        _count: { _all: true },
      }),
    ]);
    for (const g of grouped) {
      map.set(g.orderId, { total: g._count._all, collected: 0 });
    }
    for (const g of collectedGrouped) {
      const entry = map.get(g.orderId);
      if (entry) entry.collected = g._count._all;
    }
    return map;
  }

  /**
   * Flip the source quote of a Convert-to-Order create to CONVERTED, inside the
   * create transaction. It is a compare-and-set (`updateMany` guarded on a
   * not-yet-converted status), so two requests converting the same quote at once
   * — a double submit, or the quote open in two tabs — cannot both succeed: the
   * second matches no row, throws, and its whole create (the new order) rolls back.
   */
  private async markSourceQuotationConvertedInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    sourceQuotationId: string,
    personId: string | null,
  ): Promise<void> {
    const converted = await tx.order.updateMany({
      where: {
        id: sourceQuotationId,
        tenantId,
        deletedAt: null,
        quotationStatus: {
          in: [QuotationStatus.DRAFT, QuotationStatus.EXPIRED],
        },
      },
      data: {
        quotationStatus: QuotationStatus.CONVERTED,
        updatedBy: personId,
      },
    });
    if (converted.count > 0) return;
    const alreadyConverted = await tx.order.findFirst({
      where: {
        id: sourceQuotationId,
        tenantId,
        deletedAt: null,
        quotationStatus: QuotationStatus.CONVERTED,
      },
      select: { id: true },
    });
    throw alreadyConverted
      ? new QuotationAlreadyConvertedException(sourceQuotationId)
      : new SourceQuotationInvalidException(sourceQuotationId);
  }

  /**
   * The order an earlier POST /orders with this `idempotencyKey` created,
   * composed like any create response — or null when no key was sent or none
   * matches yet. A key is only honoured as a repeat of the SAME submission: when
   * the stored order belongs to another patient or branch, or has since been
   * deleted, the request is rejected instead of being answered with an
   * unrelated order (and is never allowed to create a second one).
   * @throws OrderIdempotencyKeyConflictException on such a mismatch
   */
  private async findIdempotentReplay(
    tenantId: string,
    branchId: string | null,
    patientId: string,
    idempotencyKey: string | undefined,
  ): Promise<OrderWithRelations | null> {
    if (!idempotencyKey) return null;
    // No `deletedAt` filter: the unique index still holds deleted rows, so a
    // key that belongs to a deleted order must be reported, not reused.
    const existing = await this.prisma.order.findFirst({
      where: { tenantId, idempotencyKey },
      select: {
        id: true,
        orderCode: true,
        patientId: true,
        branchId: true,
        deletedAt: true,
      },
    });
    if (!existing) return null;
    if (
      existing.deletedAt ||
      existing.patientId !== patientId ||
      existing.branchId !== branchId
    ) {
      throw new OrderIdempotencyKeyConflictException(existing.orderCode);
    }
    return this.findById(existing.id, tenantId);
  }

  /** True when a P2002 comes from the per-tenant `idempotency_key` unique index. */
  private isIdempotencyKeyConflict(e: unknown): boolean {
    if (
      !(e instanceof Prisma.PrismaClientKnownRequestError) ||
      e.code !== 'P2002'
    ) {
      return false;
    }
    const target = e.meta?.target;
    const targets: unknown[] = Array.isArray(target) ? target : [target];
    // Postgres reports the column names (or the index name, which contains
    // them); accept the Prisma field name too in case the engine maps it.
    return targets.some(
      (t) =>
        typeof t === 'string' &&
        (t.includes('idempotency_key') || t.includes('idempotencyKey')),
    );
  }

  /**
   * Map an order-code unique-constraint violation (P2002) to a typed 409. A
   * violation on another table inside the same transaction (e.g. a payment row's
   * primary key) is NOT an order-code clash, so it is left to surface as itself
   * rather than being reported as "an order with this code already exists".
   */
  private rethrowConflict(e: unknown, sourceQuotationId?: string): void {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return;
    if (
      e.code === 'P2002' &&
      (e.meta?.modelName === undefined || e.meta.modelName === 'Order')
    ) {
      throw new OrderCodeConflictException('');
    }
    // A Convert-to-Order whose `sourceQuotationId` matches no order violates the
    // self-FK at the order insert (before the conversion flip runs) — report it
    // as the typed 422 instead of an opaque 500.
    if (
      e.code === 'P2003' &&
      sourceQuotationId &&
      e.meta?.constraint === 'orders_source_quotation_id_fkey'
    ) {
      throw new SourceQuotationInvalidException(sourceQuotationId);
    }
  }
}
