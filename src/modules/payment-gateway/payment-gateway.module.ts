import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { TenantModule } from '../tenant/tenant.module';
import { BranchModule } from '../branch/branch.module';
import { OrderModule } from '../order/order.module';
import { PaymentDetailsModule } from '../payment-details/payment-details.module';
import { InvoiceModule } from '../invoice/invoice.module';
import { PaymentGatewayController } from './payment-gateway.controller';
import { PublicPaymentGatewayController } from './public-payment-gateway.controller';
import { PaymentGatewayService } from './payment-gateway.service';
import { PaymentGatewayProviderRegistry } from './payment-gateway-provider.registry';
import { PayuProvider } from './providers/payu.provider';

/**
 * Centralised online payment-gateway module (provider-agnostic, PayU today).
 * Owns the async transaction lifecycle (initiate → verified callback → ledger)
 * and the pluggable provider adapters. Composes `PaymentDetailsModule` to funnel
 * confirmed ORDER money into the clean ledger and `InvoiceModule` to funnel
 * confirmed INVOICE money through the same path as a manual "Receive Payment",
 * plus the tenant/branch/order services to validate the public payment chain.
 * Exports `PaymentGatewayService` so other surfaces (e.g. the public order page's
 * "Pay Online" gating) can consume it.
 *
 * Infrastructure-integration module: it adds a `providers/` adapter folder (one
 * gateway implementation per file), analogous to `auth`'s `strategies/`.
 */
@Module({
  imports: [
    PrismaModule,
    TenantModule,
    BranchModule,
    OrderModule,
    PaymentDetailsModule,
    InvoiceModule,
  ],
  controllers: [PaymentGatewayController, PublicPaymentGatewayController],
  providers: [
    PaymentGatewayService,
    PaymentGatewayProviderRegistry,
    PayuProvider,
  ],
  exports: [PaymentGatewayService],
})
export class PaymentGatewayModule {}
