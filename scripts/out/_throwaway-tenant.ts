import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { TenantService } from '../../src/modules/tenant/tenant.service';
import type { CreateTenantDto } from '../../src/modules/tenant/dto/create-tenant.dto';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn', 'log'] });
  const prisma = app.get(PrismaService);
  const tenantService = app.get(TenantService);

  const NAME = 'EZHT 423 Full Apply';
  const PASSWORD = 'Password1';
  const PHONES = ['9876500001', '9876500022', '9876500087', '9876500099', '9870050071'];

  try {
    const existing = await prisma.tenant.findFirst({ where: { name: NAME, deletedAt: null }, select: { id: true } });
    if (existing) {
      console.log('RESULT TENANT_ID=' + existing.id + ' (existing)');
      console.log('RESULT LOGIN password=' + PASSWORD);
      return;
    }
    for (const phone of PHONES) {
      const dto = {
        name: NAME,
        adminFirstName: 'Throwaway',
        adminLastName: 'Admin',
        adminPhone: phone,
        adminPassword: PASSWORD,
        settings: { timezone: 'Asia/Kolkata', currency: 'INR' },
      } as CreateTenantDto;
      try {
        const { tenant } = await tenantService.create(dto, 'ezht-423-throwaway');
        console.log('RESULT TENANT_ID=' + tenant.id + ' (created)');
        console.log('RESULT LOGIN phone=' + phone + ' password=' + PASSWORD);
        return;
      } catch (e) {
        if ((e as { errorCode?: string })?.errorCode === 'PERSON_PHONE_TAKEN') {
          console.log('phone ' + phone + ' taken, trying next…');
          continue;
        }
        throw e;
      }
    }
    throw new Error('All candidate phones taken');
  } finally {
    await app.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
