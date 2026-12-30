import {
  B2bClientType,
  BillingType,
  OrderStatus,
  OrderType,
  QuotationStatus,
} from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { OrderItemDto } from './order-item.dto';
import { BillingDetailsDto } from './billing-details.dto';
import { OrderDiagnosticsDto } from './order-diagnostics.dto';
import { OrderOpdDto } from './order-opd.dto';
import { OrderRadiologyDto } from './order-radiology.dto';
import { OrderPaymentDto } from './order-payment.dto';
import { SubOrderPaidSplitDto } from './create-order.dto';

/**
 * Partial update for an order. Scalar fields (incl. `status`) are patched. When
 * `items` is provided the whole set is REPLACED (old active rows soft-deleted,
 * the new set created). When a section object is provided it is upserted (created
 * if absent, else patched). When `payments` is provided the ledger is REPLACED
 * (old rows soft-deleted, the new set created) and the order's payment status is
 * recomputed. `patientId` is not editable after creation.
 */
export class UpdateOrderDto {
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  /** Quotation lifecycle (only meaningful when `status = QUOTE`). */
  @IsOptional()
  @IsEnum(QuotationStatus)
  quotationStatus?: QuotationStatus;

  /** Quotation validity date (ISO-8601 date); used to derive EXPIRED. */
  @IsOptional()
  @IsDateString()
  quotationValidTill?: string;

  /**
   * User-facing external Order/Quote id. Only editable when the branch's
   * configured external-id format is NONE (manual entry); must stay unique
   * within the branch. Ignored when a format is configured (the id is
   * auto-generated and immutable once set).
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  externalOrderId?: string;

  @IsOptional()
  @IsDateString()
  orderDate?: string;

  @IsOptional()
  @IsEnum(OrderType)
  orderType?: OrderType;

  @IsOptional()
  @IsEnum(BillingType)
  billingType?: BillingType;

  @IsOptional()
  @IsBoolean()
  isUrgentBill?: boolean;

  /**
   * The emergency-pricing state the client priced the lab-test lines with
   * (Registration Settings → Emergency Pricing; Create Order reads it from
   * `GET /registration-settings/emergency-pricing`). Optional — the server always
   * decides and stamps `isEmergencyPricing` itself; when sent and it no longer
   * matches that decision the save is rejected with 409
   * `EMERGENCY_PRICING_CHANGED` so the operator can review the re-priced lines.
   */
  @IsOptional()
  @IsBoolean()
  emergencyPricing?: boolean;

  @IsOptional()
  @IsBoolean()
  isBillGenerated?: boolean;

  /**
   * Patient is pregnant at the time of this order; omit to leave it unchanged.
   * `true` is only allowed when the patient's gender is FEMALE — otherwise 422
   * `ORDER_PREGNANCY_REQUIRES_FEMALE`.
   */
  @IsOptional()
  @IsBoolean()
  isPregnant?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  orderNotes?: string;

  /** Order time-of-day ("HH:mm"), separate from the DATE-only `orderDate`. */
  @IsOptional()
  @IsString()
  @MaxLength(5)
  orderTime?: string;

  /** Billing-type-specific sub-form; replaced wholesale when provided. */
  @IsOptional()
  @ValidateNested()
  @Type(() => BillingDetailsDto)
  billingDetails?: BillingDetailsDto;

  @IsOptional()
  @IsDateString()
  appointmentAt?: string;

  // Referral fields: omitted = leave unchanged, a UUID = set it, `null` = CLEAR it
  // (the Update Order screen sends `null` when the user removes a referral;
  // `@IsOptional` lets `null` through validation, and Prisma writes NULL).
  @IsOptional()
  @IsUUID()
  referredByDoctorId?: string | null;

  @IsOptional()
  @IsUUID()
  referralPanelId?: string | null;

  @IsOptional()
  @IsEnum(B2bClientType)
  b2bClient?: B2bClientType | null;

  @IsOptional()
  @IsUUID()
  internalReferralId?: string | null;

  @IsOptional()
  @IsUUID()
  externalReferralId?: string | null;

  /** Pricing lists resolved for this order (§B5); items snapshot their listPrice. */
  @IsOptional()
  @IsUUID()
  branchLabTestListId?: string;

  @IsOptional()
  @IsUUID()
  branchLabPanelListId?: string;

  /**
   * The Patient Category the lists were resolved with (omitted = unchanged, a UUID =
   * set it, `null` = none). Stored so a later "Sync price" re-resolves the lists with
   * the same category the order was priced with.
   */
  @IsOptional()
  @IsUUID()
  ptCategoryId?: string | null;

  /** Radiology pricing lists resolved for this order (§B5); items snapshot listPrice. */
  @IsOptional()
  @IsUUID()
  branchRadiologyTestListId?: string;

  @IsOptional()
  @IsUUID()
  branchRadiologyPanelListId?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items?: OrderItemDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => OrderDiagnosticsDto)
  diagnostics?: OrderDiagnosticsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => OrderOpdDto)
  opd?: OrderOpdDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => OrderRadiologyDto)
  radiology?: OrderRadiologyDto;

  /** Payment ledger entries. When provided, the whole ledger is replaced and the
   *  order's payment status is recomputed from these rows. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderPaymentDto)
  payments?: OrderPaymentDto[];

  /**
   * Whole-combined-order edit. Set by the Create Order screen when it hydrated a
   * combined (diagnostic + radiology) order's BOTH sub-orders into one form (via
   * `GET /orders/:id/sub-orders`) and is now saving the whole order back. The
   * server reconciles the whole family at once: it diffs `items` PER SECTION
   * against each sub-order (so a kept line is never duplicated onto the sibling),
   * routes each line to its section's sub-order, re-prices + re-splits the
   * billing per sub-order (collected money stays on the sub-order that collected
   * it — only the delta is new), and — when a section is emptied AND carries no
   * money — collapses the order back to a standalone single-section order. Ignored
   * for a standalone order. Without it the legacy single-section / cross-section
   * edit path runs unchanged.
   */
  @IsOptional()
  @IsBoolean()
  combinedEdit?: boolean;

  /**
   * Manual per-sub-order split (rupees) for the NEW money collected in this edit
   * of a combined order. When omitted the new money is distributed across the
   * sub-orders by their remaining balance (capped). Already-collected money is
   * never moved by this field. Only honoured together with `combinedEdit`.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => SubOrderPaidSplitDto)
  subOrderPaidSplit?: SubOrderPaidSplitDto;

  /**
   * Amount collected toward the patient's outstanding previous dues on this
   * order (transient — used to enforce the branch's Previous-Dues rules when a
   * draft is finalized to `status = ORDER`; not persisted).
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  previousDuesCleared?: number;

  /**
   * Check-In action (Appointments → Create Order → Confirm). When `true` the order
   * keeps `status = APPOINTMENT` but its linked appointment is advanced to
   * CHECKED_IN and its accession samples are generated (appointments do not enter
   * accession until check-in). Transient — not persisted on the order.
   */
  @IsOptional()
  @IsBoolean()
  checkIn?: boolean;
}
