import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
const TENANT = '571f58dd-d924-415c-b0ff-e7c035e9c1d5';
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  await prisma.runWithTenant(TENANT, async () => {
    const t = await prisma.labTest.findFirst({ where: { tenantId: TENANT, legacyLabTestId: { not: null }, deletedAt: null }, select: { testName: true, departmentId: true } });
    const d = t?.departmentId ? await prisma.department.findUnique({ where: { id: t.departmentId }, select: { name: true, code: true, moduleMapping: true } }) : null;
    const allDepts = await prisma.department.findMany({ where: { tenantId: TENANT, deletedAt: null }, select: { name: true, code: true } });
    console.log('LAB TEST:', t?.testName, '-> departmentId:', t?.departmentId);
    console.log('DEPARTMENT:', JSON.stringify(d));
    console.log('ALL depts in demo tenant:', JSON.stringify(allDepts));
  });
  await app.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
