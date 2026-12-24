import { Controller, Get } from '@nestjs/common';
import { CurrentTenant } from '../../auth/decorators/current-tenant.decorator';
import { ExchangeRegistrationService } from './exchange-registration.service';

/**
 * Business-admin **Exchange Usage** screen, ported from the EzHealthTrack
 * `businessExchange` flow: the logged-in business's Exchange client record plus
 * its month-wise SMS / Email / WhatsApp usage. A thin proxy over the external
 * Exchange server that reuses `ExchangeRegistrationService` (the same integration
 * the registration / usage-report flows use) — Kalnostics stores no Exchange
 * data. The tenant comes from the JWT and the integer business id is resolved
 * server-side; the client never supplies a business/tenant id.
 */
@Controller('exchange')
export class ExchangeUsageController {
  constructor(private readonly registration: ExchangeRegistrationService) {}

  /**
   * The business's Exchange usage view (`{ business, usages }`): the client
   * record (name / code / email / phone) and the month-wise notification usage
   * rows (`month` / `year` / `sms_count` / `email_count` / `whatsapp_count`).
   * Returns `{ business: null, usages: [] }` when the business has no Exchange id
   * yet (never registered) or the Exchange is unreachable.
   * @param tenantId the caller's tenant (from the JWT)
   */
  @Get('usage')
  getUsage(@CurrentTenant() tenantId: string) {
    return this.registration.getBusinessUsage(tenantId);
  }
}
