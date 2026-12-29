import { HttpStatus } from '@nestjs/common';
import { DocumentSection } from '@prisma/client';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — document not found within the caller's section (and tenant/branch). */
export class DocumentNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'DOCUMENT_NOT_FOUND',
      'Document not found',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 404 — version snapshot not found for the document. */
export class DocumentVersionNotFoundException extends KaltrosException {
  constructor(documentId: string, versionId: string) {
    super(
      'DOCUMENT_VERSION_NOT_FOUND',
      'Document version not found',
      { documentId, versionId },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 400 — Branch Admin documents need an active branch, and the JWT has none. */
export class DocumentBranchRequiredException extends KaltrosException {
  constructor() {
    super(
      'DOCUMENT_BRANCH_REQUIRED',
      'Select a branch to manage Branch Admin documents',
      {},
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 409 — another active document of the section already uses this number. */
export class DocumentNumberConflictException extends KaltrosException {
  constructor(documentNumber: string, section: DocumentSection) {
    super(
      'DOCUMENT_NUMBER_CONFLICT',
      section === DocumentSection.BRANCH_ADMIN
        ? 'A document with this number already exists in this branch'
        : 'A document with this number already exists in Business Admin',
      { documentNumber },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the supplied version string is already used by an existing version of
 * this document (every edit must introduce a new, unique version string).
 */
export class DocumentVersionConflictException extends KaltrosException {
  constructor(version: string) {
    super(
      'DOCUMENT_VERSION_CONFLICT',
      'This version already exists for the document; provide a new version',
      { version },
      HttpStatus.CONFLICT,
    );
  }
}

/** 404 — author/approver does not reference an active staff member of the tenant. */
export class InvalidDocumentAuthorException extends KaltrosException {
  constructor(personId: string) {
    super(
      'INVALID_DOCUMENT_AUTHOR',
      'Author/approver must be an active staff member of the tenant',
      { personId },
      HttpStatus.NOT_FOUND,
    );
  }
}
