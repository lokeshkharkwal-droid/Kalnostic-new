import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ConsentFormTemplateController } from './consent-form-template.controller';
import { ConsentFormTemplateService } from './consent-form-template.service';

/**
 * Consent form template feature module (Business Admin › Templates › Consent
 * Forms). Tenant-scoped, tenant-level. Exports the service so the patient
 * module can read a template when a patient's consent form is pre-filled.
 */
@Module({
  imports: [PrismaModule],
  controllers: [ConsentFormTemplateController],
  providers: [ConsentFormTemplateService],
  exports: [ConsentFormTemplateService],
})
export class ConsentFormTemplateModule {}
