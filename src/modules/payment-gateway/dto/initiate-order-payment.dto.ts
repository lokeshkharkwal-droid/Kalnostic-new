import { PaymentGatewayProvider } from '@prisma/client';
import { IsEnum, IsNumber, IsOptional, IsUUID, Min } from 'class-validator';
import { Transform } from 'class-transformer';
import { roundToTwoDecimalPlacesTransform } from '../../../common/utils';

/**
 * Start an online gateway payment against an order (staff-initiated). The
 * tenant/branch come from the caller's JWT — never the body. `amount` is
 * optional: when omitted the full outstanding balance is collected; when given
 * it is validated against the pending balance server-side (overpayment guard).
 */
export class InitiateOrderPaymentDto {
  @IsUUID()
  orderId: string;

  @IsEnum(PaymentGatewayProvider)
  provider: PaymentGatewayProvider;

  /** Optional partial amount (rupees, ≤ 2dp). Defaults to the full outstanding. */
  @IsOptional()
  @Transform(roundToTwoDecimalPlacesTransform)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount?: number;
}
