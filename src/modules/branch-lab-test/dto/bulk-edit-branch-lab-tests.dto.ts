import { DayOfWeek, SamplePriority, TatUnit } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { RichTextNote } from '../../../common/decorators/rich-text-note.decorator';

/** 24h `HH:mm` time-of-day (00:00–23:59). */
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * One per-row edit: the target branch lab test `id` plus the branch-tunable
 * fields to change for that row. Mirrors `UpdateBranchLabTestDto` exactly — only
 * the keys present are applied; identity (`testName`/`testCode`), classification,
 * and the clinical snapshot are not bulk-editable (managed via re-import/sync).
 */
export class BulkEditBranchLabTestItemDto {
  @IsUUID()
  id: string;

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

  /** Billed but never enters the lab workflow (no accession/collection/report). */
  @IsOptional()
  @IsBoolean()
  isBillOnlyTest?: boolean;

  /** When false, the test's sample is auto-accepted and skips collection. */
  @IsOptional()
  @IsBoolean()
  isSampleFlow?: boolean;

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

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'processingTimeFrom must be a 24h HH:mm time' })
  processingTimeFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'processingTimeTo must be a 24h HH:mm time' })
  processingTimeTo?: string;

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

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'approvalTimeFrom must be a 24h HH:mm time' })
  approvalTimeFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'approvalTimeTo must be a 24h HH:mm time' })
  approvalTimeTo?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'reportingTimeFrom must be a 24h HH:mm time' })
  reportingTimeFrom?: string;

  @IsOptional()
  @IsString()
  @Matches(HH_MM, { message: 'reportingTimeTo must be a 24h HH:mm time' })
  reportingTimeTo?: string;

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

  @IsOptional()
  @IsBoolean()
  isHideInOrderScreen?: boolean;

  @IsOptional()
  @IsBoolean()
  isPreferenceTest?: boolean;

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

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/**
 * Bulk edit for the branch Lab Test List: an array of per-row edits, each
 * targeting its own `id` (all scoped to the caller's tenant + active branch).
 * All-or-nothing — if any item is invalid or its `id` can't be resolved, the
 * whole request fails and nothing changes. The response reports how many rows
 * were updated.
 */
export class BulkEditBranchLabTestsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => BulkEditBranchLabTestItemDto)
  data: BulkEditBranchLabTestItemDto[];
}
