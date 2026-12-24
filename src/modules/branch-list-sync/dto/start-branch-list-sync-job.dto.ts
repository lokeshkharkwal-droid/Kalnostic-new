import {
  ArrayUnique,
  IsArray,
  IsEnum,
  IsOptional,
  IsUUID,
} from 'class-validator';
import { BranchListSyncKind } from '@prisma/client';

/**
 * Start payload for a background "Sync from Master Data" job. The sync always does
 * a full reconcile (add/update/delete) of the target list against Branch Master
 * Data; `listId` picks the pricing list (omit = the branch's Walk-in list). The
 * tenant + active branch come from the JWT (never the body).
 */
export class StartBranchListSyncJobDto {
  @IsOptional()
  @IsUUID()
  listId?: string;
}

/**
 * Start payload for the cross-branch "Import / Sync All List" → Sync job
 * (`POST /lab-list-sync/bulk`). Reconciles several (or all) of a branch's lists
 * of one `kind` in a single job. `branchId` is optional: omitted = the caller's
 * active branch (Branch Admin); present = an explicit branch validated against
 * the caller's tenant (Business Admin, cross-branch). `listIds` omitted/empty =
 * every list of that kind for the branch.
 */
export class StartBulkListSyncJobDto {
  /** Target branch. Omit = active branch (JWT); present = validated against tenant. */
  @IsOptional()
  @IsUUID()
  branchId?: string;

  /** Which list kind to reconcile (lab tests vs lab panels). */
  @IsEnum(BranchListSyncKind)
  kind!: BranchListSyncKind;

  /** Lists to reconcile; omit/empty = every list of this kind for the branch. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  listIds?: string[];
}
