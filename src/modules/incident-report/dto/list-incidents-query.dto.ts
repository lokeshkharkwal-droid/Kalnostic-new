import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  INCIDENT_PRIORITIES,
  INCIDENT_STATUSES,
  MAX_LIST_PAGE_SIZE,
} from '../incident-report.constants';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Query DTO for `GET /incident-reports`. The screens load the whole register
 * once (large `limit`, `group=all`) and filter on-screen, but every server-side
 * filter is supported too for direct API use and future tightening.
 */
export class ListIncidentsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_LIST_PAGE_SIZE)
  limit?: number;

  /** Free-text search across ref/title/description/department/category/person. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  query?: string;

  /** Status grouping: all | open | active | done. */
  @IsOptional()
  @IsIn(['all', 'open', 'active', 'done'])
  group?: 'all' | 'open' | 'active' | 'done';

  @IsOptional()
  @IsIn([...INCIDENT_STATUSES])
  status?: string;

  @IsOptional()
  @IsIn([...INCIDENT_PRIORITIES])
  priority?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  branch?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  department?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  subcategory?: string;

  /** Filter by the assigned person's id. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  assignedToUserId?: string;

  /** Person id or name who reported the incident. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reportedBy?: string;

  /** Person id or name who resolved the incident. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  resolvedBy?: string;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  resolvedFrom?: string;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  resolvedTo?: string;
}
