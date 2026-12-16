import { Injectable } from '@nestjs/common';
import { PatientDocumentCategory } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { toBranchLocalInstant } from '../../common/utils/tat-working-time.util';
import { TenantService } from '../tenant/tenant.service';
import { ConsentFormTemplateService } from '../consent-form-template/consent-form-template.service';
import { ConsentFormTemplateInactiveException } from '../consent-form-template/exceptions/consent-form-template.exceptions';
import { PdfReportTemplateService } from '../pdf-report-template/pdf-report-template.service';
import { PdfTemplateConfigService } from '../pdf-report-template/pdf-template-config.service';
import { PatientService } from './patient.service';
import {
  PatientConsentNotPrintableException,
  PatientConsentPrintTemplateInactiveException,
  PatientConsentPrintTemplateTypeException,
  PatientNotFoundException,
} from './exceptions/patient.exceptions';
import {
  buildConsentPrintVariables,
  ConsentPatient,
  fillConsentPlaceholders,
} from './utils/consent-form.util';

/** The print template type a patient consent form renders through. */
export const CONSENT_FORM_TEMPLATE_TYPE = 'consent_form' as const;

/** Patient columns read for a consent form (prefill + print). */
const CONSENT_PATIENT_SELECT = {
  salutation: true,
  firstName: true,
  middleName: true,
  lastName: true,
  dateOfBirth: true,
  age: true,
  ageType: true,
  gender: true,
  umId: true,
  mobile: true,
  email: true,
  bloodGroup: true,
  addressLine1: true,
} as const;

/**
 * Patient consent forms created in the app (patient Consent tab › "Add Form")
 * — the legacy ezHealthTrack `consentForm` workflow:
 *  - {@link prefill}: a tenant consent form template with the patient's
 *    `{display_name}` / `{age}` / `{gender}` / `{date}` filled in, for the
 *    editor (legacy `businessTemplate`);
 *  - {@link print}: a saved created consent form rendered through the tenant's
 *    "Patient Consent Form" (`consent_form`) print template, the body going in
 *    as `{certificate_data}` (legacy `generateConsentForm`).
 * Saving itself is the ordinary `/patients/:patientId/documents` create/update
 * (`PatientService`). Every read is scoped by tenant AND patient, so one
 * patient's form can never be reached through another patient's route.
 */
@Injectable()
export class PatientConsentFormService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly patientService: PatientService,
    private readonly templateService: ConsentFormTemplateService,
    private readonly tenantService: TenantService,
    private readonly pdfReportTemplateService: PdfReportTemplateService,
    private readonly pdfTemplateConfigService: PdfTemplateConfigService,
  ) {}

  /**
   * A consent form template filled in for one patient, ready for the editor.
   * @param tenantId tenant scope (JWT)
   * @param patientId the patient the form is for
   * @param templateId an ACTIVE consent form template of the tenant
   * @returns the template's name and its body with the placeholders filled
   * @throws PatientNotFoundException if the patient is not in the tenant
   * @throws ConsentFormTemplateNotFoundException if the template is missing
   * @throws ConsentFormTemplateInactiveException if the template is switched off
   */
  async prefill(
    tenantId: string,
    patientId: string,
    templateId: string,
  ): Promise<{ templateId: string; name: string; contentHtml: string }> {
    const patient = await this.loadPatient(tenantId, patientId);
    const template = await this.templateService.findById(templateId, tenantId);
    if (!template.isActive) {
      throw new ConsentFormTemplateInactiveException(templateId);
    }
    const locale = await this.tenantService.getLocale(tenantId);
    const today = toBranchLocalInstant(new Date(), locale.timezone);
    return {
      templateId: template.id,
      name: template.name,
      contentHtml: fillConsentPlaceholders(template.content, patient, {
        dateFormat: locale.dateFormat,
        today,
      }),
    };
  }

  /**
   * Render a created consent form through a "Patient Consent Form" template.
   * @param tenantId tenant scope (JWT)
   * @param branchId caller's active branch — picks the Configuration default
   *   when no template is chosen
   * @param patientId owning patient (route)
   * @param documentId the consent form row
   * @param templateId explicit template (the picker sends one); omit to use the
   *   Configuration default, else the first active `consent_form` template
   * @returns the PDF bytes and the form name (for the file name)
   * @throws PatientDocumentNotFoundException if the row is not this patient's
   * @throws PatientConsentNotPrintableException for an uploaded / non-consent row
   * @throws PatientConsentPrintTemplateTypeException for a non-`consent_form` template
   * @throws PatientConsentPrintTemplateInactiveException for a switched-off template
   * @throws NoPdfReportTemplateForTypeException if no template can be resolved
   */
  async print(
    tenantId: string,
    branchId: string | null,
    patientId: string,
    documentId: string,
    templateId?: string,
  ): Promise<{ pdf: Buffer; name: string }> {
    const document = await this.patientService.findPatientDocumentById(
      documentId,
      tenantId,
      patientId,
    );
    if (
      document.category !== PatientDocumentCategory.CONSENT ||
      document.contentHtml === null
    ) {
      throw new PatientConsentNotPrintableException(documentId);
    }

    // Resolve + validate the template before the data loading.
    const resolvedTemplateId =
      templateId ??
      (await this.pdfTemplateConfigService.resolveTemplateIdForType(
        tenantId,
        branchId,
        CONSENT_FORM_TEMPLATE_TYPE,
      ));
    const template = await this.pdfReportTemplateService.findById(
      resolvedTemplateId,
      tenantId,
    );
    if (template.type !== CONSENT_FORM_TEMPLATE_TYPE) {
      throw new PatientConsentPrintTemplateTypeException(
        resolvedTemplateId,
        template.type,
      );
    }
    if (!template.isActive) {
      throw new PatientConsentPrintTemplateInactiveException(
        resolvedTemplateId,
      );
    }

    const [patient, locale, branch] = await Promise.all([
      this.loadPatient(tenantId, patientId),
      this.tenantService.getLocale(tenantId),
      document.branchId
        ? this.prisma.branch.findFirst({
            where: { id: document.branchId, tenantId },
            select: { name: true },
          })
        : Promise.resolve(null),
    ]);
    const variables = buildConsentPrintVariables({
      patient,
      document: {
        name: document.name,
        contentHtml: document.contentHtml,
        validUpto: document.validUpto,
        documentDate: document.documentDate,
      },
      branchName: branch?.name ?? '',
      dateFormat: locale.dateFormat,
      now: toBranchLocalInstant(new Date(), locale.timezone),
    });
    const pdf = await this.pdfReportTemplateService.generatePdf(
      resolvedTemplateId,
      tenantId,
      { variables },
      variables,
    );
    return { pdf, name: document.name };
  }

  /** The patient's consent-relevant fields, tenant-scoped. */
  private async loadPatient(
    tenantId: string,
    patientId: string,
  ): Promise<ConsentPatient> {
    const patient = await this.prisma.patient.findFirst({
      where: { id: patientId, tenantId, deletedAt: null },
      select: CONSENT_PATIENT_SELECT,
    });
    if (!patient) throw new PatientNotFoundException(patientId);
    return patient;
  }
}
