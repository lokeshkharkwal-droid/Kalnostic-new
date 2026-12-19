import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { OrderAuditTrailService } from './order-audit-trail.service';

/**
 * Order Audit Trail (who changed what on an order, old → new). Records into the
 * shared `audit_logs` table through `AuditService`; it has no table or routes of
 * its own (the read route is `GET /orders/:id/audit-trail`). A leaf module
 * (Prisma + Audit only), so the Order, Payment, Phlebotomist-collection and
 * Patient modules can all import it without an import cycle.
 */
@Module({
  imports: [PrismaModule, AuditModule],
  providers: [OrderAuditTrailService],
  exports: [OrderAuditTrailService],
})
export class OrderAuditTrailModule {}
