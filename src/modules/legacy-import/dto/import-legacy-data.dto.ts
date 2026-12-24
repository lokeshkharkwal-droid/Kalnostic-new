import { Type } from 'class-transformer';
import { IsInt, IsPositive } from 'class-validator';

/**
 * Body of the SiteAdmin "Import from Legacy Data" request: the source
 * EzHealthTrack business (tenant) id to import from. The target Kalnostics
 * business is the `:id` in the route, not the body.
 */
export class ImportLegacyDataDto {
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  legacyTenantId: number;
}
