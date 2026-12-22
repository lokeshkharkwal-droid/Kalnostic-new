import { HttpStatus } from '@nestjs/common';
import {
  KaltrosException,
  NotFoundException,
} from '../../../common/exceptions/kaltros.exception';

/** 503 — the EzHealthTrack MySQL source isn't configured on the server. */
export class LegacyImportNotConfiguredException extends KaltrosException {
  constructor() {
    super(
      'LEGACY_IMPORT_NOT_CONFIGURED',
      'The legacy data source (EzHealthTrack) is not configured on the server.',
      {},
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

/** 404 — the target business/tenant to import into does not exist. */
export class LegacyImportTargetNotFoundException extends NotFoundException {
  constructor(id: string) {
    super('business', id);
  }
}

/** 422 — the entered legacy tenant id has no active lab tests to import. */
export class LegacyImportNoDataException extends KaltrosException {
  constructor(legacyTenantId: number) {
    super(
      'LEGACY_IMPORT_NO_DATA',
      `No active lab tests were found for EzHealthTrack tenant id ${legacyTenantId}.`,
      { legacyTenantId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 409 — an import is already running for this business. */
export class LegacyImportAlreadyRunningException extends KaltrosException {
  constructor(targetTenantId: string) {
    super(
      'LEGACY_IMPORT_ALREADY_RUNNING',
      'An import is already running for this business. Wait for it to finish.',
      { targetTenantId },
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — the import job id could not be found. */
export class LegacyImportJobNotFoundException extends NotFoundException {
  constructor(id: string) {
    super('import-job', id);
  }
}
