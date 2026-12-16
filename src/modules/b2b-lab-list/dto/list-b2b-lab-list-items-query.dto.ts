import { IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Query for the rows of one assigned list (tests of a Lab Test List, or panels
 * of a Lab Panel List): pagination + an optional case-insensitive `search` on
 * name/code.
 */
export class ListB2bLabListItemsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;
}
