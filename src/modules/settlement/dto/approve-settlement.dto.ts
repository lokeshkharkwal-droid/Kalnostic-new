import { IsNotEmpty, IsOptional, IsString, IsUrl } from 'class-validator';

/**
 * Approve a settlement (doc §7.2). Opens from the Approve/Reject popup. The
 * approver confirms the approved amount fixed at creation — it is read-only after
 * the settlement is created, so this body deliberately has NO `approvedAmount`
 * (the global `forbidNonWhitelisted` pipe rejects it with a 400). The decision is
 * documented with notes/attachment and recorded on the approval trail.
 */
export class ApproveSettlementDto {
  /** Approval remarks. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  notes?: string;

  /** Optional URL to a supporting approval document (file upload is deferred). */
  @IsOptional()
  @IsUrl()
  attachmentUrl?: string;
}
