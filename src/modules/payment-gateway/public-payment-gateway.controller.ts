import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { PaymentGatewayProvider } from '@prisma/client';
import type { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { PaymentGatewayService } from './payment-gateway.service';
import {
  GatewayInitiationResponse,
  GatewayTransactionStatusView,
} from './entities/payment-gateway-transaction.entity';

/**
 * Public, UNAUTHENTICATED payment-gateway routes (the QR bill page has no login).
 * Every route is `@Public()` (bypasses the global `JwtAuthGuard`) and per-IP
 * rate-limited, mirroring the `public` order module. The service re-validates the
 * tenant → branch → order chain on initiate, and verifies the response signature
 * on callback, so an unauthenticated caller can neither reach another tenant's
 * bill nor forge a confirmation.
 */
@Public()
@UseGuards(ThrottlerGuard)
@Throttle({ default: { limit: 20, ttl: 60_000 } })
@Controller('public/payments')
export class PublicPaymentGatewayController {
  constructor(private readonly paymentGatewayService: PaymentGatewayService) {}

  /**
   * Start an online payment for a public order (the patient taps "Pay Online" on
   * the QR bill page). Returns the gateway form hand-off the browser auto-submits.
   */
  @Post(':provider/initiate/:tenantId/:branchId/:orderId')
  initiate(
    @Param('provider', new ParseEnumPipe(PaymentGatewayProvider))
    provider: PaymentGatewayProvider,
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ): Promise<GatewayInitiationResponse> {
    return this.paymentGatewayService.initiatePublic(
      provider,
      tenantId,
      branchId,
      orderId,
    );
  }

  /**
   * Gateway callback (the provider POSTs the signed result here after the payer
   * finishes). Verifies + reconciles, then 303-redirects the browser to the
   * frontend result page. A library-specific response (`@Res`) is used so the
   * `ResponseInterceptor` does not wrap the redirect in the JSON envelope.
   */
  @Post(':provider/callback')
  @HttpCode(200)
  async callback(
    @Param('provider', new ParseEnumPipe(PaymentGatewayProvider))
    provider: PaymentGatewayProvider,
    @Body() body: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const { redirectUrl } = await this.paymentGatewayService.handleCallback(
      provider,
      body,
    );
    // 303 → the browser re-issues the follow-up as a GET of the result page.
    res.redirect(303, redirectUrl);
  }

  /** Poll a transaction's status from the frontend result page (tenant from URL). */
  @Get(':provider/status/:tenantId/:merchantTxnId')
  status(
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Param('merchantTxnId') merchantTxnId: string,
  ): Promise<GatewayTransactionStatusView> {
    return this.paymentGatewayService.getPublicStatus(tenantId, merchantTxnId);
  }
}
