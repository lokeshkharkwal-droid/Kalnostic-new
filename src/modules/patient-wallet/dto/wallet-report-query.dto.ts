import { IsOptional, IsUUID, Matches } from 'class-validator';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Shared query DTO for the patient-wallet reports (statement / branch summary /
 * cross-branch usage / outstanding). All filters are optional; `from`/`to` bound
 * the entry date, `branchId` scopes to one branch, `patientId` to one patient.
 */
export class WalletReportQueryDto {
  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(ISO_DATE, { message: 'Use YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsUUID()
  patientId?: string;
}
