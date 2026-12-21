import { Request } from 'express';
import type { JwtPayload } from '../../modules/auth/types/jwt-payload.type';
import { extractClientIp } from './client-ip.util';

/**
 * Who performed a request, in the shape an `audit_logs` row records it. Services
 * that write their own, detailed audit row (instead of the generic one the
 * `AuditInterceptor` writes for an `@Audit` route) receive this from the
 * controller, so the row carries the same actor / role / branch / IP snapshot.
 */
export interface RequestAuditActor {
  personId: string;
  branchId: string | null;
  roleKey: string | null;
  roleLabel: string | null;
  ipAddress: string | null;
}

/**
 * Build the audit actor of a request from its business JWT, exactly the way the
 * `AuditInterceptor` does: role label from the active profile, branch = the
 * active branch, IP from the forwarding headers.
 * @param user the authenticated JWT payload (`request.user`)
 * @param req the Express request (for the client IP)
 */
export function auditActorFromRequest(
  user: Pick<
    JwtPayload,
    'person_id' | 'active_branch_id' | 'active_profile_key' | 'profiles'
  >,
  req: Request,
): RequestAuditActor {
  const roleKey = user.active_profile_key ?? null;
  const roleLabel =
    user.profiles?.find((p) => p.profile_key === roleKey)?.profile_label ??
    null;
  return {
    personId: user.person_id,
    branchId: user.active_branch_id ?? null,
    roleKey,
    roleLabel,
    ipAddress: extractClientIp(req),
  };
}
