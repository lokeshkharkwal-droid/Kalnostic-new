import { AgeType, Gender, Salutation } from '@prisma/client';
import {
  buildConsentPrintVariables,
  consentDisplayName,
  ConsentPatient,
  fillConsentPlaceholders,
} from './consent-form.util';

const patient = (over: Partial<ConsentPatient> = {}): ConsentPatient => ({
  salutation: Salutation.MRS,
  firstName: 'Asha',
  middleName: null,
  lastName: 'Verma',
  dateOfBirth: new Date('1990-03-15T00:00:00Z'),
  age: 36,
  ageType: AgeType.YEARS,
  gender: Gender.FEMALE,
  umId: 'UM-77',
  mobile: '9000000001',
  email: 'asha@example.com',
  bloodGroup: null,
  addressLine1: '12 MG Road',
  ...over,
});

const today = new Date('2026-12-16T00:00:00Z');

describe('consent form utils', () => {
  it('display name is first + middle + last, no salutation (legacy full_name)', () => {
    expect(consentDisplayName(patient({ middleName: 'K' }))).toBe(
      'Asha K Verma',
    );
    expect(consentDisplayName(patient({ lastName: null }))).toBe('Asha');
  });

  it('fills the four legacy placeholders, every occurrence, in the tenant date format', () => {
    const html = fillConsentPlaceholders(
      '<p>I, {display_name} ({age}, {gender}), on {date}. {display_name} agrees.</p>',
      patient(),
      { dateFormat: 'DD-MM-YYYY', today },
    );
    expect(html).toBe(
      '<p>I, Asha Verma (36 Years, Female), on 16-12-2026. Asha Verma agrees.</p>',
    );
  });

  it('HTML-escapes the patient values and leaves other braces untouched', () => {
    const html = fillConsentPlaceholders(
      '<p>{display_name} {patient_name} {unknown}</p>',
      patient({ firstName: '<b>Al</b>', lastName: '& Co' }),
      { dateFormat: 'DD/MM/YYYY', today },
    );
    expect(html).toBe(
      '<p>&lt;b&gt;Al&lt;/b&gt; &amp; Co {patient_name} {unknown}</p>',
    );
  });

  it('falls back to the stored age when there is no date of birth', () => {
    const html = fillConsentPlaceholders(
      '{age}',
      patient({ dateOfBirth: null, age: 6, ageType: AgeType.MONTHS }),
      {
        dateFormat: 'DD/MM/YYYY',
        today,
      },
    );
    expect(html).toBe('6 Months');
  });

  it('builds the print variables: body as-is + consent fields + order-style patient tags', () => {
    const vars = buildConsentPrintVariables({
      patient: patient(),
      document: {
        name: 'Pre-op consent',
        contentHtml: '<p><strong>I agree</strong></p>',
        validUpto: new Date('2027-01-31T00:00:00Z'),
        documentDate: new Date('2026-12-16T00:00:00Z'),
      },
      branchName: 'Test1',
      dateFormat: 'DD/MM/YYYY',
      now: today,
    });
    expect(vars).toEqual({
      certificate_data: '<p><strong>I agree</strong></p>',
      document_name: 'Pre-op consent',
      valid_upto: '31/01/2027',
      consent_date: '16/12/2026',
      branch_name: 'Test1',
      patient_name: 'Asha Verma',
      patient_salutation: 'Mrs.',
      client_salutation: 'Mrs.',
      patient_age: '36 Years',
      patient_gender: 'Female',
      patient_um_id: 'UM-77',
      patient_mobile: '9000000001',
      patient_email: 'asha@example.com',
      patient_blood_group: '',
      patient_address1: '12 MG Road',
      patient_dob: '15/03/1990',
    });
  });

  it('prints a blank validity when none was set', () => {
    const vars = buildConsentPrintVariables({
      patient: patient(),
      document: {
        name: 'x',
        contentHtml: '<p>x</p>',
        validUpto: null,
        documentDate: today,
      },
      branchName: '',
      dateFormat: 'DD/MM/YYYY',
      now: today,
    });
    expect(vars.valid_upto).toBe('');
  });
});
