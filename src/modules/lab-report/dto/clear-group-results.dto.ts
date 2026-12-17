import { IsNotEmpty, IsString, MaxLength, Matches } from 'class-validator';

/** Postgres text cannot store a NUL character; without this check it fails as a 500. */
// eslint-disable-next-line no-control-regex -- matching the NUL character is the whole point
const NO_NUL = /^[^\u0000]*$/;

/**
 * Body of `POST /lab-reports/:id/clear-group-results` (CR-04 v4.0 Clear Results): the result group whose values are emptied.
 * The name is the free-text `groupName` of the parameters, matched as text; the tenant, branch and report come from the request.
 */
export class ClearGroupResultsDto {
  /** The group to clear, exactly as the screen shows it. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  @Matches(NO_NUL, { message: 'groupName must not contain NUL' })
  groupName: string;
}
