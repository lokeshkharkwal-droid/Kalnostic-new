import { Transform } from 'class-transformer';
import { IsOptional, IsUUID } from 'class-validator';
import { lowerCaseId } from '../utils/query-input.util';

/**
 * Query string of the lab-order detail and report PDF routes: which business the
 * order belongs to (taken from the list row). Optional so a call without it still
 * means "the business of the session"; it is always checked against the businesses
 * the person is enrolled in, so another person's business gives a plain 404.
 */
export class PatientBusinessQueryDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  tenantId?: string;
}
