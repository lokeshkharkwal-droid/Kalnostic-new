import { Patient } from '@prisma/client';
import { genderLabel } from '../../../common/utils/gender-label.util';
import {
  patientPrintAgeDisplay,
  salutationLabel,
} from '../../../common/utils/patient-label.util';
import { formatTenantDate } from '../../../common/utils/tenant-date-format.util';
import { escapeHtml } from '../../pdf-report-template/services/pdf-document.util';

/** The patient fields a consent form reads (prefill placeholders + print tags). */
export type ConsentPatient = Pick<
  Patient,
  | 'salutation'
  | 'firstName'
  | 'middleName'
  | 'lastName'
  | 'dateOfBirth'
  | 'age'
  | 'ageType'
  | 'gender'
  | 'umId'
  | 'mobile'
  | 'email'
  | 'bloodGroup'
  | 'addressLine1'
>;

/**
 * The patient's name as the legacy consent form wrote it (`{display_name}` =
 * ezHealthTrack `full_name`): first, middle and last name, no salutation.
 */
export function consentDisplayName(p: ConsentPatient): string {
  return [p.firstName, p.middleName, p.lastName]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' ');
}

/**
 * Fill a consent form template's legacy placeholders for one patient — the
 * ezHealthTrack `ConsentFormController::actionBusinessTemplate` `strtr`:
 * `{display_name}`, `{age}`, `{gender}`, `{date}` (today). The template is
 * HTML, so every value is HTML-escaped before it is inserted. Any other
 * `{…}` text is left exactly as written.
 * @param content the template's (sanitized) rich-text body
 * @param patient the patient the form is for
 * @param opts `dateFormat` (tenant setting) and `today` — a tenant-local
 *   wall-clock instant (`toBranchLocalInstant`), read via UTC getters
 * @returns the body with the placeholders replaced
 */
export function fillConsentPlaceholders(
  content: string,
  patient: ConsentPatient,
  opts: { dateFormat: string; today: Date },
): string {
  const values: Record<string, string> = {
    display_name: consentDisplayName(patient),
    age: patientPrintAgeDisplay(
      patient.dateOfBirth ?? null,
      patient.age,
      patient.ageType,
      opts.today,
    ),
    gender: genderLabel(patient.gender),
    date: formatTenantDate(opts.today, opts.dateFormat),
  };
  return content.replace(
    /\{(display_name|age|gender|date)\}/g,
    (_whole, key: string) => escapeHtml(values[key] ?? ''),
  );
}

/**
 * Render data for the "Patient Consent Form" (`consent_form`) print template —
 * the legacy `generateConsentForm` fields, new-style:
 *  - `certificate_data` — the saved consent form body (legacy tag name; rich
 *    text, inserted unescaped — it was sanitized when stored, see
 *    `RICH_TEXT_KEYS` in template-render.service);
 *  - `document_name`, `valid_upto`, `consent_date`, `branch_name`;
 *  - the patient tags every order document uses (`patient_name`,
 *    `patient_salutation`, `client_salutation`, `patient_age`,
 *    `patient_gender`, `patient_um_id`, `patient_mobile`, `patient_email`,
 *    `patient_blood_group`, `patient_address1`, `patient_dob`) with the same
 *    values as `OrderService.patientVariables`.
 * The same flat map feeds both engines: `{tag}` (flat) and `{$tag}` (Latte).
 * @param input the consent form row, its patient, branch name and tenant
 *   date format; `now` is a tenant-local wall-clock instant (for the age)
 */
export function buildConsentPrintVariables(input: {
  patient: ConsentPatient;
  document: {
    name: string;
    contentHtml: string;
    validUpto: Date | null;
    documentDate: Date;
  };
  branchName: string;
  dateFormat: string;
  now: Date;
}): Record<string, string> {
  const { patient: p, document: d, dateFormat } = input;
  return {
    certificate_data: d.contentHtml,
    document_name: d.name,
    // `validUpto` is `@db.Date` and `documentDate` a date picked in the UI
    // (stored at UTC midnight) — both are calendar dates, so no timezone shift.
    valid_upto: d.validUpto ? formatTenantDate(d.validUpto, dateFormat) : '',
    consent_date: formatTenantDate(d.documentDate, dateFormat),
    branch_name: input.branchName,
    patient_name: consentDisplayName(p),
    patient_salutation: salutationLabel(p.salutation),
    client_salutation: salutationLabel(p.salutation),
    patient_age: patientPrintAgeDisplay(
      p.dateOfBirth ?? null,
      p.age,
      p.ageType,
      input.now,
    ),
    patient_gender: genderLabel(p.gender),
    patient_um_id: p.umId ?? '',
    patient_mobile: p.mobile ?? '',
    patient_email: p.email ?? '',
    patient_blood_group: p.bloodGroup ?? '',
    patient_address1: p.addressLine1 ?? '',
    patient_dob: p.dateOfBirth
      ? formatTenantDate(p.dateOfBirth, dateFormat)
      : '',
  };
}
