import { Injectable } from '@nestjs/common';
import { PaymentGatewayProvider } from '@prisma/client';
import { PaymentGatewayAdapter } from './providers/payment-gateway-provider.interface';
import { PayuProvider } from './providers/payu.provider';
import { UnsupportedPaymentGatewayException } from './exceptions/payment-gateway.exceptions';

/**
 * Resolves a {@link PaymentGatewayAdapter} for a provider — the Nest analog of
 * EzHealthTrack's `_payment_gateway_includes.php` dispatcher. Injecting each
 * adapter here (rather than `new`-ing it) keeps the service provider-agnostic:
 * wiring a new gateway is adding its adapter to the constructor + the map.
 */
@Injectable()
export class PaymentGatewayProviderRegistry {
  private readonly adapters: Map<PaymentGatewayProvider, PaymentGatewayAdapter>;

  constructor(private readonly payu: PayuProvider) {
    this.adapters = new Map<PaymentGatewayProvider, PaymentGatewayAdapter>([
      [PaymentGatewayProvider.PAYU, payu],
    ]);
  }

  /**
   * The adapter for `provider`.
   * @throws UnsupportedPaymentGatewayException if no adapter is wired for it
   */
  resolve(provider: PaymentGatewayProvider): PaymentGatewayAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new UnsupportedPaymentGatewayException(provider);
    }
    return adapter;
  }

  /**
   * Whether ANY wired provider is configured and ready — used to gate the
   * "Pay Online" affordance without picking a specific provider yet.
   */
  isAnyConfigured(): boolean {
    for (const adapter of this.adapters.values()) {
      if (adapter.isConfigured()) return true;
    }
    return false;
  }
}
