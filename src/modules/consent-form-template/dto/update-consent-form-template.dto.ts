import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { RichTextNote } from '../../../common/decorators/rich-text-note.decorator';

/**
 * Partial update of a consent form template (all fields optional; rules mirror
 * `CreateConsentFormTemplateDto`). `tenantId` is never updatable.
 */
export class UpdateConsentFormTemplateDto {
  @IsString()
  @IsOptional()
  @MinLength(1)
  @MaxLength(255)
  name?: string;

  @IsString()
  @IsOptional()
  @RichTextNote('Consent form content', { strict: true })
  content?: string;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}
