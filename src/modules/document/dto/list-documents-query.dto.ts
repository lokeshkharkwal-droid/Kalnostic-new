import { DocumentSection, DocumentStatus, DocumentType } from '@prisma/client';
import {
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Query DTO for listing documents — offset pagination, the required section and
 * optional filters, all applied within the caller's scope (`documentScope`).
 * `search` matches the `documentNumber` or `title` (case-insensitive).
 */
export class ListDocumentsQueryDto extends PaginationQueryDto {
  /** Whose documents to list (see `DocumentSectionQueryDto`). */
  @IsEnum(DocumentSection)
  section: DocumentSection;

  /** Case-insensitive match against the document number or title. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsEnum(DocumentStatus)
  @IsOptional()
  status?: DocumentStatus;

  @IsEnum(DocumentType)
  @IsOptional()
  documentType?: DocumentType;

  @IsUUID()
  @IsOptional()
  categoryId?: string;

  @IsUUID()
  @IsOptional()
  departmentId?: string;
}
