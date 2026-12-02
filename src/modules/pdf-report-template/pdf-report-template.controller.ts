import {
  UseGuards,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { AuditAction, AuditModule } from '@prisma/client';
import type { Response } from 'express';
import { PdfReportTemplateService } from './pdf-report-template.service';
import { PdfTemplateConfigService } from './pdf-template-config.service';
import { CreatePdfReportTemplateDto } from './dto/create-pdf-report-template.dto';
import { UpdatePdfReportTemplateDto } from './dto/update-pdf-report-template.dto';
import { ListPdfReportTemplateQueryDto } from './dto/list-pdf-report-template-query.dto';
import { GeneratePdfDto } from './dto/generate-pdf.dto';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { Audit } from '../../common/decorators/audit.decorator';
import {
  PDF_REPORT_TEMPLATE_TYPES,
  PDF_REPORT_TEMPLATE_TYPE_LABELS,
  PdfReportTemplateType,
  isPdfReportTemplateType,
} from './constants/pdf-report-template-types.constant';
import { InvalidPdfReportTemplateTypeException } from './exceptions/pdf-report-template.exceptions';

/**
 * PDF report template endpoints (business-authenticated; tenant comes from the
 * JWT). The global `JwtAuthGuard` protects all routes. Controllers stay thin —
 * the service holds all logic; the `ResponseInterceptor` builds the envelope
 * (except `generate`, which streams a raw PDF via a library-specific response).
 */
@Controller('pdf-report-templates')
@UseGuards(PermissionGuard)
export class PdfReportTemplateController {
  constructor(
    private readonly service: PdfReportTemplateService,
    private readonly configService: PdfTemplateConfigService,
  ) {}

  /**
   * Create a PDF report template in the caller's tenant.
   */
  @Post()
  @RequirePermission(PERMISSION_KEYS.BA_TPL_ADD_REPORT)
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.CREATE,
    description: 'Created a PDF report template',
  })
  create(
    @CurrentTenant() tenantId: string,
    @Body() dto: CreatePdfReportTemplateDto,
  ) {
    return this.service.create(tenantId, dto);
  }

  /**
   * List templates in the caller's tenant (paginated; optional `search`, `type`,
   * `status`, and `branchId` filters).
   */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @Query() query: ListPdfReportTemplateQueryDto,
  ) {
    return this.service.findAllForTenant(
      tenantId,
      query.page ?? 1,
      query.limit ?? 20,
      {
        search: query.search,
        type: query.type,
        status: query.status,
        branchId: query.branchId,
      },
    );
  }

  /**
   * Browse active SITE_ADMIN global PDF report templates (read-only) so the
   * tenant can pick one to import. Declared before `:id` so `global` isn't
   * matched as an id.
   */
  @Get('global')
  findGlobal(@Query() query: ListPdfReportTemplateQueryDto) {
    return this.service.findAllGlobal(query.page ?? 1, query.limit ?? 20, {
      search: query.search,
      type: query.type,
      status: query.status,
    });
  }

  /**
   * Clone a SITE_ADMIN global PDF report template into the caller's tenant.
   * Idempotent — a template already imported returns the existing copy.
   */
  @Post('global/:id/clone')
  @RequirePermission(PERMISSION_KEYS.BA_TPL_ADD_REPORT)
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.CREATE,
    description: 'Cloned a Site Admin PDF report template into the tenant',
  })
  clone(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.service.cloneToTenant(id, tenantId);
  }

  /**
   * Render a SITE_ADMIN global PDF report template to a PDF and stream it back
   * (`application/pdf`), so the Global Templates picker can preview a template
   * before importing it. Declared before `:id` so `global` isn't matched as an
   * id. Mirrors `:id/generate` but resolves the template from the global
   * (tenant-less) scope.
   */
  @Post('global/:id/generate')
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.OTHER,
    description: 'Previewed a Site Admin PDF report template',
  })
  async generateGlobal(
    @Param('id') id: string,
    @Body() dto: GeneratePdfDto,
    @Res() res: Response,
  ): Promise<void> {
    const pdf = await this.service.generateGlobalPdf(id, dto);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report-${id}.pdf"`);
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /**
   * List the supported template type keys + labels for the frontend select.
   * Declared before `:id` so it isn't captured as an id.
   */
  @Get('options/types')
  listTypes(): {
    types: readonly PdfReportTemplateType[];
    labels: Record<PdfReportTemplateType, string>;
  } {
    return {
      types: PDF_REPORT_TEMPLATE_TYPES,
      labels: PDF_REPORT_TEMPLATE_TYPE_LABELS,
    };
  }

  /**
   * Resolve the template mapped to a document `type` (the Configuration default
   * for the caller's active branch, falling back to the first active template of
   * that type) and render it to a PDF, streamed back as `application/pdf`.
   *
   * Lets another app render a document by TYPE without knowing a specific
   * template id — e.g. the inventory app renders a sales invoice via
   * `render-by-type/inventory_invoice`, honouring whatever template the tenant
   * mapped on the Configuration screen. Declared before `:id` so `render-by-type`
   * isn't captured as a template id.
   */
  @Post('render-by-type/:type')
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.OTHER,
    description: 'Rendered a PDF for a document type via the mapped template',
  })
  async renderByType(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('type') type: string,
    @Body() dto: GeneratePdfDto,
    @Res() res: Response,
  ): Promise<void> {
    if (!isPdfReportTemplateType(type)) {
      throw new InvalidPdfReportTemplateTypeException(type);
    }
    const templateId = await this.configService.resolveTemplateIdForType(
      tenantId,
      profile.branchId,
      type,
    );
    const pdf = await this.service.generatePdf(
      templateId,
      tenantId,
      await this.service.withTenantBranding(tenantId, dto),
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${type}-${templateId}.pdf"`,
    );
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /**
   * Fetch one template by id.
   */
  @Get(':id')
  findOne(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.service.findById(id, tenantId);
  }

  /**
   * Update a template.
   */
  @Patch(':id')
  @RequirePermission(PERMISSION_KEYS.BA_TPL_EDIT_REPORT)
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.UPDATE,
    description: 'Updated a PDF report template',
  })
  update(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdatePdfReportTemplateDto,
  ) {
    return this.service.update(id, tenantId, dto);
  }

  /**
   * Soft-delete a template.
   */
  @Delete(':id')
  @RequirePermission(PERMISSION_KEYS.BA_TPL_DELETE_REPORT)
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.DELETE,
    description: 'Deleted a PDF report template',
  })
  remove(@CurrentTenant() tenantId: string, @Param('id') id: string) {
    return this.service.remove(id, tenantId);
  }

  /**
   * Render a template to a PDF and stream it back (`application/pdf`). Uses a
   * library-specific response so the `ResponseInterceptor` does not wrap the
   * binary in the JSON envelope.
   */
  @Post(':id/generate')
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.OTHER,
    description: 'Generated a PDF from a report template',
  })
  async generate(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
    @Body() dto: GeneratePdfDto,
    @Res() res: Response,
  ): Promise<void> {
    const pdf = await this.service.generatePdf(id, tenantId, dto);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report-${id}.pdf"`);
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }

  /**
   * Render this template's block document (`doc`) to preview HTML against sample
   * data, for the Advance PDF editor's live iframe. Returns raw `text/html` (a
   * library-specific response) so the `ResponseInterceptor` does not wrap it in
   * the JSON envelope.
   */
  @Get(':id/preview-html')
  async previewHtml(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const html = await this.service.renderDocHtml(id, tenantId);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  }

  /**
   * Render this template's block document (`doc`) to a PDF and stream it back.
   * The block-designer counterpart of `generate` (which renders the classic
   * HTML `meta` model).
   */
  @Post(':id/render')
  @Audit({
    module: AuditModule.PDF_REPORT_TEMPLATE,
    action: AuditAction.OTHER,
    description: 'Rendered a PDF from an Advance PDF report template',
  })
  async render(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const pdf = await this.service.renderDocPdf(id, tenantId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="report-${id}.pdf"`);
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  }
}
