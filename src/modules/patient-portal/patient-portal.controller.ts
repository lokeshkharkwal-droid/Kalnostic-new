import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { PatientPortalService } from './patient-portal.service';
import { PatientJwtGuard } from '../patient-auth/guards/patient-jwt.guard';
import { CurrentPatient } from '../patient-auth/decorators/current-patient.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { PatientHomeQueryDto } from './dto/patient-home-query.dto';

/**
 * Patient-portal data (read-only), scoped to the authenticated PERSON across every
 * business they are enrolled in. `@Public()` opts the whole controller out of the
 * global business `JwtAuthGuard`; `PatientJwtGuard` authenticates via the
 * `'jwt-patient'` strategy and populates `req.user`. Each business is read inside
 * its own RLS tenant context by the service.
 */
@Public()
@UseGuards(PatientJwtGuard)
@Controller('patient-portal')
export class PatientPortalController {
  constructor(private readonly patientPortalService: PatientPortalService) {}

  /**
   * Home summary: identity, stat tiles, next appointment, ready reports and
   * recent messages — consolidated across EVERY business the person is enrolled in
   * (and every branch within each), scoped to the session's person. Appointments
   * and reports cover the person and their linked family; `?patientId=` narrows
   * them to one viewable patient. The balance tile is always the person's own.
   */
  @Get('home')
  home(
    @CurrentPatient('person_id') personId: string,
    @Query() query: PatientHomeQueryDto,
  ) {
    return this.patientPortalService.getHome(personId, query.patientId);
  }

  /**
   * The age, gender and mobile number shown under the patient's name in the
   * sidebar, for the session's person (each `null` when unknown).
   */
  @Get('profile')
  profile(@CurrentPatient('person_id') personId: string) {
    return this.patientPortalService.getProfile(personId);
  }

  /** The businesses (labs) this patient belongs to (for the Business filter). */
  @Get('businesses')
  businesses(@CurrentPatient('person_id') personId: string) {
    return this.patientPortalService.getBusinesses(personId);
  }

  /**
   * The patients this person may view across every business they belong to: in
   * each business their own record plus linked family members, each row naming its
   * business (feeds the "Viewing" dropdown).
   */
  @Get('patients')
  patients(@CurrentPatient('person_id') personId: string) {
    return this.patientPortalService.getViewablePatientsAcrossBusinesses(
      personId,
    );
  }
}
