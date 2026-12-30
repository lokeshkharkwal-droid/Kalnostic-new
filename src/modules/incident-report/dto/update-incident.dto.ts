import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { INCIDENT_PRIORITIES } from '../incident-report.constants';

/**
 * Edit an incident's details. Nullable id fields (`departmentId` etc.) accept
 * `null` to clear the classification; omitting a field leaves it unchanged.
 * A `reason` is mandatory and written to the activity log.
 */
export class UpdateIncidentDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  branchId?: string;

  /** `null` clears the department (and its category/subcategory). */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  departmentId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  categoryId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  subcategoryId?: string | null;

  @IsOptional()
  @IsDateString()
  incidentAt?: string;

  @IsOptional()
  @IsIn([...INCIDENT_PRIORITIES])
  priority?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  immediateAction?: string | null;

  /** Why the details were changed — kept in the activity log. */
  @IsString()
  @MinLength(3, { message: 'Give a reason for editing' })
  @MaxLength(1000)
  reason!: string;
}
