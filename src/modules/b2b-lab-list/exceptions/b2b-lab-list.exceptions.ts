import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/**
 * 403 — the caller is not a B2B Referring Panel session (or the session has no
 * referral panel / branch). Finance › Lab List exists only for B2B panel users;
 * every other role (Business Admin included) is refused here even though the
 * permission guard lets admins through.
 */
export class B2bLabListAccessDeniedException extends KaltrosException {
  constructor(context: Record<string, unknown> = {}) {
    super(
      'B2B_LAB_LIST_ACCESS_DENIED',
      'Lab List is available to B2B Referring Panel users only.',
      context,
      HttpStatus.FORBIDDEN,
    );
  }
}

/**
 * 404 — the requested list is not the one assigned to the caller's referral
 * panel (or it was deleted). Deliberately 404, not 403, so a B2B user cannot
 * probe which list ids exist for other panels.
 */
export class B2bLabListNotFoundException extends KaltrosException {
  constructor(listId: string) {
    super(
      'B2B_LAB_LIST_NOT_FOUND',
      'Lab list not found',
      { listId },
      HttpStatus.NOT_FOUND,
    );
  }
}
