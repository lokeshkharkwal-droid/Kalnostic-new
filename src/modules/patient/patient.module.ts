import { AuditModule } from '../audit/audit.module';
import { OrderAuditTrailModule } from '../order-audit-trail/order-audit-trail.module';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PtCategoryModule } from '../pt-category/pt-category.module';
import { PatientAuthModule } from '../patient-auth/patient-auth.module';
import { RegistrationSettingsModule } from '../registration-settings/registration-settings.module';
import { PatientController } from './patient.controller';
import { MedicalHistoryController } from './medical-history.controller';
import { FamilyMemberController } from './family-member.controller';
import { PatientDocumentController } from './patient-document.controller';
import { PatientService } from './patient.service';
import { PatientPersonUnifyService } from './patient-person-unify.service';
import { PatientLoginPhoneRepairService } from './patient-login-phone-repair.service';
import { PatientConsentFormService } from './patient-consent-form.service';
import { ConsentFormTemplateModule } from '../consent-form-template/consent-form-template.module';
import { PdfReportTemplateModule } from '../pdf-report-template/pdf-report-template.module';
import { TenantModule } from '../tenant/tenant.module';

/**
 * Patient feature module. Exposes patient CRUD plus nested medical-history and
 * family-member endpoints. Imports `PtCategoryModule` so the service can validate
 * a patient's PT Category against the active branch, and `RegistrationSettingsModule`
 * for `ExternalIdService` (auto-generated PAT UMID) — both wired via DI (rule #3).
 * Exports `PatientService` so other modules (e.g. orders) can resolve a patient
 * within a tenant.
 */
@Module({
  imports: [
    PrismaModule,
    PtCategoryModule,
    RegistrationSettingsModule,
    // Gives a freshly added family member her own portal login (PatientCredentialService).
    PatientAuthModule,
    // Patient consent forms (Consent tab › "Add Form"): the tenant's consent
    // form templates (prefill), the "Patient Consent Form" print template
    // (print) and the tenant locale (date format / timezone).
    ConsentFormTemplateModule,
    PdfReportTemplateModule,
    TenantModule,
    // Patient edits are audited (old → new), on the order's Audit Trail when
    // saved from Update Order.
    AuditModule,
    OrderAuditTrailModule,
  ],
  controllers: [
    PatientController,
    MedicalHistoryController,
    FamilyMemberController,
    PatientDocumentController,
  ],
  providers: [
    PatientService,
    PatientPersonUnifyService,
    PatientLoginPhoneRepairService,
    PatientConsentFormService,
  ],
  exports: [
    PatientService,
    PatientPersonUnifyService,
    PatientLoginPhoneRepairService,
  ],
})
export class PatientModule {}
