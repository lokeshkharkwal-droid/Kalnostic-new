import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — patient not found within the tenant. */
export class PatientNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'PATIENT_NOT_FOUND',
      'Patient not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — another active patient in this tenant already uses this mobile number. */
export class PatientMobileConflictException extends KaltrosException {
  constructor(mobile: string) {
    super(
      'PATIENT_MOBILE_CONFLICT',
      'A patient with this mobile number already exists',
      { mobile },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — an edit tried to turn a REGISTERED patient (`CREATED`) back into a `DRAFT`. A draft is
 * hidden in the portal, so she would be locked out of her own portal login. A patient only goes
 * from draft to registered, never back.
 */
export class PatientCannotBecomeDraftException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_CANNOT_BECOME_DRAFT',
      'A registered patient cannot be turned back into a draft. Nothing was changed.',
      { patientId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — an edit of a patient's mobile asked for a number that already belongs to ANOTHER
 * person's account (an identity or a login: a patient of another lab, a staff member, or a deleted
 * account). The whole edit is refused and nothing is saved, so a patient record never carries a
 * number that opens, or messages, someone else. A number held by the patient's OWN account is
 * not a conflict.
 */
export class PatientMobileHeldByAnotherAccountException extends KaltrosException {
  constructor(mobile: string) {
    super(
      'PATIENT_MOBILE_HELD_BY_ANOTHER_ACCOUNT',
      "This mobile number already belongs to another person's account, so it was not saved. Nothing was changed.",
      { mobile },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the email address already belongs to a DIFFERENT person/patient. Email is
 * a Person-level global de-dup key (like phone): the same person may reuse their
 * email across tenants, but two different patients may never share one.
 */
export class PatientEmailConflictException extends KaltrosException {
  constructor(email: string) {
    super(
      'PATIENT_EMAIL_CONFLICT',
      'A patient with this email address already exists',
      { email },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — a patient write hit a unique constraint we couldn't classify as a
 * mobile/UMID conflict (e.g. a DB-level partial unique index whose P2002 carries
 * no `meta.target`). Surfaced as a clean conflict instead of leaking a raw 500.
 */
export class PatientWriteConflictException extends KaltrosException {
  constructor(context: Record<string, unknown> = {}) {
    super(
      'PATIENT_WRITE_CONFLICT',
      'This patient conflicts with an existing record',
      context,
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the mobile number already belongs to a patient in a DIFFERENT tenant
 * (resolved via the globally-unique `Person.phone`). A new patient must NOT be
 * created on that number here; the caller must instead confirm and reuse the
 * existing identity via `POST /patients/import-from-person`. Carries the shared
 * `personId` so the frontend can drive the confirmation → import flow.
 */
export class PatientCrossTenantExistsException extends KaltrosException {
  constructor(personId: string) {
    super(
      'PATIENT_EXISTS_IN_OTHER_TENANT',
      'This mobile number belongs to a patient registered at another business',
      { personId },
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — no platform-level `Person` exists for the given id (import source). */
export class PersonNotFoundException extends KaltrosException {
  constructor(id: string) {
    super('PERSON_NOT_FOUND', 'Person not found', { id }, HttpStatus.NOT_FOUND);
  }
}

/** 400 — a UMID is required (the branch's patient id format is NONE / manual). */
export class PatientUmIdRequiredException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_UMID_REQUIRED',
      'A UMID is required for this patient',
      {},
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 409 — another patient already uses this UMID (globally-unique). */
export class PatientUmIdConflictException extends KaltrosException {
  constructor(umId: string) {
    super(
      'PATIENT_UMID_CONFLICT',
      'A patient with this UMID already exists',
      { umId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — could not allocate a unique UMID after several attempts (persistent
 * collisions on the auto-increment sequence). Retryable.
 */
export class UmIdGenerationConflictException extends KaltrosException {
  constructor(attempts: number) {
    super(
      'UMID_GENERATION_CONFLICT',
      'Could not generate a unique UMID, please retry',
      { attempts },
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — medical-history record not found for the given patient/tenant. */
export class MedicalHistoryNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'MEDICAL_HISTORY_NOT_FOUND',
      'Medical history record not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 404 — family link not found for the given anchor patient/tenant. */
export class FamilyLinkNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'FAMILY_LINK_NOT_FOUND',
      'Family member link not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 404 — patient document / consent record not found for the given patient/tenant. */
export class PatientDocumentNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'PATIENT_DOCUMENT_NOT_FOUND',
      'Patient document not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 403 — the patient is registered at a different branch than the caller's
 * active branch. Patient details may only be edited or deleted from the
 * patient's own registration branch (or by a tenant-level profile).
 */
export class PatientOtherBranchException extends KaltrosException {
  constructor(id: string, patientBranchId: string, activeBranchId: string) {
    super(
      'PATIENT_OTHER_BRANCH',
      'This patient is registered at another branch — edit them there',
      { id, patientBranchId, activeBranchId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 400 — a patient document must carry exactly one source: an uploaded file
 * (`documentUrl`) or consent form content written in the app (`contentHtml`).
 * Raised when neither or both are sent.
 */
export class PatientDocumentSourceException extends KaltrosException {
  constructor(reason: 'missing' | 'both') {
    super(
      'PATIENT_DOCUMENT_SOURCE_INVALID',
      reason === 'missing'
        ? 'Upload a file or write the consent form content'
        : 'A document is either an uploaded file or a created consent form, not both',
      { reason },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * 400 — an update tried to turn an uploaded document into a created consent
 * form or the other way round (or to send the other kind's field).
 */
export class PatientDocumentKindChangeException extends KaltrosException {
  constructor(id: string, kind: 'UPLOADED' | 'CREATED') {
    super(
      'PATIENT_DOCUMENT_KIND_CHANGE',
      kind === 'CREATED'
        ? 'This consent form was created in the app — edit its content instead of uploading a file'
        : 'This is an uploaded document — its content cannot be written in the app',
      { id, kind },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * 400 — consent-only fields (`contentHtml`, `validUpto`,
 * `consentFormTemplateId`) were sent for a non-CONSENT (Documents tab) row.
 */
export class PatientDocumentConsentFieldsException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_DOCUMENT_CONSENT_FIELDS_NOT_ALLOWED',
      'Consent form content, validity and template apply to consent forms only',
      undefined,
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 400 — a created consent form's content shows no text (e.g. `<p>&nbsp;</p>`). */
export class PatientConsentContentEmptyException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_CONSENT_CONTENT_EMPTY',
      'Consent form content cannot be blank',
      undefined,
      HttpStatus.BAD_REQUEST,
    );
  }
}

/**
 * 400 — only a consent form CREATED in the app prints through the "Patient
 * Consent Form" template; an uploaded copy is opened as its own file instead.
 */
export class PatientConsentNotPrintableException extends KaltrosException {
  constructor(id: string) {
    super(
      'PATIENT_CONSENT_NOT_PRINTABLE',
      'Only a consent form created in the app can be printed with a template — open the uploaded file instead',
      { id },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 400 — the chosen print template is not a "Patient Consent Form" template. */
export class PatientConsentPrintTemplateTypeException extends KaltrosException {
  constructor(templateId: string, type: string) {
    super(
      'PATIENT_CONSENT_PRINT_TEMPLATE_TYPE',
      'Choose a "Patient Consent Form" print template',
      { templateId, type },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 400 — the chosen "Patient Consent Form" print template is switched off. */
export class PatientConsentPrintTemplateInactiveException extends KaltrosException {
  constructor(templateId: string) {
    super(
      'PATIENT_CONSENT_PRINT_TEMPLATE_INACTIVE',
      'This print template is inactive',
      { templateId },
      HttpStatus.BAD_REQUEST,
    );
  }
}
