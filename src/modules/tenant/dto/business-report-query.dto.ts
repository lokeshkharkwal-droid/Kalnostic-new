import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** Query params for the SiteAdmin business usage report. */
export class BusinessReportQueryDto {
  /** How many trailing months to include in the month-wise tables (default 12). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(24)
  months?: number;
}
