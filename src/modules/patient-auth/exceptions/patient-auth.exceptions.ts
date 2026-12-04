import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 401 — vague invalid-credentials error (never reveals which identifier exists). */
export class PatientInvalidCredentialsException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_INVALID_CREDENTIALS',
      'Invalid credentials, or the account is unavailable. Contact your lab if you cannot sign in.',
      {},
      HttpStatus.UNAUTHORIZED,
    );
  }
}

/**
 * 409 — enabling or resetting a patient's portal login was refused because her record is linked
 * to a STAFF member's account. Giving that account a patient login would let the staff password
 * open the patient's records, and a reset would overwrite the staff password. Nothing is changed.
 */
export class PatientLinkedToStaffAccountException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_LINKED_TO_STAFF_ACCOUNT',
      "This patient is linked to a staff member's account, so a portal login was not enabled or reset. Nothing was changed.",
      { patientId },
      HttpStatus.CONFLICT,
    );
  }
}

/** 423 — patient account locked after too many failed attempts. */
export class PatientAccountLockedException extends KaltrosException {
  constructor(lockedUntil: Date) {
    super(
      'PATIENT_ACCOUNT_LOCKED',
      'Account is temporarily locked due to failed login attempts',
      { lockedUntil: lockedUntil.toISOString() },
      HttpStatus.LOCKED,
    );
  }
}

/** 403 — the underlying person record is inactive. */
export class PatientAccountInactiveException extends KaltrosException {
  constructor(personId: string) {
    super(
      'PATIENT_ACCOUNT_INACTIVE',
      'This account is inactive',
      { personId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 403 — authenticated identity has no patient record at any business (no
 * portal access). Staff must enable login via the credential-issuance endpoint.
 */
export class PatientNoLoginAccessException extends KaltrosException {
  constructor(personId: string) {
    super(
      'PATIENT_NO_LOGIN_ACCESS',
      'This account is not enrolled for patient-portal access',
      { personId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/** 401 — bootstrap token missing, malformed, wrong type, or expired. */
export class PatientInvalidBootstrapTokenException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_INVALID_BOOTSTRAP_TOKEN',
      'Invalid or expired login session. Please log in again.',
      {},
      HttpStatus.UNAUTHORIZED,
    );
  }
}

/** 403 — chosen tenant is not one the person is a patient of. */
export class PatientTenantNotSelectableException extends KaltrosException {
  constructor(tenantId: string) {
    super(
      'PATIENT_TENANT_NOT_SELECTABLE',
      'You do not have patient access at the selected business',
      { tenantId },
      HttpStatus.FORBIDDEN,
    );
  }
}

/** 401 — refresh token missing, used, revoked, expired, or not a patient token. */
export class PatientInvalidRefreshTokenException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_INVALID_REFRESH_TOKEN',
      'Invalid or expired refresh token',
      {},
      HttpStatus.UNAUTHORIZED,
    );
  }
}

/** 403 — temp-password session tried to reach a route other than change-password. */
export class PatientPasswordChangeRequiredException extends KaltrosException {
  constructor() {
    super(
      'PATIENT_PASSWORD_CHANGE_REQUIRED',
      'You must set a new password before continuing',
      {},
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 409 — a new patient identity could not be created because its phone, email or
 * generated username was taken by another identity at the same moment. Nothing was
 * written; the staff action can simply be repeated.
 */
export class PatientLoginIdentityConflictException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_LOGIN_IDENTITY_CONFLICT',
      'The login could not be created because its identifier was just taken. Please try again.',
      { patientId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — two requests tried to give the same patient its first identity at the same
 * moment and the other one won, so this attempt was rolled back. The credential
 * service retries on its own (the patient now has an identity and is simply reused);
 * this reaches a caller only if the patient is still contended after every retry.
 */
export class PatientIdentityRaceException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_LOGIN_IN_PROGRESS',
      'Another request is creating this patient’s login right now. Please try again.',
      { patientId },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 422 — kept for backward compatibility. A patient with no usable identifier now
 * gets a generated username instead, so the credential service no longer throws it.
 */
export class PatientHasNoLoginIdentifierException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_HAS_NO_LOGIN_IDENTIFIER',
      'Patient has no mobile or email to use as a login identifier',
      { patientId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
