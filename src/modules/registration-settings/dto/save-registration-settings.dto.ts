import {
  ExternalIdFormat,
  PaymentMode,
  RepeatIntervalUnit,
} from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { RawBoolean } from '../../../common/decorators/raw-boolean.decorator';

/**
 * The field may be left out (it keeps its saved value), but an explicit `null` is
 * validated and refused: every setting column is required, so `@IsOptional()`, which
 * also skips `null`, let it through to a 500.
 */
const MayBeLeftOut = () =>
  ValidateIf((_dto: object, value: unknown) => value !== undefined);

/**
 * Save/upsert payload for the active branch's Registration settings. All
 * fields are optional so the frontend can patch a single card or submit the
 * whole form. Field names mirror the LIMS Settings doc's `<Heading>_<Setting>`
 * layout 1:1. ID-generation config (Order/Quotation/Appointment/Patient-UMID)
 * is saved separately via `SaveRegistrationIdSequenceDto`.
 */
export class SaveRegistrationSettingsDto {
  // ── General ──
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  General_AllowAddPatientPhoto?: boolean;
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  General_ViewMedicalHistory?: boolean;
  @MayBeLeftOut() @RawBoolean() @IsBoolean() General_ViewPastOrders?: boolean;
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  General_AllowEditingOrderDate?: boolean;
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  General_AllowEditingPaymentDate?: boolean;
  @MayBeLeftOut() @IsEnum(PaymentMode) General_DefaultPaymentMode?: PaymentMode;

  // ── Order ID Configuration ──
  @MayBeLeftOut()
  @IsEnum(ExternalIdFormat)
  OrderIdConfiguration_AutoIncrementExternalOrderIdFormat?: ExternalIdFormat;

  // ── Quotation (non-ID fields) ──
  @MayBeLeftOut()
  @IsInt()
  @Min(1)
  @Max(3650)
  Quotation_QuotationValidityValue?: number;

  @MayBeLeftOut()
  @IsEnum(ExternalIdFormat)
  Quotation_AutoIncrementExternalQuoteIdFormat?: ExternalIdFormat;

  @MayBeLeftOut()
  @IsEnum(RepeatIntervalUnit)
  Quotation_QuotationValidityUnit?: RepeatIntervalUnit;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  Quotation_AllowDuplicationOfExpiredQuotation?: boolean;

  // ── Charges & Deductions ──
  @MayBeLeftOut()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ChargesAndDeductions_VisitChargesAmount?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_VisitChargesEditable?: boolean;

  @MayBeLeftOut()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ChargesAndDeductions_SampleCollectionChargesAmount?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_SampleCollectionChargesEditable?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowWalletDeduction?: boolean;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MaximumWalletDeductionPercent?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowLoyaltyDeduction?: boolean;

  @MayBeLeftOut()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  ChargesAndDeductions_MaximumLoyaltyPointsEquivalentAmount?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowClearPreviousDues?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowOrderWithoutClearingPreviousDues?: boolean;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MinimumPreviousDuesPercentToClear?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowPartialBilling?: boolean;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MinimumPercentOfNetAmountToProceed?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_TdsApplicable?: boolean;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MinimumTdsPercent?: number;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MaximumTdsPercent?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowDiscounts?: boolean;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MinimumDiscountPercent?: number;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MaximumDiscountPercent?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowLineItemDiscount?: boolean;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MinimumLineItemDiscountPercent?: number;

  @MayBeLeftOut()
  @IsInt()
  @Min(0)
  @Max(100)
  ChargesAndDeductions_MaximumLineItemDiscountPercent?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowPartialBillingOfDiscountedOrder?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowOrderDiscountOnly?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowLineDiscountOnly?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ChargesAndDeductions_AllowBothOrderAndLineDiscount?: boolean;

  // ── Cancellation & Refund ──
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  CancellationAndRefund_AllowOrderCancellation?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  CancellationAndRefund_AllowPartialCancellation?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  CancellationAndRefund_AllowRefund?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  CancellationAndRefund_AllowPartialRefund?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  CancellationAndRefund_CancellationChargesApplicable?: boolean;

  @MayBeLeftOut()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  CancellationAndRefund_CancellationChargesAmount?: number;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  CancellationAndRefund_RefundChargesApplicable?: boolean;

  @MayBeLeftOut()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  CancellationAndRefund_RefundChargesAmount?: number;

  // ── Referral & Staff Permissions ──
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddReferral?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddReferralPanel?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddInternalReferralUser?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddExternalReferralUser?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddDoctorName?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddRadiologistName?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddRadiologyTechnicianName?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  ReferralAndStaffPermissions_AllowAddPhlebotomistName?: boolean;

  // ── Billing Menu ──
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  BillingMenu_AllowCollectionOfAmountByOtherUser?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  BillingMenu_AllowCancellationByOtherUser?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  BillingMenu_AllowBillCopyPrintForPaidBillingsOnly?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  BillingMenu_AllowOtherUserToEditQuotation?: boolean;

  // ── Appointment ──
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  Appointment_AllowCheckInForPaidAppointmentsOnly?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  Appointment_AllowProgressOfUnpaidAndPartialPaidAppointments?: boolean;

  @MayBeLeftOut()
  @IsEnum(ExternalIdFormat)
  Appointment_AutoIncrementExternalAppointmentIdFormat?: ExternalIdFormat;

  // ── Patients / UMID ──
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  Patients_AllowMergingTwoPatients?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  Patients_AllowB2bPatientWithoutMobile?: boolean;

  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  Patients_IsMobileMandatory?: boolean;

  @MayBeLeftOut()
  @IsEnum(ExternalIdFormat)
  Patients_AutoIncrementExternalPatientIdFormat?: ExternalIdFormat;

  // ── Emergency Pricing ── (independent toggles; see EmergencyPricingService)
  /** Emergency-price orders created outside the branch's operating hours. */
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  EmergencyPricing_ApplyEmergencyPricesInNonOperatingHours?: boolean;

  /** Emergency-price every order, at any time of day. */
  @MayBeLeftOut()
  @RawBoolean()
  @IsBoolean()
  EmergencyPricing_OverrideEmergencyPrices?: boolean;
}
