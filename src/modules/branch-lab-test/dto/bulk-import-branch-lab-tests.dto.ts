import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * Search/classification filters for a "select all" bulk import — mirrors the
 * "Import / Sync All List" grid's "Available to Add" query. When present (and no
 * `labTestIds`), the backend re-resolves every Master Data lab test matching
 * these filters that is missing from at least one target list (union
 * availability), so a huge selection never round-trips an id array.
 */
export class BulkImportLabTestsFilterDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  department?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  subCategory?: string;
}

/**
 * "Import / Sync All List" → **Import** payload for one branch: import the chosen
 * Master Data lab tests into several pricing lists at once. Each list is topped
 * up only with the sources it is missing (create-only — existing rows are never
 * re-snapshotted), so importing into {A, B} when a test already lives in B adds
 * it to A and leaves B untouched. `branchId` is optional: omitted = the caller's
 * active branch (Branch Admin); present = an explicit branch validated against
 * the caller's tenant (Business Admin, cross-branch).
 */
export class BulkImportBranchLabTestsDto {
  /** Target branch. Omit = active branch (JWT); present = validated against tenant. */
  @IsOptional()
  @IsUUID()
  branchId?: string;

  /** Pricing lists to import into (must belong to the resolved branch). */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  listIds!: string[];

  /**
   * Explicit Master Data lab-test ids to import (from the grid's checkboxes).
   * Mutually exclusive with `filter` — when both are present, `labTestIds` wins.
   */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  labTestIds?: string[];

  /** "Select all" filter when the caller didn't enumerate ids. */
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkImportLabTestsFilterDto)
  filter?: BulkImportLabTestsFilterDto;
}
