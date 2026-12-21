import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';

const TENANT = '571f58dd-d924-415c-b0ff-e7c035e9c1d5';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  try {
    await prisma.runWithTenant(TENANT, async () => {
      const tests = await prisma.labTest.findMany({
        where: { tenantId: TENANT, legacyLabTestId: { not: null } },
        select: { id: true },
      });
      for (const { id } of tests) {
        await prisma.labTestReferenceRange.deleteMany({ where: { labTestId: id } });
        await prisma.labTestReferenceValue.deleteMany({ where: { labTestId: id } });
        await prisma.labTestResultParam.deleteMany({ where: { labTestId: id } });
        await prisma.labTestSample.deleteMany({ where: { labTestId: id } });
        await prisma.labTest.delete({ where: { id } });
      }
      console.log('Hard-deleted ' + tests.length + ' migrated test(s) + children.');
    });
  } finally {
    await app.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
