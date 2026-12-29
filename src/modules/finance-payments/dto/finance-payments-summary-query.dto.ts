import {
  IsDateString,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { Transform, TransformFnParams } from 'class-transformer';
import { PaymentMode } from '@prisma/client';

/** Payment-type filter values (Direct order payment vs. Invoice receipt). */
export const PAYMENT_LEDGER_TYPES = ['DIRECT', 'INVOICE'] as const;
export type PaymentLedgerTypeFilter = (typeof PAYMENT_LEDGER_TYPES)[number];

/** Ledger status filter values. */
export const PAYMENT_LEDGER_STATUSES = [
  'COMPLETED',
  'CANCELLED',
  'REFUNDED',
  'REVERTED',
] as const;
export type PaymentLedgerStatusFilter =
  (typeof PAYMENT_LEDGER_STATUSES)[number];

/**
 * Shared filters for the Finance → Payments **summary** (KPI cards) endpoint.
 * The records endpoint extends this with pagination. All fields optional; the
 * tenant is taken from context, never the query. Note: the summary computes the
 * full mode/cancelled/refunded breakdown, so it **ignores** `mode` and `status`
 * (they only apply to the records list).
 */
export class FinancePaymentsSummaryQueryDto {
  /** Restrict to one branch (validated against the caller's tenant). Omit for all branches. */
  @IsOptional()
  @IsUUID()
  branchId?: string;

  /**
   * Multi-branch filter (comma-separated branch ids). Scopes BOTH Direct and
   * Invoice rows to these branches (combined) and takes precedence over the single
   * `branchId`. Each is still AND-scoped to the caller's tenant, so a foreign id
   * matches no rows. Empty/omitted = all tenant branches (this page is tenant-wide).
   */
  @IsOptional()
  @Transform(({ value }: TransformFnParams): string[] | undefined => {
    if (typeof value === 'string') {
      return value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return value as string[] | undefined;
  })
  @IsUUID('all', { each: true })
  branchIds?: string[];

  /** Inclusive lower bound on the payment transaction date (ISO date/datetime). */
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  /** Inclusive upper bound on the payment transaction date (ISO date/datetime). */
  @IsOptional()
  @IsDateString()
  dateTo?: string;

  /** Free-text search over payment id, bill/order id, invoice no, customer name and mobile. */
  @IsOptional()
  @IsString()
  search?: string;

  /** Payment mode (records list only — ignored by the summary). */
  @IsOptional()
  @IsEnum(PaymentMode)
  mode?: PaymentMode;

  /** Direct vs Invoice. */
  @IsOptional()
  @IsIn(PAYMENT_LEDGER_TYPES)
  type?: PaymentLedgerTypeFilter;

  /** Ledger status (records list only — ignored by the summary). */
  @IsOptional()
  @IsIn(PAYMENT_LEDGER_STATUSES)
  status?: PaymentLedgerStatusFilter;

  /** Referral panel id (B2B). */
  @IsOptional()
  @IsUUID()
  referralPanelId?: string;

  /** Referring doctor id. */
  @IsOptional()
  @IsUUID()
  referredByDoctorId?: string;

  /** Internal referral user id. */
  @IsOptional()
  @IsUUID()
  internalReferralId?: string;

  /** External referral user id. */
  @IsOptional()
  @IsUUID()
  externalReferralId?: string;

  /** Actor (`Person.id`) responsible for the transaction. */
  @IsOptional()
  @IsUUID()
  userId?: string;

  /**
   * Service-section scope for combined branches. Narrows **Direct** (order)
   * payments to one section (mirrors `OrderService.buildOrderWhere`): a child
   * sub-order of that section, or a standalone order carrying that section's
   * items. Invoice receipts are never section-scoped (an invoice can bundle
   * both sections), so they are unaffected. Applied only when present — the
   * unscoped ("All") query is unchanged.
   */
  @IsOptional()
  @IsIn(['DIAGNOSTICS', 'RADIOLOGY'])
  section?: 'DIAGNOSTICS' | 'RADIOLOGY';
}
