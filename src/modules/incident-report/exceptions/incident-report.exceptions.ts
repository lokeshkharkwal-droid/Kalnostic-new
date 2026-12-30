import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — incident not found within the tenant (or soft-deleted). */
export class IncidentNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'INCIDENT_NOT_FOUND',
      'Incident not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — a closed incident cannot be edited until it is re-opened. */
export class IncidentClosedException extends KaltrosException {
  constructor(id: string) {
    super(
      'INCIDENT_CLOSED',
      'A closed incident cannot be edited. Re-open it first.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/** 409 — the incident is already closed, so it cannot be closed again. */
export class IncidentAlreadyClosedException extends KaltrosException {
  constructor(id: string) {
    super(
      'INCIDENT_ALREADY_CLOSED',
      'Incident is already closed.',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/** 409 — a unique incident reference could not be allocated after retries. */
export class IncidentRefAllocationException extends KaltrosException {
  constructor() {
    super(
      'INCIDENT_REF_ALLOCATION_FAILED',
      'Could not allocate an incident reference. Please retry.',
      {},
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — a chosen branch/department/category/subcategory/person is not in the caller's list. */
export class InvalidIncidentLookupException extends KaltrosException {
  constructor(field: string, message = 'Choose from the list') {
    super(
      'INVALID_INCIDENT_LOOKUP',
      message,
      { fields: { [field]: 'Not in this list' } },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — a reassignment was requested without naming the new assignee. */
export class ReassignTargetRequiredException extends KaltrosException {
  constructor() {
    super(
      'INCIDENT_REASSIGN_TARGET_REQUIRED',
      'Select who the incident is reassigned to',
      { fields: { reassignToUserId: 'Required when status is Reassigned' } },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — the CAPA fields required to reach the chosen status are missing. */
export class CapaRequiredException extends KaltrosException {
  constructor(
    status: string,
    missing: string[],
    fields: Record<string, string>,
  ) {
    super(
      'INCIDENT_CAPA_REQUIRED',
      `Add the ${missing.join(', ')} to mark it ${status}`,
      { fields },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
