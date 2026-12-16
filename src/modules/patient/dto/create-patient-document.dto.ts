import { PatientDocumentCategory } from '@prisma/client';
import {
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { RichTextNote } from '../../../common/decorators/rich-text-note.decorator';

/**
 * Body for `POST /patients/:patientId/documents`. A row is ONE of:
 *  - an UPLOADED document / signed consent copy — `documentUrl` only (the file
 *    lives in external object storage such as AWS S3; only the URL is stored);
 *  - a consent form CREATED in the app (patient Consent tab › "Add Form") —
 *    `contentHtml` (+ optional `validUpto` / `consentFormTemplateId`), category
 *    `CONSENT` only. Printed through the "Patient Consent Form" template.
 * Exactly one of `documentUrl` / `contentHtml` must be sent (service rule).
 * `tenantId` (JWT), the patient's `branchId`, and `patientId` (route) come from
 * the request context, never the body (CLAUDE.md §4.7).
 */
export class CreatePatientDocumentDto {
  /** Which tab this row belongs to: a general document or a consent form. */
  @IsEnum(PatientDocumentCategory)
  category: PatientDocumentCategory;

  /** Display name of the document (e.g. "Aadhaar copy", "Pre-op consent"). */
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name: string;

  /** Free-text sub-type shown in the tab's dropdown (e.g. "Aadhaar", "IPD Consent"). */
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  type: string;

  /** Date the document was uploaded / the consent was signed (ISO date). */
  @IsDateString()
  documentDate: string;

  /** URL of an UPLOADED file (e.g. an AWS S3 link). Only the URL is persisted. */
  @IsUrl()
  @IsOptional()
  @MaxLength(2048)
  documentUrl?: string;

  /**
   * Rich-text body of a consent form CREATED in the app. Cleaned of anything
   * active on the way in; must show some text (service rule).
   */
  @IsString()
  @IsOptional()
  @RichTextNote('Consent form content', { strict: true })
  contentHtml?: string;

  /** Optional "Valid Upto" date of a consent form (ISO date). */
  @IsDateString()
  @IsOptional()
  validUpto?: string | null;

  /** The consent form template a created form was started from (optional). */
  @IsUUID()
  @IsOptional()
  consentFormTemplateId?: string | null;
}
