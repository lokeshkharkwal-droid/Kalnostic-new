import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PatientWalletController } from './patient-wallet.controller';
import { PatientWalletReportsController } from './patient-wallet-reports.controller';
import { PatientWalletService } from './patient-wallet.service';
import { PatientWalletReportsService } from './patient-wallet-reports.service';

/**
 * Patient prepaid-wallet feature module. Reads patients + tenant settings and
 * writes the wallet/ledger directly through Prisma, so it needs only
 * `PrismaModule`. Exports `PatientWalletService` so the payment + order modules
 * can debit/credit the wallet inside their own transactions. The reports
 * controller is listed first so its static `/reports/*` routes resolve before
 * the main controller's `:id` routes.
 */
@Module({
  imports: [PrismaModule],
  controllers: [PatientWalletReportsController, PatientWalletController],
  providers: [PatientWalletService, PatientWalletReportsService],
  exports: [PatientWalletService],
})
export class PatientWalletModule {}
