import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { RawString } from '../../../common/decorators/raw-string.decorator';

/** Postgres text cannot store a NUL character; without this check it fails as a 500. */
// eslint-disable-next-line no-control-regex -- matching the NUL character is the whole point
const NO_NUL = /^[^\u0000]*$/;
const noNulMessage = (field: string) => ({
  message: `${field} must not contain a NUL (null) character`,
});

/**
 * Body for `POST /lab-reports/:id/provisional` (CR-04 Provisional Report). The note is
 * mandatory: it prints on the provisional report and tells the reader why the result is
 * preliminary. `nextUpdateText` is an optional free-text hint ("Culture result expected in
 * 48 hours") printed as "Next update expected". Neither may contain a NUL character.
 */
export class ReleaseProvisionalDto {
  @RawString()
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  @Matches(NO_NUL, noNulMessage('note'))
  note: string;

  @IsOptional()
  @RawString()
  @IsString()
  @MaxLength(200)
  @Matches(NO_NUL, noNulMessage('nextUpdateText'))
  nextUpdateText?: string;
}
