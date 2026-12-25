import { DocumentSection } from '@prisma/client';
import { IsEnum } from 'class-validator';

/**
 * The section a document request works in. Required on every `/documents` route:
 * there is no default, so a caller that does not say which section it wants gets a
 * 400 instead of the other section's documents.
 */
export class DocumentSectionQueryDto {
  @IsEnum(DocumentSection)
  section: DocumentSection;
}
