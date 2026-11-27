import { AppointmentStatus, AppointmentType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { lowerCaseId } from '../utils/query-input.util';

/** The tabs of the Appointments page. */
export const APPOINTMENT_TABS = [
  'upcoming',
  'tentative',
  'confirmed',
  'history',
] as const;

/** The "Consultation type" filter: where the visit happens. */
export const APPOINTMENT_VISITS = [
  'CLINIC',
  'HOME',
  'TELECONSULTATION',
] as const;

/**
 * Filters shared by the appointment LIST and the tab COUNTS (the counts ignore
 * `tab` and `status` — they are what each tab would show).
 * `patientId` and `tenantId` are only ever intersected with what the session may
 * see; they can never widen the scope.
 */
export class PatientAppointmentFiltersDto {
  /** Narrow to one viewable patient (self or a linked family member). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  patientId?: string;

  /** Narrow to ONE business (intersected with the businesses the person is enrolled in). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  tenantId?: string;

  /** "Appointment with": the kind of appointment (lab, OPD, radiology). */
  @IsOptional()
  @IsEnum(AppointmentType)
  type?: AppointmentType;

  /** "Consultation type": in the clinic, at home, or by teleconsultation. */
  @IsOptional()
  @IsIn(APPOINTMENT_VISITS)
  visit?: (typeof APPOINTMENT_VISITS)[number];

  /** Free text over the appointment code, patient, doctor, branch and business. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  // A control character (a NUL byte above all) makes the database reject the
  // query, so it is refused up front with a clear 400.
  // eslint-disable-next-line no-control-regex -- this rule exists to REFUSE control characters
  @Matches(/^[^\u0000-\u001F\u007F]*$/, {
    message: 'search must not contain control characters',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  search?: string;
}

/** Query for `GET /patient-portal/appointments` (offset pagination from the base class). */
export class ListPatientAppointmentsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  patientId?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  tenantId?: string;

  @IsOptional()
  @IsEnum(AppointmentType)
  type?: AppointmentType;

  @IsOptional()
  @IsIn(APPOINTMENT_VISITS)
  visit?: (typeof APPOINTMENT_VISITS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  // eslint-disable-next-line no-control-regex -- this rule exists to REFUSE control characters
  @Matches(/^[^\u0000-\u001F\u007F]*$/, {
    message: 'search must not contain control characters',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  search?: string;

  /** Which tab (default Upcoming). */
  @IsOptional()
  @IsIn(APPOINTMENT_TABS)
  tab?: (typeof APPOINTMENT_TABS)[number];

  /** Narrow further to one status (mostly useful on the History tab). */
  @IsOptional()
  @IsEnum(AppointmentStatus)
  status?: AppointmentStatus;
}
