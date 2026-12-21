import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Optional query of `PATCH /patients/:id`. `orderId` is sent by Create Order's
 * Update Order: the order being edited. When it is an order of this patient, the
 * edit's changes are recorded on that order's Audit Trail. An id that is not one
 * of the patient's orders is ignored (the edit is still saved and audited as an
 * ordinary patient edit).
 */
export class UpdatePatientQueryDto {
  /** The order being updated (not `@IsUUID`: some seeded ids are not RFC v4). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  orderId?: string;
}
