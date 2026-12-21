import { Injectable } from '@nestjs/common';
import { LabMetaCode, LabMetaCodeType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Read access to the lab-test metadata dictionary — the Master Data editor's
 * dropdown option lists (methods, result units, sample types, result values and
 * the gender/range/age option lists), ported from legacy EzHealthTrack
 * `lab_master_codes`.
 *
 * This is PLATFORM-LEVEL reference data (CLAUDE.md §4.6 exception): one global
 * table shared by every tenant, so queries carry NO `tenantId` and the table has
 * no RLS policy. Write access is seed-only (`scripts/seed-lab-meta-codes.ts`);
 * this service is read-only.
 */
@Injectable()
export class LabMetaCodeService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * List active dictionary entries, ordered for display (by group, then the
   * curated `sortOrder`, then label). Platform-level data — no tenant filter.
   * @param type optional dictionary group to restrict to (e.g. `METHOD`).
   * @returns the matching active {@link LabMetaCode} rows.
   */
  async findAll(type?: LabMetaCodeType): Promise<LabMetaCode[]> {
    return this.prisma.labMetaCode.findMany({
      where: { deletedAt: null, isActive: true, ...(type ? { type } : {}) },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }, { label: 'asc' }],
    });
  }
}
