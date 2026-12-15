import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PermissionsModule } from '../permissions/permissions.module';
import { OrderModule } from '../order/order.module';
import { PdfReportTemplateModule } from '../pdf-report-template/pdf-report-template.module';
import { TenantModule } from '../tenant/tenant.module';
import { InvoiceController } from './invoice.controller';
import { InvoiceAllocationService } from './invoice-allocation.service';
import { InvoiceService } from './invoice.service';

/**
 * Finance Invoice feature module. Tenant-scoped + branch-level. Imports
 * `OrderModule` to reuse `OrderService.getOutstandingInfoForOrders` (rule #3 DI) so
 * an invoice's gross amount is derived from the same logic as the Outstanding
 * report. Invoice numbers are drawn from the tenant's `BillingSetting`.
 * `PdfReportTemplateModule` (template resolve + PDF render) and `TenantModule`
 * (date / time / timezone settings) back the Referral Invoice print.
 */
@Module({
  imports: [
    PrismaModule,
    PermissionsModule,
    OrderModule,
    PdfReportTemplateModule,
    TenantModule,
  ],
  controllers: [InvoiceController],
  providers: [InvoiceService, InvoiceAllocationService],
  exports: [InvoiceService, InvoiceAllocationService],
})
export class InvoiceModule {}
