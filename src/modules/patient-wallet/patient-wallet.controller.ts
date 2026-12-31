import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import { Audit } from '../../common/decorators/audit.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { PatientWalletService } from './patient-wallet.service';
import type { WalletActor } from './patient-wallet.service';
import { CreateWalletDto } from './dto/create-wallet.dto';
import { RechargeWalletDto } from './dto/recharge-wallet.dto';
import { WithdrawWalletDto } from './dto/withdraw-wallet.dto';
import { ListWalletsQueryDto } from './dto/list-wallets-query.dto';
import { ListWalletTransactionsQueryDto } from './dto/list-wallet-transactions-query.dto';

/**
 * Patient prepaid-wallet endpoints (`/patient-wallets`). Business-authenticated
 * via the global `JwtAuthGuard`; the tenant, person and active branch come from
 * the JWT (never the request body). Per-permission RBAC is gated on the frontend
 * (consistent with the rest of the business API).
 */
@Controller('patient-wallets')
export class PatientWalletController {
  constructor(private readonly service: PatientWalletService) {}

  /** The signed-in user + active branch + name, as the service's actor context
   *  (the active branch + name are stamped on every ledger entry). */
  private actor(user: JwtPayload, profile: ActiveProfile): WalletActor {
    return {
      personId: user.person_id,
      branchId: profile.branchId,
      displayName: user.display_name || user.username || 'User',
    };
  }

  /** Paginated register of the tenant's patient wallets (searchable). */
  @Get()
  list(@CurrentTenant() tenantId: string, @Query() query: ListWalletsQueryDto) {
    return this.service.findAll(tenantId, query);
  }

  // ── Literal routes (must precede ':id') ──────────────────────────────────────

  /** The active wallet for a patient, or `null` when they have none. */
  @Get('by-patient/:patientId')
  byPatient(
    @CurrentTenant() tenantId: string,
    @Param('patientId', ParseUUIDPipe) patientId: string,
  ) {
    return this.service.findByPatient(tenantId, patientId);
  }

  /** Register a prepaid wallet for a patient (opens at ₹0). */
  @Post()
  @Audit({
    module: AuditModule.PATIENT_WALLET,
    action: AuditAction.CREATE,
    description: 'Registered a patient wallet',
  })
  register(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Body() dto: CreateWalletDto,
  ) {
    return this.service.register(tenantId, dto, this.actor(user, profile));
  }

  /** One wallet with the patient's identity + current balance. */
  @Get(':id')
  get(
    @CurrentTenant() tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.findById(id, tenantId);
  }

  /** The wallet's ledger history (newest first, paginated). */
  @Get(':id/transactions')
  transactions(
    @CurrentTenant() tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListWalletTransactionsQueryDto,
  ) {
    return this.service.listTransactions(id, tenantId, query);
  }

  /** Add funds to a wallet (CREDIT). */
  @Post(':id/recharge')
  @HttpCode(200)
  @Audit({
    module: AuditModule.PATIENT_WALLET,
    action: AuditAction.UPDATE,
    description: 'Added funds to a patient wallet',
  })
  recharge(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RechargeWalletDto,
  ) {
    return this.service.recharge(id, tenantId, dto, this.actor(user, profile));
  }

  /** Manually withdraw funds from a wallet (WITHDRAWAL). */
  @Post(':id/withdraw')
  @HttpCode(200)
  @Audit({
    module: AuditModule.PATIENT_WALLET,
    action: AuditAction.UPDATE,
    description: 'Withdrew funds from a patient wallet',
  })
  withdraw(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WithdrawWalletDto,
  ) {
    return this.service.withdraw(id, tenantId, dto, this.actor(user, profile));
  }
}
