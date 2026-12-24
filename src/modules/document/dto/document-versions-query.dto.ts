import { DocumentSection } from '@prisma/client';
import { IsEnum } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Query DTO for the read-only version-history endpoint: offset pagination plus
 * the required section (see `DocumentSectionQueryDto`).
 */
export class DocumentVersionsQueryDto extends PaginationQueryDto {
  @IsEnum(DocumentSection)
  section: DocumentSection;
}
