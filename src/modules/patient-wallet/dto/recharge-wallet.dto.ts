import { Transform } from 'class-transformer';
import {
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { roundToTwoDecimalPlacesTransform } from '../../../common/utils';

/**
 * Body for `POST /patient-wallets/:id/recharge` — add funds (a CREDIT entry).
 * `amount` is in rupees (max 2dp) and must be positive.
 */
export class RechargeWalletDto {
  @Transform(roundToTwoDecimalPlacesTransform)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  /** Optional external reference (receipt no. / UPI txn id). */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reference?: string;

  /** Optional free-text note stored on the ledger entry. */
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  comment?: string;
}
