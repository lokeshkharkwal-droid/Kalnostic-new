import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/**
 * A file already uploaded to DigitalOcean Spaces (via `POST /uploads/attachment`)
 * and attached to an incident as a URL reference — no bytes travel through this
 * API. Sent inline in the create / status-change payloads.
 */
export class AttachmentRefDto {
  /** The stored file's public URL (from the uploads endpoint). */
  @IsString()
  @MaxLength(2048)
  url!: string;

  /** Original file name, shown in the activity log and overview. */
  @IsString()
  @MaxLength(255)
  fileName!: string;

  /** MIME type as reported by the browser; optional. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  mimeType?: string;

  /** Server-measured byte size from the upload; optional. */
  @IsOptional()
  @IsInt()
  @Min(0)
  sizeBytes?: number;
}
