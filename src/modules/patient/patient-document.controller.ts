import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import type { Response } from 'express';
import { PatientService } from './patient.service';
import { PatientConsentFormService } from './patient-consent-form.service';
import { PrintPatientConsentFormDto } from './dto/print-patient-consent-form.dto';
import { CreatePatientDocumentDto } from './dto/create-patient-document.dto';
import { UpdatePatientDocumentDto } from './dto/update-patient-document.dto';
import { ListPatientDocumentsQueryDto } from './dto/list-patient-documents-query.dto';
import { Audit } from '../../common/decorators/audit.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';

/**
 * Patient document / consent endpoints nested under a patient
 * (`/patients/:patientId/documents`). Business-authenticated; tenant comes from
 * the JWT and the patient from the route (validated in the service). One model
 * backs both Patient-Details tabs — the `category` query param / body field
 * splits DOCUMENT vs CONSENT. An uploaded row stores only a `documentUrl` (e.g.
 * AWS S3 link), never the file itself; a consent form created in the app stores
 * its `contentHtml` and prints through the "Patient Consent Form" template. The
 * global `JwtAuthGuard` protects all routes.
 */
@Controller('patients/:patientId/documents')
export class PatientDocumentController {
  constructor(
    private readonly patientService: PatientService,
    private readonly consentFormService: PatientConsentFormService,
  ) {}

  /**
   * A consent form template (Business Admin › Templates › Consent Forms) with
   * this patient's `{display_name}` / `{age}` / `{gender}` / `{date}` filled
   * in — loads the "Add Form" editor. Three path segments, so it never
   * collides with `GET :id`.
   */
  @Get('consent-templates/:templateId/prefill')
  prefillConsentForm(
    @CurrentTenant() tenantId: string,
    @Param('patientId') patientId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.consentFormService.prefill(tenantId, patientId, templateId);
  }

  /**
   * Render a consent form created in the app through a "Patient Consent Form"
   * print template and stream the PDF back (`application/pdf`). Library-specific
   * response so the `ResponseInterceptor` does not wrap the binary (same as
   * `POST /invoices/:id/print`).
   */
  @Post(':id/print')
  @HttpCode(HttpStatus.OK)
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.OTHER,
    description: 'Printed a patient consent form',
  })
  async printConsentForm(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('patientId') patientId: string,
    @Param('id') id: string,
    @Body() dto: PrintPatientConsentFormDto,
    @Res() res: Response,
  ): Promise<void> {
    const { pdf, name } = await this.consentFormService.print(
      tenantId,
      profile.branchId,
      patientId,
      id,
      dto.templateId,
    );
    // The form name is free text: keep only file-name-safe characters so it
    // cannot break out of the header value.
    const safeName = name.replace(/[^A-Za-z0-9._-]/g, '_') || id;
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="consent-form-${safeName}.pdf"`,
    );
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /** Add a document / consent record to the patient. */
  @Post()
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.CREATE,
    description: 'Added a patient document',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('patientId') patientId: string,
    @Body() dto: CreatePatientDocumentDto,
  ) {
    return this.patientService.addPatientDocument(
      tenantId,
      patientId,
      dto,
      personId,
    );
  }

  /** List the patient's document / consent records (optionally by category). */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @Param('patientId') patientId: string,
    @Query() query: ListPatientDocumentsQueryDto,
  ) {
    return this.patientService.findPatientDocuments(
      tenantId,
      patientId,
      query.category,
    );
  }

  /** Fetch one document / consent record. */
  @Get(':id')
  findOne(
    @CurrentTenant() tenantId: string,
    @Param('patientId') patientId: string,
    @Param('id') id: string,
  ) {
    return this.patientService.findPatientDocumentById(id, tenantId, patientId);
  }

  /** Update a document / consent record. */
  @Patch(':id')
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.UPDATE,
    description: 'Updated a patient document',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('patientId') patientId: string,
    @Param('id') id: string,
    @Body() dto: UpdatePatientDocumentDto,
  ) {
    return this.patientService.updatePatientDocument(
      id,
      tenantId,
      patientId,
      dto,
      personId,
    );
  }

  /** Soft-delete a document / consent record. */
  @Delete(':id')
  @Audit({
    module: AuditModule.PATIENT,
    action: AuditAction.DELETE,
    description: 'Deleted a patient document',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @Param('patientId') patientId: string,
    @Param('id') id: string,
  ) {
    return this.patientService.removePatientDocument(id, tenantId, patientId);
  }
}
