import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { IncidentReportController } from './incident-report.controller';
import { IncidentReportService } from './incident-report.service';
import { IncidentLookupsService } from './incident-report.lookups';

/**
 * Incident Reporting & CAPA feature module. Reads the tenant's own catalogue
 * masters (branches / departments / categories / sub-categories / staff) directly
 * through Prisma for its form lookups, so it needs only `PrismaModule`.
 */
@Module({
  imports: [PrismaModule],
  controllers: [IncidentReportController],
  providers: [IncidentReportService, IncidentLookupsService],
  exports: [IncidentReportService],
})
export class IncidentReportModule {}
