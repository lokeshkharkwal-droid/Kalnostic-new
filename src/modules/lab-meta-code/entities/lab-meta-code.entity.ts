import { LabMetaCode } from '@prisma/client';

/**
 * A lab-test metadata dictionary entry (a Master Data editor dropdown option).
 * Thin alias over the Prisma model — the API returns rows as-is inside the global
 * meta envelope.
 */
export type LabMetaCodeEntity = LabMetaCode;
