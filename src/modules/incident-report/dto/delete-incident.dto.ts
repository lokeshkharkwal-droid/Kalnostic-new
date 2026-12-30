import { IsString, MaxLength, MinLength } from 'class-validator';

/** Query for `DELETE /incident-reports/:id` — a reason is required (soft delete). */
export class DeleteIncidentDto {
  @IsString()
  @MinLength(3, { message: 'A reason is required' })
  @MaxLength(1000)
  reason!: string;
}
