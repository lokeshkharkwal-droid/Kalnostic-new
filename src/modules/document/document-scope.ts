import { DocumentSection, Prisma } from '@prisma/client';
import { DocumentBranchRequiredException } from './exceptions/document.exceptions';

/**
 * Whose documents a request may read or change: one section of one tenant, and for
 * Branch Admin one branch. Always built by {@link documentScope}.
 */
export interface DocumentScope {
  tenantId: string;
  section: DocumentSection;
  /** The active branch for Branch Admin; always null for Business Admin. */
  branchId: string | null;
}

/**
 * Resolve the scope of a request. The section comes from the page making the call and
 * the branch from the JWT. Business Admin documents belong to the whole business, so
 * the caller's active branch is deliberately ignored there: it used to be stored, which
 * is how Business Admin uploads ended up in Branch Admin.
 * @throws DocumentBranchRequiredException for Branch Admin without an active branch
 */
export function documentScope(
  tenantId: string,
  section: DocumentSection,
  activeBranchId: string | null,
): DocumentScope {
  if (section === DocumentSection.BUSINESS_ADMIN) {
    return { tenantId, section, branchId: null };
  }
  if (!activeBranchId) {
    throw new DocumentBranchRequiredException();
  }
  return { tenantId, section, branchId: activeBranchId };
}

/**
 * The base `where` of every document query: active rows of the scope only. This is the
 * single place that decides what a section can see.
 */
export function scopedWhere(scope: DocumentScope) {
  return {
    tenantId: scope.tenantId,
    section: scope.section,
    branchId: scope.branchId,
    deletedAt: null,
  } satisfies Prisma.DocumentWhereInput;
}
