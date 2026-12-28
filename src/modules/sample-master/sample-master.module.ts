import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { PermissionsModule } from '../permissions/permissions.module';
import { SampleMasterController } from './sample-master.controller';
import { SampleMasterService } from './sample-master.service';

/**
 * Sample Names and Sample Types of a tenant (Accession Settings). Exports the service for the lab-test module (every lab test
 * write is checked against the lists), the tenant module (a new tenant gets the standard lists) and the accession module (filter
 * labels). Depends on none of them, so there is no cycle.
 */
@Module({
  imports: [PrismaModule, AuditModule, PermissionsModule],
  controllers: [SampleMasterController],
  providers: [SampleMasterService],
  exports: [SampleMasterService],
})
export class SampleMasterModule {}
