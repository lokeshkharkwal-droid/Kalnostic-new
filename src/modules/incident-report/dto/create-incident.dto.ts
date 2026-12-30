import { Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { INCIDENT_PRIORITIES } from '../incident-report.constants';
import { AttachmentRefDto } from './attachment-ref.dto';

/**
 * Create an incident. Branch, department, category, subcategory and people are
 * ids from `GET /incident-reports/lookups`; the server fills in the names.
 * Category and subcategory are optional.
 */
export class CreateIncidentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  departmentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  categoryId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  subcategoryId?: string;

  @IsIn([...INCIDENT_PRIORITIES])
  priority!: string;

  /** Who reported it; defaults to the signed-in user when omitted. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reporterRef?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  assignedToUserId?: string;

  @IsOptional()
  @IsDateString()
  incidentAt?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  description!: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  immediateAction?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttachmentRefDto)
  attachments?: AttachmentRefDto[];
}
