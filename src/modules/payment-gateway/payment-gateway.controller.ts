import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PaymentGatewayService } from './payment-gateway.service';
import { InitiateOrderPaymentDto } from './dto/initiate-order-payment.dto';
import { InitiateInvoicePaymentDto } from './dto/initiate-invoice-payment.dto';
import {
  GatewayInitiationResponse,
  GatewayTransactionStatusView,
} from './entities/payment-gateway-transaction.entity';

/**
 * Authenticated (business JWT) online payment-gateway API. Lets a logged-in user
 * start a "pay online / pay by link" collection against an order and read a
 * transaction's status. The async confirmation itself arrives on the public
 * callback route (the gateway cannot carry a JWT back). Tenant/actor come from
 * the JWT — never the body.
 */
@Controller('payment-gateway')
export class PaymentGatewayController {
  constructor(private readonly paymentGatewayService: PaymentGatewayService) {}

  /**
   * Start an online payment against an order and return the gateway form hand-off
   * the frontend auto-submits. Collects `dto.amount`, or the full outstanding
   * balance when omitted.
   */
  @Post('initiate')
  initiate(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Body() dto: InitiateOrderPaymentDto,
  ): Promise<GatewayInitiationResponse> {
    return this.paymentGatewayService.initiateStaff(
      tenantId,
      personId,
      dto.orderId,
      dto.provider,
      dto.amount,
    );
  }

  /**
   * Start an online payment against a Finance **invoice** and return the gateway
   * form hand-off the frontend auto-submits. Used by the B2B Referring Panel "Make
   * Payment" action on `/finance/invoices`. Collects `dto.amount`, or the full net
   * outstanding when omitted. Tenant/actor come from the JWT; `getOne` enforces B2B
   * panel isolation so a panel can only pay its own invoices.
   */
  @Post('invoice/initiate')
  initiateInvoice(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Body() dto: InitiateInvoicePaymentDto,
  ): Promise<GatewayInitiationResponse> {
    return this.paymentGatewayService.initiateInvoice(
      tenantId,
      personId,
      dto.invoiceId,
      dto.provider,
      dto.amount,
    );
  }

  /** Current status of one gateway transaction in the caller's tenant. */
  @Get('transactions/:merchantTxnId/status')
  status(
    @CurrentTenant() tenantId: string,
    @Param('merchantTxnId') merchantTxnId: string,
  ): Promise<GatewayTransactionStatusView> {
    return this.paymentGatewayService.getPublicStatus(tenantId, merchantTxnId);
  }
}
