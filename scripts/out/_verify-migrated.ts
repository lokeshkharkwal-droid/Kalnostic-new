import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';

const TENANT = '571f58dd-d924-415c-b0ff-e7c035e9c1d5';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  try {
    const dictCount = await prisma.labMetaCode.count();
    console.log('LAB_META_CODES total rows: ' + dictCount);
    await prisma.runWithTenant(TENANT, async () => {
      const tests = await prisma.labTest.findMany({
        where: { tenantId: TENANT, legacyLabTestId: { not: null }, deletedAt: null },
      });
      for (const t of tests) {
        console.log('\n=== LAB TEST: ' + t.testName + ' | code=' + t.testCode + ' | legacyId=' + t.legacyLabTestId + ' ===');
        console.log('  price min/max/msrp=' + t.priceMinimum + '/' + t.priceMaximum + '/' + t.priceMsrp +
          ' | emergencyPrice=' + t.emergencyPrice + ' | tatMax=' + t.tatMaxValue + ' ' + t.tatMaxUnit +
          ' | tags=' + JSON.stringify(t.clinicalTags) + ' | loinc=' + t.loincCode + ' | isAllowDiscounts=' + t.isAllowDiscounts +
          ' | scheduleDays=' + JSON.stringify(t.scheduleDays));
        console.log('  interpretationOfResults=' + JSON.stringify(t.interpretationOfResults));
        console.log('  remarks=' + JSON.stringify(t.remarks));
        console.log('  references=' + JSON.stringify(t.references));
        console.log('  usefulFor=' + JSON.stringify(t.usefulFor));
        const samples = await prisma.labTestSample.findMany({ where: { labTestId: t.id, deletedAt: null } });
        console.log('  SAMPLES (' + samples.length + '):');
        for (const s of samples) {
          console.log('    - ' + s.sampleName + ' | type=' + s.sampleType + ' | container=' + s.containerType +
            ' | transportTemp=' + s.transportTemperature + ' | stability=' + s.stability + ' | light=' + s.isLightProtection +
            ' | fasting=' + s.isFastingRequired + ' | default=' + s.isDefault);
          console.log('        handlingInstructions=' + JSON.stringify(s.sampleHandlingInstructions));
        }
        const params = await prisma.labTestResultParam.findMany({ where: { labTestId: t.id, deletedAt: null }, orderBy: { sortOrder: 'asc' } });
        console.log('  PARAMS (' + params.length + '):');
        for (const p of params) {
          console.log('    * ' + p.parameterName + ' (' + p.parameterCode + ') ' + p.resultType +
            ' | unit=' + p.reportingUnit + ' | allowableUnits=' + JSON.stringify(p.allowableUnits) + ' | method=' + p.method +
            ' | group=' + p.groupName + ' | abnormal=' + p.abnormalFlagLogic + ' | crit=' + p.criticalMin + '/' + p.criticalMax +
            (p.notes ? ' | notes=' + JSON.stringify(p.notes.slice(0, 70)) : ''));
          const ranges = await prisma.labTestReferenceRange.findMany({ where: { paramId: p.id, deletedAt: null }, orderBy: { sortOrder: 'asc' } });
          for (const r of ranges) {
            console.log('        [range] gender=' + r.gender + ' age=' + r.ageFrom + r.ageFromUnit + '..' + r.ageTo + r.ageToUnit +
              ' low=' + r.lowerLimit + ' up=' + r.upperLimit + ' disp=' + JSON.stringify(r.displayOfReferenceRange) +
              ' notes=' + JSON.stringify(r.notes) + ' default=' + r.isDefault);
          }
          const vals = await prisma.labTestReferenceValue.findMany({ where: { paramId: p.id, deletedAt: null }, orderBy: { sortOrder: 'asc' } });
          for (const v of vals) {
            console.log('        [value] gender=' + v.gender + ' normal=' + JSON.stringify(v.normalValueText) +
              ' disp=' + JSON.stringify(v.displayOfReferenceRange) + ' notes=' + JSON.stringify(v.notes));
          }
        }
      }
    });
  } finally {
    await app.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
