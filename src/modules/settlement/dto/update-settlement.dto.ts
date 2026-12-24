import { IsOptional, IsString, IsUrl } from 'class-validator';

/**
 * Edit a settlement (doc §7.3). Only notes and the supporting-document URL can be
 * edited. The approved amount is fixed at creation and is read-only afterwards, so
 * this body deliberately has NO `approvedAmount` (the global `forbidNonWhitelisted`
 * pipe rejects it with a 400). Edits never change the status. All edits audited.
 */
export class UpdateSettlementDto {
  /** Adjusted free-text notes. */
  @IsOptional()
  @IsString()
  notes?: string;

  /** Adjusted supporting-document URL. */
  @IsOptional()
  @IsUrl()
  attachmentUrl?: string;
}
