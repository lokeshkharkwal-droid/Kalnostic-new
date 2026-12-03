import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';
import { lowerCaseId } from '../utils/query-input.util';

/**
 * Query for the patient's lab-order list (`GET /patient-portal/lab-orders`).
 * Offset pagination (`page`/`limit`) comes from {@link PaginationQueryDto}.
 *
 * `patientId` narrows the list to one person (the "Viewing" family-member
 * dropdown). It is only ever INTERSECTED with the patients the session may view
 * — it can never widen the scope — so an id that is not the caller's own or a
 * linked family member's yields an empty list.
 */
export class ListPatientLabOrdersQueryDto extends PaginationQueryDto {
  /** Narrow to one viewable patient (self or a linked family member). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  patientId?: string;

  /** Free text over the order number, external order id and test/panel names. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  // A control character (a NUL byte above all) cannot be searched for and makes
  // the database reject the query, so it is refused up front with a clear 400.
  // eslint-disable-next-line no-control-regex -- this rule exists to REFUSE control characters
  @Matches(/^[^\u0000-\u001F\u007F]*$/, {
    message: 'search must not contain control characters',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  search?: string;

  /** Inclusive lower bound on the order date (ISO-8601 date). */
  @IsOptional()
  @IsDateString({ strict: true })
  dateFrom?: string;

  /** Inclusive upper bound on the order date (ISO-8601 date). */
  @IsOptional()
  @IsDateString({ strict: true })
  dateTo?: string;

  /**
   * Narrow the list to ONE business (the "Business" filter). Only ever
   * intersected with the businesses the person is enrolled in.
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => lowerCaseId(value))
  @IsUUID()
  tenantId?: string;
}
