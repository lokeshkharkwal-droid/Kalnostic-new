import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * Query DTO for `GET /patient-wallets/:id/transactions` — the wallet's ledger
 * history, newest first. Only pagination is supported.
 */
export class ListWalletTransactionsQueryDto extends PaginationQueryDto {}
