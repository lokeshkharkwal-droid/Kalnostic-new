import {
  AppointmentStatus,
  BillStatus,
  BillingType,
  LabReportStatus,
  OrderDateType,
  OrderStatus,
  OrderType,
  PaymentMode,
  PaymentStatus,
  QuotationStatus,
} from '@prisma/client';
import { Transform, TransformFnParams } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { ToBoolean } from '../../../common/decorators/to-boolean.decorator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Whitelisted server-side sort columns for the order list. Each maps to a Prisma
 * `orderBy` in `OrderService.buildOrderListOrderBy` — either a stored column, a
 * to-one relation name, or one of the denormalized billing-rollup columns. Any
 * value outside this set is rejected by the DTO (`@IsIn`), so an attacker can't
 * sort by an arbitrary/relation-free field.
 */
export const ORDER_SORT_KEYS = [
  'orderDate',
  'createdAt',
  'checkedInAt',
  'appointmentAt',
  // Linked appointment record's creation time (Appointments list).
  'appointmentCreatedAt',
  'orderCode',
  'billId',
  'externalOrderId',
  'status',
  'paymentStatus',
  'billStatus',
  'refundStatus',
  'patientName',
  'referralPanel',
  'referredBy',
  'grossAmount',
  'discountAmount',
  'netAmount',
  'paidAmount',
  'balanceAmount',
  'refundedAmount',
] as const;

/** A valid `sortBy` value for the order list (member of {@link ORDER_SORT_KEYS}). */
export type OrderSortKey = (typeof ORDER_SORT_KEYS)[number];

/**
 * Query parameters for the order listing endpoint. Extends the shared pagination
 * DTO. `search` matches `orderCode` (case-insensitive). `dateFrom`/`dateTo`
 * filter `orderDate` inclusively. `patientName`/`patientMobile` are relation
 * filters against the linked patient. `quotationStatus` filters quotes
 * (`DRAFT`/`CONVERTED`/`EXPIRED`); `EXPIRED` is derived from `quotationValidTill`
 * at query time (an open DRAFT past its validity counts as expired, and is
 * excluded from `DRAFT`). All filters optional.
 */
export class ListOrdersDto extends PaginationQueryDto {
  /** Free-text match against `orderCode` (case-insensitive). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /** Dedicated Quote ID match (`orderCode`, case-insensitive). Overrides `search`. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  quoteId?: string;

  /** Case-insensitive match on the patient's first/middle/last name. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  patientName?: string;

  /** Case-insensitive match on the patient's mobile. */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  patientMobile?: string;

  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  /**
   * Multi-status filter (comma-separated in the query string, e.g.
   * `ORDER,APPOINTMENT,CANCELLED`). When present it takes precedence over the
   * single `status`. The Billing reports use it to scope to real bills (every
   * status except DRAFT/QUOTE) so the metric cards match the detailed list.
   */
  @IsOptional()
  @Transform(({ value }: TransformFnParams): OrderStatus[] | undefined => {
    if (typeof value === 'string') {
      return value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as OrderStatus[];
    }
    return value as OrderStatus[] | undefined;
  })
  @IsEnum(OrderStatus, { each: true })
  statuses?: OrderStatus[];

  /**
   * Lifecycle status of the linked appointment (the appointments list filter).
   * Matches the `Appointment.status` on orders saved with `status = APPOINTMENT`.
   */
  @IsOptional()
  @IsEnum(AppointmentStatus)
  appointmentStatus?: AppointmentStatus;

  /**
   * `true` hides appointment-only orders on which nothing has actually been
   * collected — i.e. excludes rows where `status = APPOINTMENT` AND the payment
   * ledger has no `PAYMENT` entry with a positive amount (paid total = 0). This
   * is keyed on the ledger, NOT on `paymentStatus`, because an appointment saved
   * without generating a bill is forced to `paymentStatus = PAID` while ₹0 was
   * collected. The Billing screen sets this so a freshly-created, unpaid
   * appointment does not surface as a bill until the patient has paid something
   * (> 0). Any appointment with a payment, and every non-appointment order, is
   * unaffected.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  hideUnpaidAppointments?: boolean;

  /**
   * `true` additionally surfaces appointment orders that have been **checked in**
   * (linked `Appointment.status` ∈ CHECKED_IN / IN_PROGRESS / COMPLETED) alongside
   * whatever `statuses` the caller asked for. The Order Console sends this so a
   * checked-in appointment (which stays `status = APPOINTMENT`) appears next to
   * real orders without pulling in not-yet-checked-in appointments. When set, the
   * `statuses` filter is widened by OR-ing in checked-in appointments rather than
   * being applied as a hard `status IN (...)`.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  includeCheckedInAppointments?: boolean;

  /** Quotation lifecycle filter (EXPIRED derived from `quotationValidTill`). */
  @IsOptional()
  @IsEnum(QuotationStatus)
  quotationStatus?: QuotationStatus;

  /**
   * Multi-value quotation lifecycle filter (comma-separated, e.g.
   * `DRAFT,EXPIRED`). Powers the Quotations screen's Draft / Converted / Expired
   * status checkboxes server-side (an order matches when its effective quotation
   * status is any of the selected values). Ignored when the single-value
   * `quotationStatus` is also supplied (that takes precedence). `EXPIRED` uses the
   * same runtime validity-window derivation as `quotationStatus=EXPIRED`.
   */
  @IsOptional()
  @Transform(({ value }: TransformFnParams): QuotationStatus[] | undefined => {
    if (typeof value === 'string') {
      return value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as QuotationStatus[];
    }
    return value as QuotationStatus[] | undefined;
  })
  @IsEnum(QuotationStatus, { each: true })
  quotationStatuses?: QuotationStatus[];

  /**
   * `true` scopes the list to quotation-origin records (any non-null
   * `quotationStatus`), regardless of the order's top-level `status`. This keeps
   * converted quotes — which become `status = ORDER` with
   * `quotationStatus = CONVERTED` — visible on the Quotations screen. A specific
   * `quotationStatus` filter, when supplied, takes precedence over this flag.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isQuotation?: boolean;

  /**
   * Payment status filter, matched against the order's stored `paymentStatus`
   * (`NOT_PAID` | `PARTIALLY_PAID` | `PAID`), which is derived from the payment
   * ledger and kept in sync on every payment write.
   */
  @IsOptional()
  @IsEnum(PaymentStatus)
  paymentStatus?: PaymentStatus;

  /**
   * Billing Status filter, matched against the order's stored `billStatus` — the
   * same value the Billings list renders in its Status column, so a filtered
   * row always shows the status that was filtered for (a CANCELLED order is
   * never returned for `PAID`).
   */
  @IsOptional()
  @IsEnum(BillStatus)
  billStatus?: BillStatus;

  /**
   * Payment-mode filter — matches orders with a collected payment
   * (`entryType = PAYMENT`) made via this mode (`CASH` | `CARD` | `UPI` |
   * `WALLET` | `CREDIT` | `BANK_TRANSFER`). Powers the Billing report's Payment
   * Mode filter, using the mode selected when the order was created.
   */
  @IsOptional()
  @IsEnum(PaymentMode)
  paymentMode?: PaymentMode;

  /** Referring doctor filter (FK). */
  @IsOptional()
  @IsUUID()
  referredByDoctorId?: string;

  /** Referral (B2B) panel filter (FK). */
  @IsOptional()
  @IsUUID()
  referralPanelId?: string;

  /**
   * B2B filter — `true` returns only orders that have a referral panel set
   * (`referralPanelId` not null); `false` returns only orders with no referral
   * panel. Presence of a referral panel is what makes an order B2B.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isB2b?: boolean;

  /** Internal referral filter (FK). */
  @IsOptional()
  @IsUUID()
  internalReferralId?: string;

  /** External referral filter (FK). */
  @IsOptional()
  @IsUUID()
  externalReferralId?: string;

  @IsOptional()
  @IsEnum(OrderType)
  orderType?: OrderType;

  @IsOptional()
  @IsEnum(BillingType)
  billingType?: BillingType;

  @IsOptional()
  @IsUUID()
  patientId?: string;

  /**
   * Filters by the order's creator (`Order.createdBy`, a `Person.id`). The
   * Billing "User" filter and the user-wise summary group on this field.
   */
  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsUUID()
  branchId?: string;

  /**
   * Multi-branch filter (comma-separated branch ids, e.g. `id1,id2`). When
   * present it scopes the list to exactly these branches (combined) and takes
   * precedence over the single `branchId` and the active-branch default. Each id
   * is still AND-scoped to the caller's tenant (+ RLS), so a foreign/invalid
   * branch simply matches no rows — it can only ever narrow within the tenant.
   * Powers the Finance reports' branch multi-select.
   */
  @IsOptional()
  @Transform(({ value }: TransformFnParams): string[] | undefined => {
    if (typeof value === 'string') {
      return value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return value as string[] | undefined;
  })
  @IsUUID('all', { each: true })
  branchIds?: string[];

  /** `isBillGenerated` filter (query strings `'true'`/`'false'` are coerced). */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isBillGenerated?: boolean;

  /**
   * Order-date classification filter (`CURRENT` | `BACKTRACKED` |
   * `ADVANCE_DATED`), matched against the order's stored `orderDateType`. Lets
   * the reports scope to back-dated / advance-dated orders.
   */
  @IsOptional()
  @IsEnum(OrderDateType)
  orderDateType?: OrderDateType;

  /** Inclusive lower bound on `orderDate` (ISO-8601 date); on a Collection report, on the payment date. */
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  /** Inclusive upper bound on `orderDate` (ISO-8601 date); on a Collection report, on the payment date. */
  @IsOptional()
  @IsDateString()
  dateTo?: string;

  /**
   * Inclusive lower bound on `appointmentAt` (ISO-8601 date). Used by the
   * Appointments screen so its date filter matches the appointment date shown in
   * the list, not the order-creation date.
   */
  @IsOptional()
  @IsDateString()
  appointmentDateFrom?: string;

  /** Inclusive upper bound on `appointmentAt` (ISO-8601 date; whole day covered). */
  @IsOptional()
  @IsDateString()
  appointmentDateTo?: string;

  /**
   * Scope to orders carrying a given section. The order console tabs use this
   * (`DIAGNOSTICS`); an order matches when the corresponding section row exists.
   */
  @IsOptional()
  @IsIn(['DIAGNOSTICS', 'OPD', 'RADIOLOGY'])
  section?: 'DIAGNOSTICS' | 'OPD' | 'RADIOLOGY';

  /**
   * Department filter — matches orders with an item whose test/panel carries
   * this (logical) `departmentId`.
   */
  @IsOptional()
  @IsUUID()
  departmentId?: string;

  /**
   * `true` scopes the list to the caller's assigned departments (Order Console):
   * an order is returned only when it has at least one item whose test/panel
   * department is unassigned (NULL → visible to everyone) OR one of the caller's
   * departments. A user with no department assignment is unrestricted (sees all
   * orders). Opt-in per request so other `GET /orders` consumers (Billing,
   * Quotations, patient history) are never department-filtered. The scope is
   * resolved server-side from the JWT `person_id`, never from the client.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  scopeByDepartment?: boolean;

  /**
   * `true` adds `noteCounts` (`{ ORDER, SAMPLE, TECH }`) to every row: how many
   * notes `GET /orders/:id/notes` lists for that category (Order Overview notes,
   * Technician Reporting notes, and - for SAMPLE - accession sample notes).
   * Drives the Order Console's notes icons. Opt-in so other `GET /orders`
   * consumers (Billing, Quotations, patient history) pay for no extra queries.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  includeNoteCounts?: boolean;

  /**
   * Category filter — matches orders with an item whose test/panel carries this
   * (logical) `categoryId`.
   */
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  /**
   * Sub-category filter — matches orders with an item whose lab test carries this
   * (logical) `subCategoryId`. (Only lab tests carry a sub-category; panels do not.)
   */
  @IsOptional()
  @IsUUID()
  subCategoryId?: string;

  /** Lab-test filter — matches orders with an item for this branch lab test. */
  @IsOptional()
  @IsUUID()
  branchLabTestId?: string;

  /** Lab-panel filter — matches orders with an item for this branch lab panel. */
  @IsOptional()
  @IsUUID()
  branchLabPanelId?: string;

  /**
   * Sample collection status, derived across the order's items from
   * `collectedAt`: `PENDING` (none collected), `COLLECTED` (all collected),
   * `PARTIAL` (some collected).
   */
  @IsOptional()
  @IsIn(['PENDING', 'PARTIAL', 'COLLECTED'])
  sampleStatus?: 'PENDING' | 'PARTIAL' | 'COLLECTED';

  /**
   * Order-level reporting progress, derived per-test from each item's LabReport
   * (Order Console "Order Status"): `PENDING` (no test reported), `COMPLETED`
   * (all reported, not all approved), `APPROVED` (all approved, not all
   * published), `PUBLISHED` (all published), `PARTIALLY_COMPLETED` (some but
   * not all reported).
   */
  @IsOptional()
  @IsIn([
    'PENDING',
    'PARTIALLY_COMPLETED',
    'COMPLETED',
    'APPROVED',
    'PUBLISHED',
  ])
  reportStatus?:
    | 'PENDING'
    | 'PARTIALLY_COMPLETED'
    | 'COMPLETED'
    | 'APPROVED'
    | 'PUBLISHED';

  /**
   * Per-report status (Order Console "Report Status"): matches orders with at
   * least one live lab report currently in this status — the same reports the
   * row's `reportStatusCounts` counts. Independent of the order-level
   * `reportStatus` above; the two AND together.
   */
  @IsOptional()
  @IsEnum(LabReportStatus)
  labReportStatus?: LabReportStatus;

  /** Home-visit filter (`OrderDiagnostics.isHomeVisit`). */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isHomeVisit?: boolean;

  /**
   * Outsource filter — maps to the diagnostics sample source
   * (`true` → `SUPPLIED`, `false` → `IN_HOUSE`).
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isOutsource?: boolean;

  /** Urgent filter (`Order.isUrgentBill`). */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isUrgent?: boolean;

  /**
   * Server-side sort column (whitelisted — see {@link ORDER_SORT_KEYS}). Covers
   * the stored/relational columns (date, codes, lifecycle + bill/payment status,
   * patient/panel/doctor names) and the denormalized billing rollups (gross /
   * discount / net / paid / balance / refunded). Defaults to newest-first
   * (`createdAt desc`) when omitted. Every list that renders these columns sends
   * this so sorting happens in the database, never client-side on one page.
   */
  @IsOptional()
  @IsIn([...ORDER_SORT_KEYS])
  sortBy?: OrderSortKey;

  /** Sort direction for {@link sortBy} (`asc` | `desc`, default `desc`). */
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc';

  /**
   * `true` groups combined orders in the UNSCOPED list: a combined order is shown
   * as a SINGLE aggregated PARENT row (its CHILD sub-orders are hidden) instead of
   * two separate sub-order rows. The Billings "All" tab sets this. Ignored when a
   * `section` filter is active (the department tabs keep showing the individual
   * sub-orders) and never applied to the summary cards / Finance reports (which
   * aggregate over the real ledger rows).
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  groupCombined?: boolean;
}
