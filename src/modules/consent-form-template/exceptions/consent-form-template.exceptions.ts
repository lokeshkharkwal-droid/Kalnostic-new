import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — consent form template not found within the tenant. */
export class ConsentFormTemplateNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'CONSENT_FORM_TEMPLATE_NOT_FOUND',
      'Consent form template not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — another active consent form template in this tenant uses this name. */
export class ConsentFormTemplateNameConflictException extends KaltrosException {
  constructor(name: string) {
    super(
      'CONSENT_FORM_TEMPLATE_NAME_CONFLICT',
      'A consent form template with this name already exists',
      { name },
      HttpStatus.CONFLICT,
    );
  }
}

/** 400 — the template content has no visible text (e.g. `<p>&nbsp;</p>`). */
export class ConsentFormTemplateContentEmptyException extends KaltrosException {
  constructor() {
    super(
      'CONSENT_FORM_TEMPLATE_CONTENT_EMPTY',
      'Consent form content cannot be blank',
      undefined,
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 400 — an inactive consent form template cannot start a new patient consent form. */
export class ConsentFormTemplateInactiveException extends KaltrosException {
  constructor(id: string) {
    super(
      'CONSENT_FORM_TEMPLATE_INACTIVE',
      'This consent form template is inactive',
      { id },
      HttpStatus.BAD_REQUEST,
    );
  }
}
