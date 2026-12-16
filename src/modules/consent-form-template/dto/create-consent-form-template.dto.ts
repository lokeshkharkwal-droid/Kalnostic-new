import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { RichTextNote } from '../../../common/decorators/rich-text-note.decorator';

/**
 * Body for `POST /consent-form-templates` (Business Admin › Templates › Consent
 * Forms). `tenantId` is never accepted from the client — it comes from the JWT.
 * `content` is the rich-text body (TinyMCE HTML) with the legacy patient
 * placeholders `{display_name}`, `{age}`, `{gender}`, `{date}`; it is cleaned
 * of anything active on the way in (`@RichTextNote`) and must show some text.
 */
export class CreateConsentFormTemplateDto {
  /** Template name shown in the patient Consent tab's picker. */
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name: string;

  /** Rich-text body with the patient placeholders. */
  @IsString()
  @RichTextNote('Consent form content', { strict: true })
  content: string;

  /** Inactive templates stay listed in Business Admin but not in the picker. */
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}
