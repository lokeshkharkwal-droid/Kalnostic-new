import { IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Query DTO for `GET /patient-wallets` — the registered-wallets register for the
 * tenant. `page`/`limit` come from the shared pagination DTO; `search` matches a
 * patient's name or mobile.
 */
export class ListWalletsQueryDto extends PaginationQueryDto {
  /** Free-text search across the patient's name and mobile. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;
}
