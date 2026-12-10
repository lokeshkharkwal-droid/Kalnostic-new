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
 * Search/classification filters for a "select all" bulk panel import — mirrors
 * the "Import / Sync All List" panel grid's "Available to Add" query. Panels have
 * no sub-category.
 */
export class BulkImportLabPanelsFilterDto {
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
}

/**
 * "Import / Sync All List" → **Import** payload for one branch's lab panels.
 * Mirrors {@link BulkImportBranchLabTestsDto}: imports chosen Master Data panels
 * into several lists at once, create-only per list.
 */
export class BulkImportBranchLabPanelsDto {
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

  /** Explicit Master Data lab-panel ids to import. Wins over `filter`. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  labPanelIds?: string[];

  /** "Select all" filter when the caller didn't enumerate ids. */
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkImportLabPanelsFilterDto)
  filter?: BulkImportLabPanelsFilterDto;
}
