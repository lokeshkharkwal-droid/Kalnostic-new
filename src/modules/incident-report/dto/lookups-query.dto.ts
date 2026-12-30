import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Query for `GET /incident-reports/lookups` — an optional branch to scope lists. */
export class LookupsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  branchId?: string;
}
