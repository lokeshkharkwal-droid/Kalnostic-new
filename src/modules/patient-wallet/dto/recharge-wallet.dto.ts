import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { PaymentMode } from '@prisma/client';
import { roundToTwoDecimalPlacesTransform } from '../../../common/utils';

/**
 * Front-desk recharge/withdraw payment modes. The wallet's own balance (`WALLET`)
 * and the online gateway (`ONLINE`) are never offered here — a recharge is money
 * physically received at the counter, a withdrawal money physically returned.
 */
export const WALLET_FRONTDESK_MODES: PaymentMode[] = [
  PaymentMode.CASH,
  PaymentMode.CARD,
  PaymentMode.CREDIT,
  PaymentMode.UPI,
  PaymentMode.BANK_TRANSFER,
];

/**
 * Body for `POST /patient-wallets/:id/recharge` — add funds (a CREDIT entry).
 * `amount` is in rupees (max 2dp) and must be positive; `paymentMode` records how
 * the money was received; `reference` is required for every non-cash mode.
 */
export class RechargeWalletDto {
  @Transform(roundToTwoDecimalPlacesTransform)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  /** How the money was received at the front desk (cash/card/UPI/…). */
  @IsIn(WALLET_FRONTDESK_MODES, { message: 'Choose a front-desk payment mode' })
  paymentMode: PaymentMode;

  /** External reference (receipt no. / UPI txn id) — required for non-cash modes. */
  @ValidateIf((o: RechargeWalletDto) => o.paymentMode !== PaymentMode.CASH)
  @IsString()
  @IsNotEmpty({ message: 'Reference is required for non-cash modes' })
  @MaxLength(255)
  reference?: string;

  /** Optional free-text note stored on the ledger entry. */
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  comment?: string;
}
