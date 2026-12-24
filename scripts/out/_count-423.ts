import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
const T = 'eab61dcc-70fb-4d27-a24c-999544dc29c1';
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  await prisma.runWithTenant(T, async () => {
    const [tests, depts, samples, params, ranges, values, withDept] = await Promise.all([
      prisma.labTest.count({ where: { tenantId: T, deletedAt: null } }),
      prisma.department.count({ where: { tenantId: T, deletedAt: null } }),
      prisma.labTestSample.count({ where: { tenantId: T, deletedAt: null } }),
      prisma.labTestResultParam.count({ where: { tenantId: T, deletedAt: null } }),
      prisma.labTestReferenceRange.count({ where: { tenantId: T, deletedAt: null } }),
      prisma.labTestReferenceValue.count({ where: { tenantId: T, deletedAt: null } }),
      prisma.labTest.count({ where: { tenantId: T, deletedAt: null, departmentId: { not: null } } }),
    ]);
    console.log(JSON.stringify({ labTests: tests, departments: depts, samples, resultParams: params, referenceRanges: ranges, referenceValues: values, labTestsWithDepartment: withDept }, null, 2));
    const notesCount = await prisma.labTestReferenceRange.count({ where: { tenantId: T, deletedAt: null, notes: { not: null } } });
    console.log('reference ranges WITH a migrated note:', notesCount);
  });
  await app.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
