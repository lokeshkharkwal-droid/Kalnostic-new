import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** Most choices one request may carry (an order has far fewer lines; stops absurdly large bodies). */
export const MAX_SYNC_CHOICES = 500;

/** What to do with a test that is not in the order's new pricing list. */
export enum PriceSyncDecision {
  /** Keep the test on the order at the price already stored on its line. */
  CONTINUE = 'CONTINUE',
  /** Remove the test from the order (only where the lab's status allows it). */
  DELETE = 'DELETE',
}

/** The user's choice for one off-list order line. */
export class PriceSyncDecisionDto {
  @IsUUID()
  orderItemId: string;

  @IsEnum(PriceSyncDecision)
  decision: PriceSyncDecision;
}

/**
 * Body of both `POST /orders/:id/price-sync/preview` (a dry run: nothing is saved) and
 * `POST /orders/:id/price-sync` (applies it). The server decides which lines are
 * re-priced and which are off-list; the body only carries the user's choices.
 * Never carries tenant / branch: those come from the request context.
 */
export class ApplyPriceSyncDto {
  /**
   * The `contextKey` of the preview the user was shown. Optional (an older client may omit it): when present and the order no longer
   * matches it, Apply is refused with 409 `ORDER_PRICE_SYNC_STALE`. Ignored by the preview.
   */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  expectedContextKey?: string;

  /**
   * One Delete / Continue choice per off-list line. Apply requires a choice for every
   * off-list line; the preview treats a missing choice as Continue.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SYNC_CHOICES)
  @ValidateNested({ each: true })
  @Type(() => PriceSyncDecisionDto)
  decisions?: PriceSyncDecisionDto[];

  /** Order lines whose manual (line) discount the user chose to clear. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SYNC_CHOICES)
  @IsUUID('all', { each: true })
  clearLineDiscountItemIds?: string[];

  /**
   * Clear the manual order-level discount. Read from the RAW body value: the global pipe's
   * implicit conversion would otherwise turn any text ("false", "no", "maybe") into `true`,
   * and this flag deletes a discount. Only a real JSON boolean is accepted.
   */
  @IsOptional()
  @Transform(
    ({ obj }: { obj: Record<string, unknown> }) => obj.clearOrderDiscount,
  )
  @IsBoolean()
  clearOrderDiscount?: boolean;
}
