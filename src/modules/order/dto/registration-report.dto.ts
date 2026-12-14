import { IsIn } from 'class-validator';

/**
 * The five Registration › Reports — the same reports as Finance › Reports, served
 * only as their Userwise view and only for the caller's own records.
 */
export const REGISTRATION_REPORT_KINDS = [
  'billing',
  'collection',
  'outstanding',
  'refund',
  'cancel',
] as const;

/** One of {@link REGISTRATION_REPORT_KINDS}. */
export type RegistrationReportKind = (typeof REGISTRATION_REPORT_KINDS)[number];

/** Route params of `GET /registration-reports/:report/…` (400 on any other value). */
export class RegistrationReportParamDto {
  @IsIn(REGISTRATION_REPORT_KINDS)
  report!: RegistrationReportKind;
}
