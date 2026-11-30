import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import { PatientJwtGuard } from '../patient-auth/guards/patient-jwt.guard';
import {
  ListPatientAppointmentsQueryDto,
  PatientAppointmentFiltersDto,
} from './dto/list-patient-appointments-query.dto';
import { PatientAppointmentsService } from './patient-appointments.service';

/**
 * The patient's appointments (read-only): the list and the tab counts. Same guard
 * setup as the rest of the portal: `@Public()` opts out of the staff
 * `JwtAuthGuard`, `PatientJwtGuard` authenticates the patient token. The person
 * always comes from the token; a business or family member named in the query is
 * only ever checked against what that person may see.
 */
@Public()
@UseGuards(PatientJwtGuard)
@Controller('patient-portal/appointments')
export class PatientAppointmentsController {
  constructor(private readonly appointments: PatientAppointmentsService) {}

  /**
   * The person's appointments across EVERY business they belong to, for one tab
   * (default Upcoming), with optional family-member, business, type, visit, status
   * and search filters (offset pagination). Each row names its business and clock.
   */
  @Get()
  list(
    @CurrentPatient('person_id') personId: string,
    @Query() query: ListPatientAppointmentsQueryDto,
  ) {
    return this.appointments.listAcrossBusinesses(personId, query);
  }

  /** How many appointments each tab shows (Upcoming, Tentative, Confirmed, History). */
  @Get('counts')
  counts(
    @CurrentPatient('person_id') personId: string,
    @Query() filters: PatientAppointmentFiltersDto,
  ) {
    return this.appointments.countsAcrossBusinesses(personId, filters);
  }
}
