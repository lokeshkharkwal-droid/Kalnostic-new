import { IsOptional, IsUUID } from 'class-validator';

/** Body for `POST /patients/:patientId/documents/:id/print`. */
export class PrintPatientConsentFormDto {
  /**
   * Which "Patient Consent Form" (`consent_form`) `PdfReportTemplate` to render
   * with. The frontend picker sends the selected template id; omit it ("Skip
   * Selection") to use the Configuration default for the Patient Consent Form
   * slot, else the tenant's first active `consent_form` template.
   */
  @IsOptional()
  @IsUUID()
  templateId?: string;
}
