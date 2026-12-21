import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { TenantService } from '../../src/modules/tenant/tenant.service';
import type { CreateTenantDto } from '../../src/modules/tenant/dto/create-tenant.dto';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const prisma = app.get(PrismaService);
  const tenantService = app.get(TenantService);

  const NAME = 'EZHT Lab Meta Demo';
  const PASSWORD = 'Password1';
  const CANDIDATE_PHONES = ['9765432108', '9811000022', '7012340087', '9123009988', '9890012377'];

  try {
    const existing = await prisma.tenant.findFirst({
      where: { name: NAME, deletedAt: null },
      select: { id: true },
    });
    if (existing) {
      console.log('RESULT TENANT_ID=' + existing.id + ' (existing)');
      console.log('RESULT LOGIN see earlier run for phone; password=' + PASSWORD);
      return;
    }
    for (const phone of CANDIDATE_PHONES) {
      const dto = {
        name: NAME,
        adminFirstName: 'Demo',
        adminLastName: 'Admin',
        adminPhone: phone,
        adminPassword: PASSWORD,
        settings: { timezone: 'Asia/Kolkata', currency: 'INR' },
      } as CreateTenantDto;
      try {
        const { tenant } = await tenantService.create(dto, 'ezht-lab-meta-demo');
        console.log('RESULT TENANT_ID=' + tenant.id + ' (created)');
        console.log('RESULT LOGIN phone=' + phone + ' password=' + PASSWORD);
        return;
      } catch (e) {
        const code = (e as { errorCode?: string })?.errorCode;
        if (code === 'PERSON_PHONE_TAKEN') {
          console.log('phone ' + phone + ' taken, trying next…');
          continue;
        }
        throw e;
      }
    }
    throw new Error('All candidate phones were taken');
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
