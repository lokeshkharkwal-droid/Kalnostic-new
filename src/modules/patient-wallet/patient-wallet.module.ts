import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { PatientWalletController } from './patient-wallet.controller';
import { PatientWalletService } from './patient-wallet.service';

/**
 * Patient prepaid-wallet feature module. Reads patients + tenant settings and
 * writes the wallet/ledger directly through Prisma, so it needs only
 * `PrismaModule`. Exports `PatientWalletService` so the payment + order modules
 * can debit/credit the wallet inside their own transactions.
 */
@Module({
  imports: [PrismaModule],
  controllers: [PatientWalletController],
  providers: [PatientWalletService],
  exports: [PatientWalletService],
})
export class PatientWalletModule {}
