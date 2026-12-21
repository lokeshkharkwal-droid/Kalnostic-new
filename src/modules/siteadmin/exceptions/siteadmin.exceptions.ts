import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — siteadmin user not found. */
export class SiteAdminNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'SITEADMIN_NOT_FOUND',
      'SiteAdmin user not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — email already in use by another siteadmin. */
export class SiteAdminEmailTakenException extends KaltrosException {
  constructor(email: string) {
    super(
      'SITEADMIN_EMAIL_TAKEN',
      'A SiteAdmin with this email already exists',
      { email },
      HttpStatus.CONFLICT,
    );
  }
}

/** 401 — vague invalid-credentials error for siteadmin login. */
export class SiteAdminInvalidCredentialsException extends KaltrosException {
  constructor() {
    super(
      'SITEADMIN_INVALID_CREDENTIALS',
      'Invalid credentials',
      {},
      HttpStatus.UNAUTHORIZED,
    );
  }
}

/** 423 — siteadmin account locked after failed attempts. */
export class SiteAdminAccountLockedException extends KaltrosException {
  constructor(lockedUntil: Date) {
    super(
      'SITEADMIN_ACCOUNT_LOCKED',
      'Account is temporarily locked due to failed login attempts',
      { lockedUntil: lockedUntil.toISOString() },
      HttpStatus.LOCKED,
    );
  }
}

/** 403 — the super_owner cannot be created via API, demoted, or deactivated. */
export class SiteAdminCannotModifySuperOwnerException extends KaltrosException {
  constructor() {
    super(
      'SITEADMIN_CANNOT_MODIFY_SUPER_OWNER',
      'The super_owner account cannot be created, demoted, or deactivated',
      {},
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 400 — the password-reset challenge is unknown, already used, unverified, or
 * expired. Deliberately generic (no distinction between the cases) so it cannot
 * be used to probe which request ids / tokens exist.
 */
export class SiteAdminResetInvalidException extends KaltrosException {
  constructor() {
    super(
      'SITEADMIN_RESET_INVALID',
      'This password reset request is invalid or has expired. Please start again.',
      {},
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 400 — the submitted OTP is incorrect; `attemptsLeft` tells the client how many tries remain. */
export class SiteAdminResetInvalidOtpException extends KaltrosException {
  constructor(attemptsLeft: number) {
    super(
      'SITEADMIN_RESET_INVALID_OTP',
      `The OTP is incorrect. ${attemptsLeft} attempt(s) remaining.`,
      { attemptsLeft },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 429 — too many incorrect OTP attempts; the challenge is burned and a new request is required. */
export class SiteAdminResetTooManyAttemptsException extends KaltrosException {
  constructor() {
    super(
      'SITEADMIN_RESET_TOO_MANY_ATTEMPTS',
      'Too many incorrect attempts. Please request a new OTP.',
      {},
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
