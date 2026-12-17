import { Type } from 'class-transformer';
import {
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { RawString } from '../../../common/decorators/raw-string.decorator';
import { UpsertResultValuesDto } from './upsert-result-values.dto';

/** Postgres text cannot store a NUL character; without this check it fails as a 500. */
// eslint-disable-next-line no-control-regex -- matching the NUL character is the whole point
const NO_NUL = /^[^\u0000]*$/;

/** The text of one parameter's Note or Overall Result after the correction. An empty text clears it. */
export class ParameterTextItemDto {
  @IsUUID()
  resultParamId: string;

  @RawString()
  @IsString()
  @MaxLength(20000)
  @Matches(NO_NUL, {
    message: 'content must not contain a NUL (null) character',
  })
  content: string;
}

/**
 * Body for `POST /lab-reports/:id/update-results` (CR-04 v4.0 "Update Results"): corrects a Provisionally Approved
 * report in place, with no new version. It carries what the Test Entry window holds: the values (each with its
 * Default / Highlight / Not Highlight choice, exactly as `PATCH /lab-reports/:id/results`), and the parameter Notes
 * and Overall Results that print with them. `tenantId` and `branchId` are never in a body.
 */
export class UpdateProvisionalResultsDto extends UpsertResultValuesDto {
  /** Parameter Notes to set (only the ones that changed need to be sent). */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ParameterTextItemDto)
  parameterNotes?: ParameterTextItemDto[];

  /** Overall Results to set (only the ones that changed need to be sent). */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ParameterTextItemDto)
  overallResults?: ParameterTextItemDto[];
}
