import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { ToBoolean } from '../../../common/decorators/to-boolean.decorator';

/**
 * Query for `GET /consent-form-templates`: shared pagination plus a
 * case-insensitive `search` on the name and an optional `isActive` filter (the
 * patient Consent tab's picker sends `isActive=true`).
 */
export class ListConsentFormTemplateDto extends PaginationQueryDto {
  /** Case-insensitive match against the template name. */
  @IsString()
  @IsOptional()
  @MaxLength(255)
  search?: string;

  /** Only active (`true`) or only inactive (`false`) templates. */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  isActive?: boolean;
}
