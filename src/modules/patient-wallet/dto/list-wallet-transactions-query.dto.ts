import { IsEnum, IsIn, IsOptional, Matches } from 'class-validator';
import { PatientWalletTransactionType } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Query DTO for `GET /patient-wallets/:id/transactions` — the wallet's ledger
 * history, newest first by default. Filter by type (Credit / Payment / Withdrawal
 * / Refund) and a date range; `sort` flips the order (Display Order).
 */
export class ListWalletTransactionsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(PatientWalletTransactionType)
  type?: PatientWalletTransactionType;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort?: 'asc' | 'desc';
}
