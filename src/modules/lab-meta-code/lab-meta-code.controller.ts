import { Controller, Get, Query } from '@nestjs/common';
import { LabMetaCode } from '@prisma/client';
import { LabMetaCodeService } from './lab-meta-code.service';
import { ListLabMetaCodeQueryDto } from './dto/list-lab-meta-code-query.dto';

/**
 * Lab-test metadata dictionary read API — backs the Master Data editor's dropdown
 * option lists (methods, result units, sample types, result values, and the
 * gender/range/age option lists). Authenticated business route (global
 * `JwtAuthGuard`); responses are wrapped by the global meta envelope.
 */
@Controller('lab-meta-codes')
export class LabMetaCodeController {
  constructor(private readonly labMetaCodeService: LabMetaCodeService) {}

  /**
   * List dictionary entries, optionally filtered to a single `type`.
   * @param query optional `type` filter.
   * @returns the active dictionary rows (platform-level reference data).
   */
  @Get()
  findAll(@Query() query: ListLabMetaCodeQueryDto): Promise<LabMetaCode[]> {
    return this.labMetaCodeService.findAll(query.type);
  }
}
