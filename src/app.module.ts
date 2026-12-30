import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerModule } from '@nestjs/throttler';
// Aliased: the project already has a domain `ScheduleModule`
// (src/modules/schedule) for shift scheduling — this is the @nestjs/schedule
// background-job scheduler that powers @Cron jobs (e.g. audit-log retention).
import { ScheduleModule as NestScheduleModule } from '@nestjs/schedule';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { configuration, envValidationSchema } from './config';
import { PrismaModule } from './prisma';
import {
  AuditInterceptor,
  TenantContextInterceptor,
} from './common/interceptors';
import { AuditModule } from './modules/audit/audit.module';
import { AdapterLogsModule } from './modules/adapter-logs/adapter-logs.module';
import { BranchModule } from './modules/branch/branch.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { BranchCatalogueModule } from './modules/branch-catalogue/branch-catalogue.module';
import { CategoryModule } from './modules/category/category.module';
import { DepartmentModule } from './modules/department/department.module';
import { SubCategoryModule } from './modules/sub-category/sub-category.module';
import { MasterDataModule } from './modules/master-data/master-data.module';
import { LabTestModule } from './modules/lab-test/lab-test.module';
import { LabPanelModule } from './modules/lab-panel/lab-panel.module';
import { LabMetaCodeModule } from './modules/lab-meta-code/lab-meta-code.module';
import { LegacyImportModule } from './modules/legacy-import/legacy-import.module';
import { RadiologyTestModule } from './modules/radiology-test/radiology-test.module';
import { RadiologyCertificateModule } from './modules/radiology-certificate/radiology-certificate.module';
import { RadiologyPanelModule } from './modules/radiology-panel/radiology-panel.module';
import { BranchLabTestModule } from './modules/branch-lab-test/branch-lab-test.module';
import { BranchLabPanelModule } from './modules/branch-lab-panel/branch-lab-panel.module';
import { BranchLabTestListModule } from './modules/branch-lab-test-list/branch-lab-test-list.module';
import { BranchRadiologyTestModule } from './modules/branch-radiology-test/branch-radiology-test.module';
import { BranchRadiologyTestListModule } from './modules/branch-radiology-test-list/branch-radiology-test-list.module';
import { BranchRadiologyPanelModule } from './modules/branch-radiology-panel/branch-radiology-panel.module';
import { BranchRadiologyPanelListModule } from './modules/branch-radiology-panel-list/branch-radiology-panel-list.module';
import { RadiologyReportingDoctorModule } from './modules/radiology-reporting-doctor/radiology-reporting-doctor.module';
import { RadiologyOutsourceCenterModule } from './modules/radiology-outsource-center/radiology-outsource-center.module';
import { RadiologyModule } from './modules/radiology/radiology.module';
import { BranchLabPanelListModule } from './modules/branch-lab-panel-list/branch-lab-panel-list.module';
import { BranchListSyncModule } from './modules/branch-list-sync/branch-list-sync.module';
import { ReferralListModule } from './modules/referral-list/referral-list.module';
import { TestGroupModule } from './modules/test-group/test-group.module';
import { EquipmentModule } from './modules/equipment/equipment.module';
import { LabAdapterModule } from './modules/lab-adapter/lab-adapter.module';
import { LocationModule } from './modules/location/location.module';
import { OutsourceCenterModule } from './modules/outsource-center/outsource-center.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { AttachmentsModule } from './modules/attachments/attachments.module';
import { ReferralPanelModule } from './modules/referral-panel/referral-panel.module';
import { ReferralPanelSettingsModule } from './modules/referral-panel-settings/referral-panel-settings.module';
import { OverallResultTemplateModule } from './modules/overall-result-template/overall-result-template.module';
import { ConsentFormTemplateModule } from './modules/consent-form-template/consent-form-template.module';
import { DoctorsModule } from './modules/doctors/doctors.module';
import { ReferralDoctorModule } from './modules/referral-doctor/referral-doctor.module';
import { ExternalReferralModule } from './modules/external-referral/external-referral.module';
import { InternalReferralModule } from './modules/internal-referral/internal-referral.module';
import { ReferralUsageModule } from './modules/referral-usage/referral-usage.module';
import { MachineModule } from './modules/machine/machine.module';
import { LabTestSettingsModule } from './modules/lab-test-settings/lab-test-settings.module';
import { LabTestFieldPermissionsModule } from './modules/lab-test-field-permissions/lab-test-field-permissions.module';
import { DocumentModule } from './modules/document/document.module';
import { TemplateModule } from './modules/template/template.module';
import { PdfReportTemplateModule } from './modules/pdf-report-template/pdf-report-template.module';
import { ScheduleModule } from './modules/schedule/schedule.module';
import { IncidentReportModule } from './modules/incident-report/incident-report.module';
import { PatientWalletModule } from './modules/patient-wallet/patient-wallet.module';
import { TenantModule } from './modules/tenant/tenant.module';
import { UsersModule } from './modules/users/users.module';
import { AuthModule } from './modules/auth/auth.module';
import { AuthRoleModule } from './modules/auth-role/auth-role.module';
import { SiteAdminModule } from './modules/siteadmin/siteadmin.module';
import { PatientAuthModule } from './modules/patient-auth/patient-auth.module';
import { PatientPortalModule } from './modules/patient-portal/patient-portal.module';
import { PaymentRulesModule } from './modules/payment-rules/payment-rules.module';
import { SupportInfoModule } from './modules/support-info/support-info.module';
import { ContactUsModule } from './modules/contact-us/contact-us.module';
import { PatientModule } from './modules/patient/patient.module';
import { PatientSettingsModule } from './modules/patient-settings/patient-settings.module';
import { PatientCategoryModule } from './modules/patient-category/patient-category.module';
import { PtCategoryModule } from './modules/pt-category/pt-category.module';
import { OrderModule } from './modules/order/order.module';
import { PricingModule } from './modules/pricing/pricing.module';
import { OrderFieldConfigModule } from './modules/order-field-config/order-field-config.module';
import { UserPreferenceModule } from './modules/user-preference/user-preference.module';
import { PaymentDetailsModule } from './modules/payment-details/payment-details.module';
import { BillingSettingsModule } from './modules/billing-settings/billing-settings.module';
import { ConsoleSettingsModule } from './modules/console-settings/console-settings.module';
import { ReportSettingsModule } from './modules/report-settings/report-settings.module';
import { AppointmentModule } from './modules/appointment/appointment.module';
import { AccessionModule } from './modules/accession/accession.module';
import { AppointmentSettingsModule } from './modules/appointment-settings/appointment-settings.module';
import { TechnicianSettingsModule } from './modules/technician-settings/technician-settings.module';
import { BranchSettingsModule } from './modules/branch-settings/branch-settings.module';
import { DoctorScheduleModule } from './modules/doctor-schedule/doctor-schedule.module';
import { PhlebotomistScheduleModule } from './modules/phlebotomist-schedule/phlebotomist-schedule.module';
import { PhlebotomistCollectionModule } from './modules/phlebotomist-collection/phlebotomist-collection.module';
import { SalesTerritoryModule } from './modules/sales-territory/sales-territory.module';
import { SalesTripModule } from './modules/sales-trip/sales-trip.module';
import { SalesLeadModule } from './modules/sales-lead/sales-lead.module';
import { SalesFollowUpModule } from './modules/sales-follow-up/sales-follow-up.module';
import { SalesReportModule } from './modules/sales-report/sales-report.module';
import { SalesDashboardModule } from './modules/sales-dashboard/sales-dashboard.module';
import { SalesSettingsModule } from './modules/sales-settings/sales-settings.module';
import { PhlebotomistSettingsModule } from './modules/phlebotomist-settings/phlebotomist-settings.module';
import { LabReportModule } from './modules/lab-report/lab-report.module';
import { RegistrationSettingsModule } from './modules/registration-settings/registration-settings.module';
import { PermissionsModule } from './modules/permissions/permissions.module';
import { InvoiceModule } from './modules/invoice/invoice.module';
import { SettlementModule } from './modules/settlement/settlement.module';
import { FinancePaymentsModule } from './modules/finance-payments/finance-payments.module';
import { B2bLabListModule } from './modules/b2b-lab-list/b2b-lab-list.module';
import { CommunicationModule } from './modules/communication/communication.module';
import { MessagingReportModule } from './modules/messaging-report/messaging-report.module';
import { EmiModule } from './modules/emi/emi.module';
import { PublicModule } from './modules/public/public.module';
import { PaymentGatewayModule } from './modules/payment-gateway/payment-gateway.module';
import { InventoryIntegrationModule } from './modules/inventory-integration/inventory-integration.module';
import { InventorySettingsModule } from './modules/inventory-settings/inventory-settings.module';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { SubscriptionActiveGuard } from './modules/subscription/guards/subscription-active.guard';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard';
import { B2bModuleGuard } from './common/guards/b2b-module.guard';

/**
 * Root application module. Wires global infrastructure (config, events,
 * database), registers feature/infrastructure modules, and applies the global
 * business `JwtAuthGuard` (routes opt out with `@Public()`).
 */
@Module({
  imports: [
    // Loads + validates environment variables once, globally. The app refuses
    // to boot if validation fails (see src/config/env.validation.ts).
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: [configuration],
      validationSchema: envValidationSchema,
      validationOptions: {
        abortEarly: false, // report ALL bad env vars at once
      },
    }),

    // In-process domain events (users.* emitted by UsersService).
    EventEmitterModule.forRoot(),

    // Rate-limiting config + storage for the public (unauthenticated) routes.
    // No global `ThrottlerGuard` is registered — the public controller applies
    // it locally, so authenticated routes are unaffected. This base limit is a
    // backstop; the public routes set their own stricter `@Throttle`.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }]),

    // Background-job scheduler (@Cron). Powers the daily audit-log retention
    // purge in AuditService. Aliased import — see top of file.
    NestScheduleModule.forRoot(),

    // Database access.
    PrismaModule,

    // Feature + infrastructure modules.
    AuditModule,
    AdapterLogsModule,
    BranchModule,
    DashboardModule,
    BranchCatalogueModule,
    CategoryModule,
    SubCategoryModule,
    DepartmentModule,
    MasterDataModule,
    LabTestModule,
    LabPanelModule,
    LabMetaCodeModule,
    LegacyImportModule,
    RadiologyTestModule,
    RadiologyCertificateModule,
    RadiologyPanelModule,
    BranchLabTestModule,
    BranchLabPanelModule,
    BranchLabTestListModule,
    BranchLabPanelListModule,
    BranchListSyncModule,
    BranchRadiologyTestModule,
    BranchRadiologyTestListModule,
    BranchRadiologyPanelModule,
    BranchRadiologyPanelListModule,
    RadiologyReportingDoctorModule,
    RadiologyOutsourceCenterModule,
    RadiologyModule,
    ReferralListModule,
    TestGroupModule,
    EquipmentModule,
    LabAdapterModule,
    LocationModule,
    OutsourceCenterModule,
    UploadsModule,
    AttachmentsModule,
    ReferralPanelModule,
    ReferralPanelSettingsModule,
    OverallResultTemplateModule,
    ConsentFormTemplateModule,
    DoctorsModule,
    ReferralDoctorModule,
    ExternalReferralModule,
    InternalReferralModule,
    ReferralUsageModule,
    MachineModule,
    LabTestSettingsModule,
    LabTestFieldPermissionsModule,
    DocumentModule,
    TemplateModule,
    PdfReportTemplateModule,
    ScheduleModule,
    IncidentReportModule,
    PatientWalletModule,
    TenantModule,
    UsersModule,
    AuthModule,
    AuthRoleModule,
    SiteAdminModule,
    PatientAuthModule,
    PatientPortalModule,
    PaymentRulesModule,
    SupportInfoModule,
    ContactUsModule,
    PatientModule,
    PatientSettingsModule,
    PatientCategoryModule,
    PtCategoryModule,
    OrderModule,
    InvoiceModule,
    SettlementModule,
    PricingModule,
    OrderFieldConfigModule,
    UserPreferenceModule,
    PaymentDetailsModule,
    FinancePaymentsModule,
    B2bLabListModule,
    CommunicationModule,
    MessagingReportModule,
    BillingSettingsModule,
    ConsoleSettingsModule,
    ReportSettingsModule,
    AppointmentModule,
    AppointmentSettingsModule,
    TechnicianSettingsModule,
    BranchSettingsModule,
    AccessionModule,
    DoctorScheduleModule,
    PhlebotomistScheduleModule,
    PhlebotomistCollectionModule,
    SalesTerritoryModule,
    SalesTripModule,
    SalesLeadModule,
    SalesFollowUpModule,
    SalesReportModule,
    SalesDashboardModule,
    SalesSettingsModule,
    PhlebotomistSettingsModule,
    LabReportModule,
    RegistrationSettingsModule,
    PermissionsModule,
    EmiModule,
    PublicModule,
    PaymentGatewayModule,
    InventoryIntegrationModule,
    InventorySettingsModule,
    SubscriptionModule,
  ],
  providers: [
    // Global business authentication. SiteAdmin routes use @Public() + their
    // own SiteAdminPermissionGuard instead.
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Endpoint allow-list for B2B Referring Panel sessions (no-op for every other
    // role). Declared after JwtAuthGuard so `req.user` is populated. The per-panel
    // data scope itself is stashed by TenantContextInterceptor (guards run before
    // interceptors, so the AsyncLocalStorage store only exists at that stage).
    { provide: APP_GUARD, useClass: B2bModuleGuard },
    // Blocks a business whose subscription is SUSPENDED/CANCELLED (ports EZHT's
    // Login::checkIsBusinessActive). Declared after JwtAuthGuard so `req.user`
    // is populated; SiteAdmin/patient/@Public()/@AllowSuspended() routes bypass.
    { provide: APP_GUARD, useClass: SubscriptionActiveGuard },
    // Establishes the per-request tenant context (AsyncLocalStorage) from the
    // JWT so the Prisma RLS extension can scope queries. Runs after the guard.
    { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },
    // Records an audit row for routes annotated with `@Audit(...)`, after the
    // handler succeeds. Declared after TenantContextInterceptor so tenant
    // context is established first.
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
})
export class AppModule {}
