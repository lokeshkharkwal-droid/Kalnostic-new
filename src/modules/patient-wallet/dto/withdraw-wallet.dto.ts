import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { PaymentMode } from '@prisma/client';
import { roundToTwoDecimalPlacesTransform } from '../../../common/utils';
import { WALLET_FRONTDESK_MODES } from './recharge-wallet.dto';

/**
 * Body for `POST /patient-wallets/:id/withdraw` — manually remove funds (a
 * WITHDRAWAL entry). `amount` is in rupees (max 2dp), positive, and may not exceed
 * the available balance (the service enforces it). `reason` is MANDATORY (why the
 * money left the wallet); `paymentMode` records how it was returned. No reference.
 */
export class WithdrawWalletDto {
  @Transform(roundToTwoDecimalPlacesTransform)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  /** How the money was returned to the patient (cash/card/…). */
  @IsIn(WALLET_FRONTDESK_MODES, { message: 'Choose a front-desk payment mode' })
  paymentMode: PaymentMode;

  /** Why the withdrawal is made — required (patient asked, wrong amount, etc.). */
  @IsString()
  @IsNotEmpty({ message: 'A reason is required for a withdrawal' })
  @MaxLength(255)
  reason: string;

  /** Optional free-text note stored on the ledger entry. */
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  comment?: string;
}
