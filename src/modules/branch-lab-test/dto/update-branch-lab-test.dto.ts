import { DayOfWeek, SamplePriority, TatUnit } from '@prisma/client';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { RichTextNote } from '../../../common/decorators/rich-text-note.decorator';

/** 24h `HH:mm` time-of-day (00:00–23:59). */
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Edit a branch lab test's branch-tunable fields. Identity (`testName`/`testCode`)
 * is fixed at import (it is the branch-unique key and the snapshot's link to its
 * source); classification and the clinical snapshot are managed via re-import/sync.
 * Prices are integer minor units; cross-field price ordering is enforced by the
 * CHECK constraints in prisma/rls.sql.
 */
export class UpdateBranchLabTestDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  testDisplayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  aka?: string;

  @IsOptional()
  @IsEnum(SamplePriority)
  samplePriorityType?: SamplePriority;

  @IsOptional()
  @IsBoolean()
  isEnableCms?: boolean;

  // Pricing
  /** The effective selling price for this list (minor units). */
  @IsOptional()
  @IsInt()
  @Min(0)
  listPrice?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  priceMsrp?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  priceMaximum?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  priceMinimum?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  priceOriginal?: number;

  // Franchisee prices (Walk-in and B2B) are set by the Business Admin only, so this
  // body deliberately has no field for them (the global `forbidNonWhitelisted`
  // pipe rejects them with a 400).

  @IsOptional()
  @IsInt()
  @Min(0)
  emergencyPrice?: number;

  /** Emergency Price – B2B (minor units), stored only; `emergencyPrice` (Walk-in) is the one billed. */
  @IsOptional()
  @IsInt()
  @Min(0)
  emergencyPriceB2b?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  commissionPrice?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  discountCapPct?: number;

  @IsOptional()
  @IsBoolean()
  isAllowPriceOverride?: boolean;

  @IsOptional()
  @IsBoolean()
  isAllowDiscounts?: boolean;

  /** Allow Partial Billing (stored only). */
  @IsOptional()
  @IsBoolean()
  isAllowPartialBilling?: boolean;

  // TAT
  @IsOptional()
  @IsInt()
  @Min(0)
  tatMinValue?: number;

  @IsOptional()
  @IsEnum(TatUnit)
  tatMinUnit?: TatUnit;

  @IsOptional()
  @IsInt()
  @Min(0)
  tatMaxValue?: number;

  @IsOptional()
  @IsEnum(TatUnit)
  tatMaxUnit?: TatUnit;

  // Schedule (SRS §5.1/§5.2) — days the test runs + the daily session window.
  // Feed the TAT engine's working-day filter and (future) session roll-forward.
  @IsOptional()
  @IsArray()
  @IsEnum(DayOfWeek, { each: true })
  @ArrayUnique()
  scheduleDays?: DayOfWeek[];

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'scheduleFrom must be a 24h HH:mm time' })
  scheduleFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'scheduleTo must be a 24h HH:mm time' })
  scheduleTo?: string;

  // Processing window — drives the NABL cron-managed TAT stopwatch.
  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'processingTimeFrom must be a 24h HH:mm time' })
  processingTimeFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'processingTimeTo must be a 24h HH:mm time' })
  processingTimeTo?: string;

  // Processing time (SRS §5.3)
  @IsOptional()
  @IsInt()
  @Min(0)
  procTimeMinValue?: number;

  @IsOptional()
  @IsEnum(TatUnit)
  procTimeMinUnit?: TatUnit;

  @IsOptional()
  @IsInt()
  @Min(0)
  procTimeMaxValue?: number;

  @IsOptional()
  @IsEnum(TatUnit)
  procTimeMaxUnit?: TatUnit;

  // Approval window (SRS §5.5)
  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'approvalTimeFrom must be a 24h HH:mm time' })
  approvalTimeFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'approvalTimeTo must be a 24h HH:mm time' })
  approvalTimeTo?: string;

  // Reporting window (SRS §5.4) — signatory availability
  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'reportingTimeFrom must be a 24h HH:mm time' })
  reportingTimeFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'reportingTimeTo must be a 24h HH:mm time' })
  reportingTimeTo?: string;

  // Approval duration (SRS §5.5) — expected review/approval turnaround
  @IsOptional()
  @IsInt()
  @Min(0)
  approvalDurationMinValue?: number;

  @IsOptional()
  @IsEnum(TatUnit)
  approvalDurationMinUnit?: TatUnit;

  @IsOptional()
  @IsInt()
  @Min(0)
  approvalDurationMaxValue?: number;

  @IsOptional()
  @IsEnum(TatUnit)
  approvalDurationMaxUnit?: TatUnit;

  // Flags
  @IsOptional()
  @IsBoolean()
  isHideInOrderScreen?: boolean;

  @IsOptional()
  @IsBoolean()
  isPreferenceTest?: boolean;

  /** Billed but never enters the lab workflow (no accession/collection/report). */
  @IsOptional()
  @IsBoolean()
  isBillOnlyTest?: boolean;

  /** When false, the test's sample is auto-accepted and skips collection. */
  @IsOptional()
  @IsBoolean()
  isSampleFlow?: boolean;

  // Notes
  @IsOptional()
  @IsString()
  @RichTextNote('Useful For')
  usefulFor?: string;

  @IsOptional()
  @IsString()
  @RichTextNote('Interpretation')
  interpretationOfResults?: string;

  @IsOptional()
  @IsString()
  @RichTextNote('Limitations')
  limitations?: string;

  @IsOptional()
  @IsString()
  @RichTextNote('Remarks')
  remarks?: string;

  @IsOptional()
  @IsString()
  @RichTextNote('References')
  references?: string;

  /** Enable/disable in the branch list. */
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
