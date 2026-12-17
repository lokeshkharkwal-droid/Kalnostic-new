import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import type { JwtPayload } from '../../modules/auth/types/jwt-payload.type';
import {
  auditActorFromRequest,
  RequestAuditActor,
} from '../utils/audit-actor.util';

/**
 * Injects the {@link RequestAuditActor} of the authenticated business user (person,
 * active branch, role key + label, client IP), for services that write their own
 * detailed audit row inside their transaction.
 *
 * ```ts
 * @Patch(':id')
 * update(@AuditActorCtx() actor: RequestAuditActor, ...) {}
 * ```
 */
export const AuditActorCtx = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): RequestAuditActor => {
    const request = ctx
      .switchToHttp()
      .getRequest<Request & { user: JwtPayload }>();
    return auditActorFromRequest(request.user, request);
  },
);
