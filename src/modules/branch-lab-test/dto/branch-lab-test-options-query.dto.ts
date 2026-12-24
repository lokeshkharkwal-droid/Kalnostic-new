import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { ToBoolean } from '../../../common/decorators/to-boolean.decorator';

/**
 * Query DTO for the lightweight `GET /branch-lab-tests/options` endpoint (id +
 * name only), used by searchable, paginated selectors across the app (the
 * Create-Order page, finance report filters, accession, lab adapters, order
 * console). The active branch is resolved from the JWT profile (never the
 * body), so there is no `branchId` here.
 *
 * - `search` — case-insensitive match against the branch lab test `testName`.
 * - `page` / `limit` (inherited) — offset pagination. When `page` is omitted the
 *   endpoint returns the full `{ id, name }[]` array; when supplied it returns a
 *   paginated `{ data, total, page, limit }` envelope.
 * - `preferredOnly` — when true AND `search` is empty, narrows results to
 *   `isPreferenceTest: true`. Opt-in and defaults to false so every existing
 *   caller keeps seeing the full catalogue unchanged; only the Create-Order
 *   picker's unsearched view should pass this.
 * - `includeAka` — when true, `search` also matches the test's AKA ("also
 *   known as") name, not just `testName`. Opt-in for the same reason as
 *   `preferredOnly`: other pickers keep their name-only search unchanged.
 * - `includeSampleInfo` — when true, each option also carries the test's
 *   `usefulFor` (Notes → Useful For, rich-text HTML) and its shown sample's
 *   `sampleHandlingInstructions` (read live from Master Data, not the list
 *   copy's Sync snapshot), for the Create-Order Diagnostic Items sample
 *   popup. Opt-in so the other pickers sharing this endpoint keep their lean
 *   payload.
 */
export class BranchLabTestOptionsQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  search?: string;

  /** Which pricing list to load options from. Omitted = the branch's Walk-in list. */
  @IsOptional()
  @IsUUID()
  listId?: string;

  /** Narrow the unsearched view to preference tests only (Create-Order picker). */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  preferredOnly?: boolean;

  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  includeAka?: boolean;

  /** Also return `usefulFor` + `sampleHandlingInstructions` per option (Create-Order). */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  includeSampleInfo?: boolean;

  /**
   * Opt-in: include inactive (but never deleted) records. Omitted/false keeps
   * the default of active-only, so other pickers sharing this endpoint are
   * unchanged. Used by the Order Console filters.
   */
  @IsOptional()
  @ToBoolean()
  @IsBoolean()
  includeInactive?: boolean;
}
