import { LabMetaCodeType } from '@prisma/client';
import { IsEnum, IsOptional } from 'class-validator';

/**
 * Query params for listing lab-test metadata dictionary entries. `type` optionally
 * restricts the result to a single dictionary group.
 */
export class ListLabMetaCodeQueryDto {
  /** Restrict to one dictionary group (e.g. `METHOD`, `RESULT_UNIT`). */
  @IsEnum(LabMetaCodeType)
  @IsOptional()
  type?: LabMetaCodeType;
}
