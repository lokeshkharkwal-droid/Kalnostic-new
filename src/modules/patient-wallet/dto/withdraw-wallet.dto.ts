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
 * Body for `POST /patient-wallets/:id/withdraw` — manually remove funds (a
 * WITHDRAWAL entry). `amount` is in rupees (max 2dp), positive, and may not
 * exceed the available balance (the service enforces it).
 */
export class WithdrawWalletDto {
  @Transform(roundToTwoDecimalPlacesTransform)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  comment?: string;
}
