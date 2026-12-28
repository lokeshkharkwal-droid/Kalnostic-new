import { HttpStatus } from '@nestjs/common';
import { SampleMasterKind } from '@prisma/client';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** "Sample Name" / "Sample Type", for messages. */
export const kindLabel = (kind: SampleMasterKind): string =>
  kind === SampleMasterKind.SAMPLE_NAME ? 'Sample Name' : 'Sample Type';

/** 404 — no such entry in the caller's tenant (or it was deleted). */
export class SampleMasterNotFoundException extends KaltrosException {
  constructor(id: string) {
    super(
      'SAMPLE_MASTER_NOT_FOUND',
      'This entry no longer exists. Refresh the list.',
      { id },
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — the tenant already has this name (capitals, spaces and punctuation are ignored). */
export class SampleMasterDuplicateException extends KaltrosException {
  constructor(
    kind: SampleMasterKind,
    typed: string,
    existing: { name: string; isActive: boolean } | null,
  ) {
    const label = kindLabel(kind);
    const same = existing && existing.name !== typed;
    super(
      'SAMPLE_MASTER_DUPLICATE',
      `${label} "${existing?.name ?? typed}" already exists${same ? ` (the same as "${typed}")` : ''}.${
        existing && !existing.isActive
          ? ' It is disabled: enable it instead of adding it again.'
          : ''
      }`,
      { kind, typed },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — a name needs at least one letter or digit. */
export class SampleMasterNameInvalidException extends KaltrosException {
  constructor(kind: SampleMasterKind) {
    super(
      'SAMPLE_MASTER_NAME_INVALID',
      `${kindLabel(kind)} must contain at least one letter or number.`,
      { kind },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 409 — still used, so it cannot be deleted. The message says by what. */
export class SampleMasterInUseException extends KaltrosException {
  constructor(id: string, message: string) {
    super('SAMPLE_MASTER_IN_USE', message, { id }, HttpStatus.CONFLICT);
  }
}

/** 422 — the merge target is the entry itself, of the other list, or disabled. */
export class SampleMasterMergeInvalidException extends KaltrosException {
  constructor(message: string) {
    super(
      'SAMPLE_MASTER_MERGE_INVALID',
      message,
      {},
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 422 — a lab test was saved with a Sample Name / Type that is not on the list, or is disabled. */
export class SampleValueNotAvailableException extends KaltrosException {
  constructor(kind: SampleMasterKind, value: string, disabled: boolean) {
    super(
      kind === SampleMasterKind.SAMPLE_NAME
        ? 'SAMPLE_NAME_NOT_AVAILABLE'
        : 'SAMPLE_TYPE_NOT_AVAILABLE',
      sampleValueProblem(kind, value, disabled),
      { kind, value, disabled },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** Why a typed Sample Name / Type cannot be used, in one sentence (also used by the Excel import). */
export function sampleValueProblem(
  kind: SampleMasterKind,
  value: string,
  disabled: boolean,
): string {
  const label = kindLabel(kind);
  return disabled
    ? `${label} "${value}" is disabled in Accession Settings. Choose another one, or enable it there.`
    : `${label} "${value}" is not in the ${label}s list of Accession Settings. Choose one from the list, or add it there first.`;
}
