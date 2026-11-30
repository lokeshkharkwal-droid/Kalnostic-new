import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { SubscriptionApiKeyGuard } from './guards/subscription-api-key.guard';
import { SubscriptionUsageService } from './subscription-usage.service';
import { GenerateFeatureReportQueryDto } from './dto/generate-feature-report-query.dto';
import { BusinessFeatureCountBodyDto } from './dto/business-feature-count.dto';
import { ChangeBusinessStatusQueryDto } from './dto/change-business-status-query.dto';

/**
 * Inbound subscription API (ports EzHealthTrack's `subscription/api/*` endpoints),
 * called by the external **Subscription service**, not a browser. All routes are
 * `@Public()` (no business JWT), and the route **method names are byte-identical
 * to the legacy PHP actions** (`generateBusinessFeatureReport` /
 * `businessFeatureCount` / `changeBusinessStatus`); these paths are excluded from
 * the global `/api/v1` prefix in `main.ts`, so the service calls the exact same
 * URLs (`/subscription/api/…`) with only a host change.
 *
 * **Auth matches the STOCK (unmodified) Subscription service:**
 *  - `businessFeatureCount` (POST) is guarded by {@link SubscriptionApiKeyGuard},
 *    which reads the shared `key`/`secret` from the body envelope the stock
 *    `FeatureClient` sends (`{ data: { key, secret, … } }`).
 *  - `generateBusinessFeatureReport` / `changeBusinessStatus` (GET) are
 *    **unauthenticated** at the app layer, because the stock service sends those
 *    callbacks with no credentials (EzHealthTrack parity — protect at the network
 *    layer). This lets Kalnostics integrate with the unmodified service.
 *
 * Responses are written with `@Res()` so they bypass the global
 * `ResponseInterceptor` and return the raw EzHealthTrack `{ s, m, data }`
 * envelope (HTTP 200; success/failure on `s`: `'200'` ok, `'500'` not found).
 */
@Controller('subscription/api')
@Public()
export class SubscriptionUsageController {
  constructor(private readonly usage: SubscriptionUsageService) {}

  /**
   * Scheduled daily/monthly feature report for one business. The scheduler calls
   * this per business with `report_context` = `yesterday` (default) / `today` /
   * `monthly`. Unauthenticated (the stock service sends no credentials here).
   */
  @Get('generateBusinessFeatureReport')
  async generateReport(
    @Query() query: GenerateFeatureReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.usage.generateBusinessFeatureReport(
      query.business_id,
      query.report_context ?? 'yesterday',
    );
    res.status(200).json(result);
  }

  /**
   * Ad-hoc feature count for an explicit period + feature subset. Guarded by the
   * shared `key`/`secret` (which the stock service sends in the body); accepts the
   * stock nested `{ data: { … } }` envelope or a flat body.
   */
  @Post('businessFeatureCount')
  @UseGuards(SubscriptionApiKeyGuard)
  async featureCount(
    @Body() body: BusinessFeatureCountBodyDto,
    @Res() res: Response,
  ): Promise<void> {
    const input = body.data ?? body;
    const result = await this.usage.businessFeatureCount(input);
    res.status(200).json(result);
  }

  /**
   * Suspend or reactivate a business after its grace period
   * (`action` = `suspend` | `active`). Used by the scheduler for dunning.
   */
  @Get('changeBusinessStatus')
  async changeBusinessStatus(
    @Query() query: ChangeBusinessStatusQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.usage.changeBusinessStatus(query);
    res.status(200).json(result);
  }
}
