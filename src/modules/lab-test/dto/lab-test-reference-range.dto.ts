import { AgeUnit, ReferenceGender } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * A numeric reference range for a result parameter, embedded under a
 * `LabTestResultParamDto`. `tenantId`/`branchId`/`labTestId`/`paramId` are NOT
 * accepted from the client — they come from context / the parent. Cross-field
 * bounds (lower ≤ upper, critical bounds, age_from ≤ age_to) are validated in
 * `LabTestService` and enforced by CHECK constraints in prisma/rls.sql.
 */
export class LabTestReferenceRangeDto {
  @IsString()
  @IsOptional()
  @MaxLength(255)
  method?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  unit?: string;

  // NULL means this range is not scoped to any analyzer ("Default"). A real
  // id scopes it to that adapter. Validated against the tenant's LabAdapter
  // rows in LabTestService (logical ref, no DB FK).
  @IsUUID('4')
  @IsOptional()
  labAdapterId?: string;

  @IsEnum(ReferenceGender)
  @IsOptional()
  gender?: ReferenceGender;

  @IsBoolean()
  @IsOptional()
  isDefault?: boolean;

  // null = "no lower age bound" (all ages). @IsOptional skips validation for
  // null/undefined, so an unrestricted (migrated) range passes without bounds.
  @IsInt()
  @Min(0)
  @IsOptional()
  ageFrom?: number | null;

  @IsEnum(AgeUnit)
  @IsOptional()
  ageFromUnit?: AgeUnit | null;

  @IsInt()
  @Min(0)
  @IsOptional()
  ageTo?: number | null;

  @IsEnum(AgeUnit)
  @IsOptional()
  ageToUnit?: AgeUnit | null;

  @IsNumber()
  @IsOptional()
  lowerLimit?: number;

  @IsNumber()
  @IsOptional()
  upperLimit?: number;

  @IsNumber()
  @IsOptional()
  criticalMin?: number;

  @IsNumber()
  @IsOptional()
  criticalMax?: number;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  displayOfReferenceRange?: string;

  /** Free-text note for this reference range (e.g. "Desirable"). */
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  notes?: string;

  /**
   * Position of this row in the test's whole Reference Range list (the
   * Master Data editor's drag-to-reorder order, which spans every parameter).
   * Optional: a client that omits it leaves a kept row's order unchanged and
   * gives a new row 0 (ordered by creation).
   */
  @IsInt()
  @Min(0)
  @IsOptional()
  sortOrder?: number;
}
