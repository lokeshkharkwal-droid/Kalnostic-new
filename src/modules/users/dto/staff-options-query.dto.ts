import { IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/** Query for `GET /users/staff/options` (always paginated). */
export class StaffOptionsQueryDto extends PaginationQueryDto {
  /** Case-insensitive match on the name or the user code. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  /** Only staff assigned to this branch. */
  @IsOptional()
  @IsString()
  branchId?: string;
}
