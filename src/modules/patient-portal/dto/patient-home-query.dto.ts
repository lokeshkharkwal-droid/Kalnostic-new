import { IsOptional, IsUUID } from 'class-validator';

/** Query string of `GET /patient-portal/home`. */
export class PatientHomeQueryDto {
  /**
   * Narrow the home summary to ONE viewable patient (the person themself or a
   * linked family member). It can only narrow the session's scope: an id outside
   * it gives an empty summary, never somebody else's records.
   */
  @IsOptional()
  @IsUUID()
  patientId?: string;
}
