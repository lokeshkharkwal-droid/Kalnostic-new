import { IsOptional, IsUUID } from 'class-validator';

/** Body for `POST /invoices/:id/print`. */
export class PrintInvoiceDto {
  /**
   * Which `referral_invoice` `PdfReportTemplate` to render with. The frontend
   * picker always sends the selected template id. Omit to use the Configuration
   * default for the Referral Invoice slot (else the tenant's first active
   * `referral_invoice` template).
   */
  @IsOptional()
  @IsUUID()
  templateId?: string;
}
