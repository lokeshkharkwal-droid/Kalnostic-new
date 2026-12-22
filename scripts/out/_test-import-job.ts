import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { LegacyImportService } from '../../src/modules/legacy-import/legacy-import.service';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const svc = app.get(LegacyImportService);
  try {
    const job = await svc.start('571f58dd-d924-415c-b0ff-e7c035e9c1d5', 999999, 'test-admin');
    console.log('STARTED job', job.id, 'status', job.status);
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const j = await svc.get(job.id);
      console.log('poll', i, j.status, JSON.stringify(j.progress));
      if (j.status !== 'RUNNING') {
        console.log('FINAL status:', j.status);
        console.log('RESULT:', JSON.stringify(j.result));
        console.log('ERROR:', JSON.stringify(j.error));
        break;
      }
    }
  } finally {
    await app.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
