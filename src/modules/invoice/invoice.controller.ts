import {
  UseGuards,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { AuditAction, AuditModule } from '@prisma/client';
import { InvoiceService } from './invoice.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { ReceiveInvoicePaymentDto } from './dto/receive-invoice-payment.dto';
import { RevertInvoicePaymentDto } from './dto/revert-invoice-payment.dto';
import { CancelInvoiceDto } from './dto/cancel-invoice.dto';
import { PrintInvoiceDto } from './dto/print-invoice.dto';
import { ListInvoicesDto } from './dto/list-invoices.dto';
import { InvoiceSummaryQueryDto } from './dto/invoice-summary-query.dto';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Audit } from '../../common/decorators/audit.decorator';

/**
 * Finance invoice endpoints. Business-authenticated; tenant comes from the JWT and
 * the branch from the active profile. Invoices are created only from selected
 * outstanding order records. Literal routes (`/summary`) are declared before the
 * `/:id` routes so they win.
 */
@Controller('invoices')
@UseGuards(PermissionGuard)
export class InvoiceController {
  constructor(private readonly invoiceService: InvoiceService) {}

  /** Create an invoice from selected outstanding order records. */
  @Post()
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_CREATE)
  @Audit({
    module: AuditModule.INVOICE,
    action: AuditAction.CREATE,
    description: 'Created an invoice',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Body() dto: CreateInvoiceDto,
  ) {
    return this.invoiceService.create(
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  /** List invoices (paginated, with filters). Scoped to the active branch. */
  @Get()
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_LIST)
  list(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: ListInvoicesDto,
  ) {
    return this.invoiceService.list(tenantId, profile.branchId, query);
  }

  /** Summary-card totals over the same scoped dataset the list paginates. */
  @Get('summary')
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_LIST)
  summary(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: InvoiceSummaryQueryDto,
  ) {
    return this.invoiceService.summary(tenantId, profile.branchId, query);
  }

  /** Fetch one invoice with its source orders + payment history. */
  @Get(':id')
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_LIST)
  getOne(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.invoiceService.getOne(id, tenantId);
  }

  /** List an invoice's payment history (newest first). */
  @Get(':id/payments')
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_LIST)
  payments(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.invoiceService.paymentHistory(id, tenantId);
  }

  /**
   * Render a B2B invoice as a Referral Invoice PDF with the chosen template and
   * stream it back (`application/pdf`). Uses a library-specific response so the
   * `ResponseInterceptor` does not wrap the binary in the JSON envelope (same as
   * `POST /orders/:id/print`). Printing reuses the invoice-list permission.
   * Refused for a cancelled invoice and for a non-B2B invoice.
   */
  @Post(':id/print')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_LIST)
  @Audit({
    module: AuditModule.INVOICE,
    action: AuditAction.OTHER,
    description: 'Printed a referral invoice',
  })
  async print(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Body() dto: PrintInvoiceDto,
    @Res() res: Response,
  ): Promise<void> {
    const { pdf, invoiceNo } = await this.invoiceService.print(
      id,
      tenantId,
      profile.branchId,
      dto.templateId,
    );
    // The invoice number is tenant-configurable text: keep only file-name-safe
    // characters so it cannot break out of the header value.
    const safeNo = invoiceNo.replace(/[^A-Za-z0-9._-]/g, '_') || id;
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="invoice-${safeNo}.pdf"`,
    );
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /** Record an invoice or TDS receipt against an invoice. */
  @Post(':id/receive-payment')
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_RECEIVE_PAYMENT)
  @Audit({
    module: AuditModule.INVOICE,
    action: AuditAction.UPDATE,
    description: 'Recorded an invoice/TDS receipt',
  })
  receivePayment(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: ReceiveInvoicePaymentDto,
  ) {
    return this.invoiceService.receivePayment(
      id,
      tenantId,
      profile.branchId,
      personId,
      dto,
    );
  }

  /**
   * Revert a single invoice receipt (Finance → Payments "Revert" action). Reverses
   * only this receipt and recomputes the invoice's paid/outstanding/status; the
   * reverted row stays visible in the ledger's "Reverted" tab.
   */
  @Post(':id/payments/:paymentId/revert')
  @RequirePermission(PERMISSION_KEYS.FIN_PAYMENTS_CANCEL_INVOICE)
  @Audit({
    module: AuditModule.INVOICE,
    action: AuditAction.UPDATE,
    description: 'Reverted an invoice receipt',
  })
  revertPayment(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Param('paymentId') paymentId: string,
    @Body() dto: RevertInvoicePaymentDto,
  ) {
    return this.invoiceService.revertPayment(
      id,
      paymentId,
      tenantId,
      personId,
      dto.reason,
    );
  }

  /** Cancel an invoice with a mandatory reason (blocked once payments exist). */
  @Post(':id/cancel')
  @RequirePermission(PERMISSION_KEYS.FIN_INVOICE_CANCEL)
  @Audit({
    module: AuditModule.INVOICE,
    action: AuditAction.UPDATE,
    description: 'Cancelled an invoice',
  })
  cancel(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('id') id: string,
    @Body() dto: CancelInvoiceDto,
  ) {
    return this.invoiceService.cancel(id, tenantId, personId, dto);
  }
}
