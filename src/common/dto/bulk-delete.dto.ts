import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsUUID,
} from 'class-validator';

/**
 * The rows picked with the "Delete Selected" checkboxes of a branch list. The
 * tenant and branch come from the JWT, never from here. The 500 cap matches the
 * lists' bulk edit; the frontend sends larger selections in batches.
 */
export class BulkDeleteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  ids: string[];
}

/** A selected row, as the confirmation popup names it. */
export interface BulkDeleteItem {
  id: string;
  name: string;
  code: string;
}

/** A selected row that must stay, with one readable sentence per linked record type. */
export interface BulkDeleteBlockedItem extends BulkDeleteItem {
  reasons: string[];
}

/** What a bulk delete WOULD do; nothing is changed. */
export interface BulkDeleteCheckResult {
  deletable: BulkDeleteItem[];
  blocked: BulkDeleteBlockedItem[];
  /** Ids that are not a live row of the caller's branch (e.g. already deleted). */
  missing: string[];
}

/** What a bulk delete did. */
export interface BulkDeleteResult {
  /** Ids that were deleted. */
  deleted: string[];
  blocked: BulkDeleteBlockedItem[];
  missing: string[];
}
