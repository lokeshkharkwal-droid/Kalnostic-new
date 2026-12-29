import { SettlementPartyType, SettlementStatus } from '@prisma/client';
import {
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { Transform, TransformFnParams } from 'class-transformer';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Query parameters for the settlement listing endpoint. Extends the shared
 * pagination DTO. `search` matches settlement number / party name / party mobile
 * (case-insensitive). `dateFrom`/`dateTo` filter `settlementDate` inclusively. All
 * filters optional; reads are always scoped to the caller's tenant + active branch.
 */
export class ListSettlementsDto extends PaginationQueryDto {
  /** Case-insensitive match on settlement number / party name / party mobile. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  /** Restrict to a specific branch (verified against the caller's tenant). */
  @IsOptional()
  @IsUUID()
  branchId?: string;

  /**
   * Multi-branch filter (comma-separated branch ids). Scopes to exactly these
   * branches (combined) and takes precedence over `branchId` and the active-branch
   * default. Each is AND-scoped to the tenant. Empty = the active branch.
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

  /** Inclusive lower bound on `settlementDate` (ISO date/time). */
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  /** Inclusive upper bound on `settlementDate` (ISO date/time). */
  @IsOptional()
  @IsDateString()
  dateTo?: string;

  /** Filter by settlement party type. */
  @IsOptional()
  @IsEnum(SettlementPartyType)
  settlementType?: SettlementPartyType;

  /** Filter by a specific party id (Partner filter — dependent on type). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  partyId?: string;

  /** Filter by settlement status. */
  @IsOptional()
  @IsEnum(SettlementStatus)
  status?: SettlementStatus;
}
