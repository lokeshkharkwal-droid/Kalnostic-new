import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Body for the branch "Import Master Data" endpoints. `overrideBranchEditable`
 * maps to the Yes/No confirmation modal ("Do you want to override the
 * branch-editable fields as well?"):
 * - **Yes** (`true`) → full overwrite: update existing branch tests/panels with
 *   the latest Business Admin values **including** the branch-editable fields
 *   (price overrides, TAT, schedule, templates, workflow flags) and remove
 *   orphans.
 * - **No** (`false`, the default) → additive only: import brand-new tests/panels
 *   and leave every existing branch row and its branch-specific config untouched.
 */
export class ImportMasterDataDto {
  @IsOptional()
  @IsBoolean()
  overrideBranchEditable?: boolean;
}
