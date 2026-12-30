import { forwardRef, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PdfReportTemplateModule } from '../pdf-report-template/pdf-report-template.module';
import { AppointmentModule } from '../appointment/appointment.module';
import { AccessionModule } from '../accession/accession.module';
import { RadiologyModule } from '../radiology/radiology.module';
import { PhlebotomistScheduleModule } from '../phlebotomist-schedule/phlebotomist-schedule.module';
import { PhlebotomistCollectionModule } from '../phlebotomist-collection/phlebotomist-collection.module';
import { RegistrationSettingsModule } from '../registration-settings/registration-settings.module';
import { ReferralCreditModule } from '../referral-credit/referral-credit.module';
import { CommunicationModule } from '../communication/communication.module';
import { PermissionsModule } from '../permissions/permissions.module';
import { TenantModule } from '../tenant/tenant.module';
import { PatientModule } from '../patient/patient.module';
import { PatientWalletModule } from '../patient-wallet/patient-wallet.module';
import { UserDepartmentScopeModule } from '../department/user-department-scope.module';
import { OrderAuditTrailModule } from '../order-audit-trail/order-audit-trail.module';
import { ReferralListModule } from '../referral-list/referral-list.module';
import { OrderController } from './order.controller';
import { RegistrationReportController } from './registration-report.controller';
import { OrderService } from './order.service';
import { OrderPriceSyncService } from './order-price-sync.service';

/**
 * Order Management feature module. Tenant-scoped + branch-level. All foreign
 * references (patient / department / doctor / branch-catalogue / referral /
 * person) are validated against Prisma directly. The radiologist, phlebotomist,
 * and radiology technician are now staff `Person`s (validated as active persons).
 * Imports `AppointmentModule` so an order saved as APPOINTMENT can create its
 * linked appointment lifecycle record via `AppointmentService`, and
 * `AccessionModule` so a confirmed order generates its accession samples via
 * `OrderSampleService` (rule #3 DI). Technician Reporting's `LabReport`
 * creation is no longer triggered from here — `AccessionModule` now owns that
 * trigger (a sample reaching `ACCEPTED`), so `OrderModule` no longer needs
 * `LabReportModule`.
 */
@Module({
  imports: [
    PrismaModule,
    PdfReportTemplateModule,
    AppointmentModule,
    PhlebotomistScheduleModule,
    PhlebotomistCollectionModule,
    AccessionModule,
    // forwardRef: RadiologyModule now also imports OrderModule (its print
    // services reuse OrderService.getBillVariables for billing tags), so the two
    // modules reference each other — NestJS needs forwardRef on both sides.
    forwardRef(() => RadiologyModule),
    RegistrationSettingsModule,
    ReferralCreditModule,
    CommunicationModule,
    PermissionsModule,
    TenantModule,
    PatientModule,
    PatientWalletModule,
    UserDepartmentScopeModule,
    OrderAuditTrailModule,
    ReferralListModule,
  ],
  controllers: [OrderController, RegistrationReportController],
  providers: [OrderService, OrderPriceSyncService],
  exports: [OrderService],
})
export class OrderModule {}
