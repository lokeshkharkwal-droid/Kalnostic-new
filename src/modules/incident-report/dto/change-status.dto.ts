import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { INCIDENT_STATUSES } from '../incident-report.constants';
import { AttachmentRefDto } from './attachment-ref.dto';

/**
 * Change an incident's status. A comment is required; `reassignToUserId` is
 * required only when moving to Reassigned; the CAPA fields are required stage by
 * stage (enforced in the service). Any files uploaded for this update are sent
 * inline as url references.
 */
export class ChangeStatusDto {
  @IsIn([...INCIDENT_STATUSES])
  status!: string;

  @IsString()
  @MinLength(3, { message: 'Please add an update comment' })
  @MaxLength(5000)
  comment!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  reassignToUserId?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttachmentRefDto)
  attachments?: AttachmentRefDto[];

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  rootCause?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  correctiveAction?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  preventiveAction?: string;
}
