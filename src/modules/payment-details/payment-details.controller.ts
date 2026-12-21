import { AuditActorCtx } from '../../common/decorators/request-audit-actor.decorator';
import type { RequestAuditActor } from '../../common/utils/audit-actor.util';
import {
  UseGuards,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { PaymentDetailsService } from './payment-details.service';
import { CreatePaymentDetailsDto } from './dto/create-payment-details.dto';
import { UpdatePaymentDetailsDto } from './dto/update-payment-details.dto';
import { ListPaymentDetailsDto } from './dto/list-payment-details.dto';
import { RevertPaymentDetailsDto } from './dto/revert-payment-details.dto';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';

/**
 * Payment ledger endpoints (`/payments`). Business-authenticated; tenant from the
 * JWT. The global `JwtAuthGuard` protects all routes. Payments can also be
 * created inline with an order via the order create API.
 */
@Controller('payments')
@UseGuards(PermissionGuard)
export class PaymentDetailsController {
  constructor(private readonly paymentDetailsService: PaymentDetailsService) {}

  /** Create a payment against an order. */
  // Audited by the service: an Order Audit Trail row on the payment's order (old → new),
  // written with the change, instead of a generic @Audit row.
  @Post()
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @CurrentProfile() profile: ActiveProfile,
    @AuditActorCtx() auditActor: RequestAuditActor,
    @Body() dto: CreatePaymentDetailsDto,
  ) {
    return this.paymentDetailsService.create(
      tenantId,
      personId,
      dto,
      { branchId: profile.branchId, profileKey: profile.profileKey },
      auditActor,
    );
  }

  /** List payments (paginated, optionally filtered by `orderId`). */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @Query() query: ListPaymentDetailsDto,
  ) {
    return this.paymentDetailsService.findAll(tenantId, query);
  }

  /** Fetch one payment record. */
  @Get(':id')
  findOne(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.paymentDetailsService.findById(id, tenantId);
  }

  /** Update a payment record. */
  @Patch(':id')
  @RequirePermission(PERMISSION_KEYS.FIN_PAYMENTS_EDIT_DIRECT)
  // Audited by the service: an Order Audit Trail row on the payment's order (old → new),
  // written with the change, instead of a generic @Audit row.
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @AuditActorCtx() auditActor: RequestAuditActor,
    @Param('id') id: string,
    @Body() dto: UpdatePaymentDetailsDto,
  ) {
    return this.paymentDetailsService.update(
      id,
      tenantId,
      personId,
      dto,
      auditActor,
    );
  }

  /**
   * Revert a single order payment (Finance → Payments "Revert" action). Reverses
   * only this payment — the order and its total are left intact — and recomputes
   * the order's paid/status. The reverted row stays visible in the ledger's
   * "Reverted" tab.
   */
  @Post(':id/revert')
  @RequirePermission(PERMISSION_KEYS.FIN_PAYMENTS_CANCEL_DIRECT)
  // Audited by the service: an Order Audit Trail row on the payment's order (old → new),
  // written with the change, instead of a generic @Audit row.
  revert(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @AuditActorCtx() auditActor: RequestAuditActor,
    @Param('id') id: string,
    @Body() dto: RevertPaymentDetailsDto,
  ) {
    return this.paymentDetailsService.revert(
      id,
      tenantId,
      personId,
      dto.reason,
      auditActor,
    );
  }

  /** Soft-delete a payment record. */
  @Delete(':id')
  @RequirePermission(PERMISSION_KEYS.FIN_PAYMENTS_CANCEL_DIRECT)
  // Audited by the service: an Order Audit Trail row on the payment's order (old → new),
  // written with the change, instead of a generic @Audit row.
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @AuditActorCtx() auditActor: RequestAuditActor,
    @Param('id') id: string,
  ) {
    return this.paymentDetailsService.remove(
      id,
      tenantId,
      personId,
      auditActor,
    );
  }
}
