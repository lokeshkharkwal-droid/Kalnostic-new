import {
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * The inner usage-count payload the **stock** Subscription service sends (nested
 * under `data`): `BusinessFeature::getFeaturesCount` inputs plus the shared
 * `key`/`secret` it carries in the body (the stock `FeatureClient` puts creds in
 * the body, not headers — see {@link SubscriptionApiKeyGuard}). `key`/`secret` are
 * accepted here only so the strict validation pipe doesn't reject them; the guard
 * reads them, the service ignores them.
 */
export class BusinessFeatureCountDto {
  /** Shared key (stock service sends it in the body). */
  @IsOptional()
  @IsString()
  key?: string;

  /** Shared secret (stock service sends it in the body). */
  @IsOptional()
  @IsString()
  secret?: string;

  /** The integer business id the subscription service keys the client by. */
  @IsString()
  @Matches(/^\d+$/, { message: 'business_id must be a positive integer' })
  business_id: string;

  /** Inclusive period start (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm:ss`). */
  @IsOptional()
  @IsString()
  bill_period_from?: string;

  /** Inclusive period end (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm:ss`). */
  @IsOptional()
  @IsString()
  bill_period_to?: string;

  /** The feature codes to compute (defaults to the full catalogue when empty). */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayUnique()
  bill_features?: string[];
}

/**
 * Body for `POST /subscription/api/businessFeatureCount` (ports EzHealthTrack
 * `ApiController::actionBusinessFeatureCount`, which reads `$data['data'][...]`).
 *
 * The **stock** Subscription service's `FeatureClient` posts the **nested**
 * envelope `{ data: { key, secret, business_id, bill_period_from, bill_period_to,
 * bill_features } }` — so the fields are read from `data`. A **flat** shape (our
 * earlier contract) is also accepted as a fallback via the top-level fields, so
 * either caller works. The controller unwraps `data ?? <flat>` before computing.
 */
export class BusinessFeatureCountBodyDto {
  /** The stock-service envelope: all inputs (and creds) nested under `data`. */
  @IsOptional()
  @ValidateNested()
  @Type(() => BusinessFeatureCountDto)
  data?: BusinessFeatureCountDto;

  // ── Flat fallback (our earlier contract) ──
  @IsOptional()
  @IsString()
  key?: string;

  @IsOptional()
  @IsString()
  secret?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+$/, { message: 'business_id must be a positive integer' })
  business_id?: string;

  @IsOptional()
  @IsString()
  bill_period_from?: string;

  @IsOptional()
  @IsString()
  bill_period_to?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayUnique()
  bill_features?: string[];
}

/**
 * The structural shape the usage service needs to compute a feature count —
 * satisfied by both the nested inner DTO and the flat envelope, so the controller
 * can pass whichever the caller sent.
 */
export interface BusinessFeatureCountInput {
  business_id?: string;
  bill_period_from?: string;
  bill_period_to?: string;
  bill_features?: string[];
}
