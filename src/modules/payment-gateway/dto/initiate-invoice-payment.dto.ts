import { PaymentGatewayProvider } from '@prisma/client';
import { IsEnum, IsNumber, IsOptional, IsUUID, Min } from 'class-validator';
import { Transform } from 'class-transformer';
import { roundToTwoDecimalPlacesTransform } from '../../../common/utils';

/**
 * Start an online gateway payment against a Finance invoice (e.g. a B2B Referring
 * Panel paying its own outstanding invoice from `/finance/invoices`). The
 * tenant/actor come from the caller's JWT — never the body. `amount` is optional:
 * when omitted the full **net** outstanding is collected; when given it is
 * validated against that balance server-side.
 */
export class InitiateInvoicePaymentDto {
  @IsUUID()
  invoiceId: string;

  @IsEnum(PaymentGatewayProvider)
  provider: PaymentGatewayProvider;

  /** Optional partial amount (rupees, ≤ 2dp). Defaults to the full net outstanding. */
  @IsOptional()
  @Transform(roundToTwoDecimalPlacesTransform)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount?: number;
}
