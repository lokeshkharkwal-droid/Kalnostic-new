import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PDFOptions } from 'puppeteer';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { BranchService } from '../branch/branch.service';
import { PdfService, type PdfRenderOptions } from '../pdf/pdf.service';
import {
  TemplateRenderService,
  extractImageTokens,
  PreparedPdfHtml,
} from './services/template-render.service';
import {
  resolvePageMarginsMm,
  withProvisionalMarking,
} from './services/pdf-document.util';
import { LatteReportRenderService } from './services/latte-render.service';
import { isLatteBody } from './services/latte-renderer.util';
import { CreatePdfReportTemplateDto } from './dto/create-pdf-report-template.dto';
import { UpdatePdfReportTemplateDto } from './dto/update-pdf-report-template.dto';
import { GeneratePdfDto } from './dto/generate-pdf.dto';
import { PdfTemplateMetaDto } from './dto/pdf-template-meta.dto';
import { PdfReportTemplateEntity } from './entities/pdf-report-template.entity';
import {
  DEFAULT_PDF_REPORT_TEMPLATE_TYPE,
  isPdfReportTemplateType,
  PdfReportTemplateType,
} from './constants/pdf-report-template-types.constant';
import {
  PdfTemplateMeta,
  PdfPageSize,
  PDF_TEMPLATE_META_DEFAULTS,
  PDF_PAGE_DIMENSIONS_MM,
} from './constants/pdf-template-meta.constant';
import {
  InvalidPdfReportTemplateTypeException,
  PdfGenerationFailedException,
  PdfReportTemplateNameConflictException,
  PdfReportTemplateNotFoundException,
} from './exceptions/pdf-report-template.exceptions';
import type { AdvanceDocument } from './advance/types';
import {
  buildAdvancePdfRender,
  renderAdvanceDocumentToHtml,
} from './advance/renderer';
import {
  defaultDocument,
  sampleContext,
  toAdvanceContextType,
} from './advance/sample-context';

/**
 * PDF report template management. Tenant-scoped, branch-level (CLAUDE.md §4.6).
 * Every query carries `tenantId` (defence in depth on top of RLS, §4.3) and
 * filters soft-deleted rows. Page + section settings live in the `meta` JSON,
 * always persisted complete (client partial merged over defaults). PDF rendering
 * delegates to `TemplateRenderService` (placeholders) + `PdfService` (Puppeteer).
 */
/**
 * Fill an image-valued tag (`header_image`, `shop_logo`) in a flat render
 * context: `images[key]` (so a `{key}` in text becomes an `<img>`, see
 * `BARE_IMAGE_TAG_KEYS`) and `variables[key]` (the URL, for
 * `<img src="{key}">`). With no URL the variable is `''`, so the tag prints
 * nothing — as the legacy engine did. Caller-supplied values win.
 */
function withImageTag(
  context: GeneratePdfDto,
  key: string,
  url: string | null | undefined,
): GeneratePdfDto {
  const src = (url ?? '').trim();
  const variables = { ...(context.variables ?? {}) };
  if (!(key in variables)) {
    variables[key] = src;
  }
  const images = { ...(context.images ?? {}) };
  if (src && !(key in images)) {
    images[key] = src;
  }
  return { ...context, variables, images };
}

/** Expose the template's uploaded header image to the `{header_image}` tag. */
function withHeaderImage(
  meta: PdfTemplateMeta,
  context: GeneratePdfDto,
): GeneratePdfDto {
  return withImageTag(context, 'header_image', meta.header_image);
}

@Injectable()
export class PdfReportTemplateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly branchService: BranchService,
    private readonly pdfService: PdfService,
    private readonly renderService: TemplateRenderService,
    private readonly latteRenderService: LatteReportRenderService,
  ) {}

  /**
   * Create a PDF report template in a tenant. The `branchId` (if supplied) is
   * validated against the caller's tenant first (§4.7); `meta` is merged over
   * the defaults so the stored blob is always complete.
   * @param tenantId owning tenant
   * @param dto validated payload (no `tenantId` — from context)
   * @returns the created template
   * @throws BranchNotFoundException if `branchId` isn't an active branch of the tenant
   * @throws PdfReportTemplateNameConflictException if the name is already used by
   *   an active template in this tenant
   */
  async create(
    tenantId: string,
    dto: CreatePdfReportTemplateDto,
  ): Promise<PdfReportTemplateEntity> {
    const type = this.assertType(dto.type ?? DEFAULT_PDF_REPORT_TEMPLATE_TYPE);
    if (dto.branchId) {
      await this.branchService.findById(dto.branchId, tenantId);
    }
    const meta = this.normalizeMeta(dto.meta);
    try {
      return await this.prisma.withTenant(tenantId, async (tx) => {
        const created = await tx.pdfReportTemplate.create({
          data: {
            tenantId,
            branchId: dto.branchId ?? null,
            type,
            name: dto.name.trim(),
            isActive: dto.isActive ?? true,
            meta: meta,
            doc: dto.doc ? (dto.doc as Prisma.InputJsonValue) : undefined,
          },
        });
        // Register this template's uploaded images so their `{{image:<id>}}`
        // tokens are reusable in other templates (see syncImageRegistry).
        await this.syncImageRegistry(tx, tenantId, meta);
        return created;
      });
    } catch (e) {
      this.rethrowUniqueViolation(e, dto.name);
      throw e;
    }
  }

  /**
   * List active PDF report templates for a tenant (offset pagination).
   * @param tenantId tenant scope
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @param filters optional case-insensitive `search` (name), `type`,
   *   active/inactive `status`, and `branchId` filters
   */
  async findAllForTenant(
    tenantId: string,
    page = 1,
    limit = 20,
    filters: {
      search?: string;
      type?: PdfReportTemplateType;
      status?: 'ACTIVE' | 'INACTIVE';
      branchId?: string;
    } = {},
  ): Promise<PaginatedResult<PdfReportTemplateEntity>> {
    const where: Prisma.PdfReportTemplateWhereInput = {
      tenantId,
      deletedAt: null,
    };
    const search = filters.search?.trim();
    if (search) {
      where.name = { contains: search, mode: 'insensitive' };
    }
    if (filters.type) {
      where.type = filters.type;
    }
    if (filters.status) {
      where.isActive = filters.status === 'ACTIVE';
    }
    if (filters.branchId) {
      where.branchId = filters.branchId;
    }
    const data = await this.prisma.pdfReportTemplate.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    });
    const total = await this.prisma.pdfReportTemplate.count({ where });
    return { data, total, page, limit };
  }

  /**
   * Fetch one active template scoped to its tenant.
   * @param id template id
   * @param tenantId tenant scope
   * @throws PdfReportTemplateNotFoundException if missing or soft-deleted
   */
  async findById(
    id: string,
    tenantId: string,
  ): Promise<PdfReportTemplateEntity> {
    const template = await this.prisma.pdfReportTemplate.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!template) {
      throw new PdfReportTemplateNotFoundException(id);
    }
    return template;
  }

  /**
   * Update a template. A supplied `branchId` is re-validated against the tenant;
   * a supplied `meta` REPLACES the stored blob (re-merged over defaults).
   * @param id template id
   * @param tenantId tenant scope
   * @param dto partial update
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   * @throws BranchNotFoundException if a new `branchId` isn't an active branch of the tenant
   * @throws PdfReportTemplateNameConflictException on a name collision
   */
  async update(
    id: string,
    tenantId: string,
    dto: UpdatePdfReportTemplateDto,
  ): Promise<PdfReportTemplateEntity> {
    await this.findById(id, tenantId);
    if (dto.branchId) {
      await this.branchService.findById(dto.branchId, tenantId);
    }
    const data: Prisma.PdfReportTemplateUpdateInput = {};
    if (dto.type !== undefined) data.type = this.assertType(dto.type);
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.branchId !== undefined) data.branchId = dto.branchId;
    const meta =
      dto.meta !== undefined ? this.normalizeMeta(dto.meta) : undefined;
    if (meta !== undefined) {
      data.meta = meta;
    }
    if (dto.doc !== undefined) {
      data.doc = dto.doc as Prisma.InputJsonValue;
    }
    try {
      return await this.prisma.withTenant(tenantId, async (tx) => {
        const updated = await tx.pdfReportTemplate.update({
          where: { id },
          data,
        });
        // Keep the reusable-image registry in sync with the saved meta.images.
        if (meta !== undefined) {
          await this.syncImageRegistry(tx, tenantId, meta);
        }
        return updated;
      });
    } catch (e) {
      this.rethrowUniqueViolation(e, dto.name ?? '');
      throw e;
    }
  }

  /**
   * Soft-delete a template (sets `deletedAt`; the row is preserved).
   * @param id template id
   * @param tenantId tenant scope
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   */
  async remove(id: string, tenantId: string): Promise<PdfReportTemplateEntity> {
    await this.findById(id, tenantId);
    return this.prisma.withTenant(tenantId, (tx) =>
      tx.pdfReportTemplate.update({
        where: { id },
        data: { deletedAt: new Date() },
      }),
    );
  }

  /**
   * Render a template to a PDF buffer: interpolate the supplied context into the
   * header/body/footer HTML (placeholders, images, repeating sections, signing
   * authority tags), then print to PDF with page settings from `meta`.
   * Auto-selects the engine by the body's syntax (mirrors
   * {@link renderReportBodyFragment}): a **Latte** body
   * (`{foreach}`/`{if}`/`{var}`/`{$…}`, e.g. an ezHealthTrack-style `lab_report`
   * template) is rendered with the Latte engine against the object-shaped
   * `latteData`; a **flat** body (`{tag}`/`{{#each}}`/`{{image:…}}`) goes through
   * {@link TemplateRenderService}. Without this split the flat renderer would emit
   * a Latte template's control tags verbatim into the PDF.
   * @param id template id
   * @param tenantId tenant scope
   * @param context render data (variables, images, sections, signatories)
   * @param latteData object-shaped Latte context (`tests`, approver fields) — used
   * only when the template body is Latte; omit for purely flat templates
   * @returns the generated PDF bytes
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   * @throws PdfGenerationFailedException if rendering fails
   */
  /**
   * The id of the first active (non-deleted) template of `type` in the tenant,
   * used as the fallback when no Configuration default is mapped for the type.
   * Returns null when the tenant has no active template of that type.
   * @param tenantId tenant scope
   * @param type a `PDF_REPORT_TEMPLATE_TYPES` key
   */
  async findDefaultTemplateIdByType(
    tenantId: string,
    type: string,
  ): Promise<string | null> {
    const template = await this.prisma.pdfReportTemplate.findFirst({
      where: { tenantId, type, isActive: true, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    return template?.id ?? null;
  }

  /**
   * Render a saved template with the given data and return the PDF bytes.
   * @param id template id
   * @param tenantId tenant scope
   * @param context flat-engine render data (variables, images, sections)
   * @param latteData data for a Latte body (used only when the body is Latte)
   * @param renderOptions opt-in PDF behaviour switches; omitted = unchanged
   * @throws PdfReportTemplateNotFoundException if the template is missing
   * @throws PdfGenerationFailedException if the PDF cannot be produced
   */
  async generatePdf(
    id: string,
    tenantId: string,
    context: GeneratePdfDto,
    latteData?: Record<string, unknown>,
    renderOptions?: PdfRenderOptions,
    provisionalBanner = false,
  ): Promise<Buffer> {
    const template = await this.findById(id, tenantId);
    const storedMeta = this.readMeta(template.meta);
    // A document with no final test (CR-04): page-wide banner, watermark and disclaimer.
    const meta = provisionalBanner
      ? withProvisionalMarking(storedMeta)
      : storedMeta;
    const prepared = isLatteBody(meta.body_html)
      ? this.latteRenderService.render(
          meta,
          latteData ?? {},
          await this.resolveTemplateImages(tenantId, meta, context.images),
        )
      : this.renderService.render(
          meta,
          await this.withRegistryImages(tenantId, meta, context),
        );
    try {
      const pdfOptions = this.metaToPdfOptions(meta, prepared);
      return renderOptions
        ? await this.pdfService.htmlToPdf(
            prepared.bodyHtml,
            pdfOptions,
            renderOptions,
          )
        : await this.pdfService.htmlToPdf(prepared.bodyHtml, pdfOptions);
    } catch (e) {
      throw new PdfGenerationFailedException(id, (e as Error).message);
    }
  }

  /**
   * Render a single-report template's interpolated BODY fragment to an HTML
   * string (no page/`<!DOCTYPE>` wrapper, no header/footer) — mirrors
   * {@link generatePdf} but returns the body only. Used by the `lab_all_report`
   * context builder to render each test through its own configured
   * `lab_report` template, exactly as ezHealthTrack's `get_body_section()` does,
   * so each test's `body_html` preserves the full designed report structure.
   * @param id single-report template id
   * @param tenantId tenant scope
   * @param context the report's render data (variables, images, sections)
   * @returns the interpolated body HTML fragment
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   */
  async renderBodyFragment(
    id: string,
    tenantId: string,
    context: GeneratePdfDto,
  ): Promise<string> {
    const template = await this.findById(id, tenantId);
    const meta = this.readMeta(template.meta);
    const context2 = await this.withRegistryImages(tenantId, meta, context);
    return this.renderService.renderBodyFragment(meta, context2);
  }

  /**
   * Render a single test's body fragment for a Lab All Report, auto-selecting
   * the engine by the template body's syntax:
   *  - a **Latte** body (`{foreach}`/`{if}`/`{var}`/`{$…}`) is rendered with the
   *    object-shaped `latteData` (`tests[0]` = this test) so its conditionals run
   *    as authored — the faithful path for ezHealthTrack-style templates;
   *  - a **flat** body (`{tag}` / `{{#each results}}` / `{{image:…}}`) goes
   *    through {@link TemplateRenderService.renderBodyFragment} with `flatContext`
   *    (the same registry-image resolution a normal single print uses).
   *
   * Both inputs are cheaply derived from the SAME report data (see
   * `LabReportService.buildReportBodyHtml`), so this costs no extra queries.
   * @param id the resolved single-test `lab_report` template id
   * @param tenantId tenant scope
   * @param flatContext flat-engine data (variables, images, sections)
   * @param latteData Latte-engine data (`tests`, approver fields)
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   */
  async renderReportBodyFragment(
    id: string,
    tenantId: string,
    flatContext: GeneratePdfDto,
    latteData: Record<string, unknown>,
  ): Promise<string> {
    const template = await this.findById(id, tenantId);
    const meta = this.readMeta(template.meta);
    if (isLatteBody(meta.body_html)) {
      return this.latteRenderService.renderBodyFragment(
        meta,
        latteData,
        await this.resolveTemplateImages(tenantId, meta, flatContext.images),
      );
    }
    const context2 = await this.withRegistryImages(tenantId, meta, flatContext);
    return this.renderService.renderBodyFragment(meta, context2);
  }

  /**
   * Render a `lab_all_report`-type template to a PDF, one continuous document for
   * the whole order (unlike {@link generatePdf} there is no `pdf-lib` merge).
   *
   * Auto-selects the engine by the body's syntax:
   *  - a **Latte** body (`{foreach $report_tests->tests}` …) renders via
   *    {@link LatteReportRenderService} against the order-scoped
   *    `report_tests`/`header_fields` Latte context — the template iterates every
   *    test and manages its own per-test page headers/breaks;
   *  - a **flat** body (`{{#each reports}}` / `{tag}`, e.g. the seeded "Sample Lab
   *    All Reports") falls back to {@link TemplateRenderService} against
   *    `flatContext` (`variables` + `sections.reports`/`sections.results`).
   * Without this fallback a flat all-report template would be fed to the Latte
   * engine, which leaves its `{{#each}}`/`{tag}` markup un-rendered.
   * @param id template id (a `lab_all_report` / `patient_lab_all_report` template)
   * @param tenantId tenant scope
   * @param context the Latte data (`report_tests`, `header_fields`)
   * @param flatContext flat-engine data used only when the body is flat
   * @returns the generated PDF bytes
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   * @throws PdfGenerationFailedException if rendering fails
   */
  async generateLattePdf(
    id: string,
    tenantId: string,
    context: Record<string, unknown>,
    flatContext?: GeneratePdfDto,
    provisionalBanner = false,
  ): Promise<Buffer> {
    const template = await this.findById(id, tenantId);
    const storedMeta = this.readMeta(template.meta);
    // CR-04: page-wide marking only for a flat template. A Latte all-reports template prints each test in
    // its own block, and each provisional block already carries its banner, watermark and disclaimer.
    const meta =
      provisionalBanner && !isLatteBody(storedMeta.body_html)
        ? withProvisionalMarking(storedMeta)
        : storedMeta;
    const prepared = isLatteBody(meta.body_html)
      ? this.latteRenderService.render(
          meta,
          context,
          await this.resolveTemplateImages(tenantId, meta, flatContext?.images),
        )
      : this.renderService.render(
          meta,
          await this.withRegistryImages(tenantId, meta, flatContext ?? {}),
        );
    try {
      return await this.pdfService.htmlToPdf(
        prepared.bodyHtml,
        this.metaToPdfOptions(meta, prepared),
      );
    } catch (e) {
      throw new PdfGenerationFailedException(id, (e as Error).message);
    }
  }

  /**
   * Read a template's `type` (used to decide whether "Print All Reports" should
   * route through the Latte all-reports path or the legacy per-report merge).
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   */
  async getType(id: string, tenantId: string): Promise<PdfReportTemplateType> {
    const template = await this.findById(id, tenantId);
    return this.assertType(template.type);
  }

  // ── SITE_ADMIN global templates (tenant_id NULL) ─────────────────────────────
  // Global templates are shared across tenants and managed by SiteAdmin. They
  // carry no tenant and no branch, so writes go through the plain Prisma client
  // (no `withTenant` GUC) — the RLS `WITH CHECK` permits NULL-tenant rows only
  // when the connection has no tenant set (mirrors the categories pattern).

  /**
   * Create a global (SITE_ADMIN) PDF report template. `branchId` is forced null
   * (global templates are never branch-scoped); `meta` is merged over defaults.
   * @param dto validated payload
   * @returns the created global template
   * @throws PdfReportTemplateNameConflictException on a name collision
   */
  async createGlobalTemplate(
    dto: CreatePdfReportTemplateDto,
  ): Promise<PdfReportTemplateEntity> {
    const type = this.assertType(dto.type ?? DEFAULT_PDF_REPORT_TEMPLATE_TYPE);
    const meta = this.normalizeMeta(dto.meta);
    try {
      const created = await this.prisma.pdfReportTemplate.create({
        data: {
          tenantId: null,
          branchId: null,
          type,
          name: dto.name.trim(),
          isActive: dto.isActive ?? true,
          meta: meta,
          doc: dto.doc ? (dto.doc as Prisma.InputJsonValue) : undefined,
        },
      });
      // Register images under the global (NULL-tenant) registry so their tokens
      // are reusable across global templates.
      await this.syncImageRegistry(this.prisma, null, meta);
      return created;
    } catch (e) {
      this.rethrowUniqueViolation(e, dto.name);
      throw e;
    }
  }

  /**
   * List active global (SITE_ADMIN) templates (offset pagination).
   * @param page 1-based page (default 1)
   * @param limit page size (default 20)
   * @param filters optional case-insensitive `search` (name), `type`, `status`
   */
  async findAllGlobal(
    page = 1,
    limit = 20,
    filters: {
      search?: string;
      type?: PdfReportTemplateType;
      status?: 'ACTIVE' | 'INACTIVE';
    } = {},
  ): Promise<PaginatedResult<PdfReportTemplateEntity>> {
    const where: Prisma.PdfReportTemplateWhereInput = {
      tenantId: null,
      deletedAt: null,
    };
    const search = filters.search?.trim();
    if (search) {
      where.name = { contains: search, mode: 'insensitive' };
    }
    if (filters.type) {
      where.type = filters.type;
    }
    if (filters.status) {
      where.isActive = filters.status === 'ACTIVE';
    }
    const data = await this.prisma.pdfReportTemplate.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    });
    const total = await this.prisma.pdfReportTemplate.count({ where });
    return { data, total, page, limit };
  }

  /**
   * Fetch one active global (SITE_ADMIN) template.
   * @param id template id
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted/not global
   */
  async findGlobalById(id: string): Promise<PdfReportTemplateEntity> {
    const template = await this.prisma.pdfReportTemplate.findFirst({
      where: { id, tenantId: null, deletedAt: null },
    });
    if (!template) {
      throw new PdfReportTemplateNotFoundException(id);
    }
    return template;
  }

  /**
   * Update a global (SITE_ADMIN) template. A supplied `meta` REPLACES the stored
   * blob (re-merged over defaults); `branchId` is ignored (always null).
   * @param id template id
   * @param dto partial update
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted/not global
   * @throws PdfReportTemplateNameConflictException on a name collision
   */
  async updateGlobal(
    id: string,
    dto: UpdatePdfReportTemplateDto,
  ): Promise<PdfReportTemplateEntity> {
    await this.findGlobalById(id);
    const data: Prisma.PdfReportTemplateUpdateInput = {};
    if (dto.type !== undefined) data.type = this.assertType(dto.type);
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    const meta =
      dto.meta !== undefined ? this.normalizeMeta(dto.meta) : undefined;
    if (meta !== undefined) {
      data.meta = meta;
    }
    if (dto.doc !== undefined) {
      data.doc = dto.doc as Prisma.InputJsonValue;
    }
    try {
      const updated = await this.prisma.pdfReportTemplate.update({
        where: { id },
        data,
      });
      if (meta !== undefined) {
        await this.syncImageRegistry(this.prisma, null, meta);
      }
      return updated;
    } catch (e) {
      this.rethrowUniqueViolation(e, dto.name ?? '');
      throw e;
    }
  }

  /**
   * Soft-delete a global (SITE_ADMIN) template.
   * @param id template id
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted/not global
   */
  async removeGlobal(id: string): Promise<PdfReportTemplateEntity> {
    await this.findGlobalById(id);
    return this.prisma.pdfReportTemplate.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /**
   * Render a global (SITE_ADMIN) template to a PDF buffer (see `generatePdf`).
   * Auto-selects the engine by the body's syntax exactly as `generatePdf` does,
   * so a template previews identically here (site-admin) and once cloned into a
   * tenant: a **Latte** body (`{foreach}`/`{if}`/`{$…}`) renders through
   * `LatteReportRenderService`, a **flat** body (`{tag}`/`{{#each}}`/`{{image:…}}`)
   * through `TemplateRenderService`. This is a placeholder preview, so the Latte
   * path runs with an empty data context (unresolved fields collapse to blanks
   * rather than the control tags leaking through as literal text).
   * @param id template id
   * @param context render data (variables, images, sections, signatories)
   * @returns the generated PDF bytes
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted/not global
   * @throws PdfGenerationFailedException if rendering fails
   */
  async generateGlobalPdf(
    id: string,
    context: GeneratePdfDto,
  ): Promise<Buffer> {
    const template = await this.findGlobalById(id);
    const meta = this.readMeta(template.meta);
    const prepared = isLatteBody(meta.body_html)
      ? this.latteRenderService.render(
          meta,
          {},
          await this.resolveTemplateImages(null, meta, context.images),
        )
      : this.renderService.render(
          meta,
          await this.withRegistryImages(null, meta, context),
        );
    try {
      return await this.pdfService.htmlToPdf(
        prepared.bodyHtml,
        this.metaToPdfOptions(meta, prepared),
      );
    } catch (e) {
      throw new PdfGenerationFailedException(id, (e as Error).message);
    }
  }

  /**
   * Clone a SITE_ADMIN global PDF report template into the caller's tenant.
   * Idempotent: a template already cloned into the tenant returns the existing
   * copy (matched on `clonedFromId`). The clone keeps the source
   * name/type/meta/doc, is tenant-wide (`branchId` null), and records
   * `clonedFromId`. Runs inside `withTenant` — the pdf_report_templates RLS
   * policy permits reading the NULL-tenant source while a tenant GUC is set.
   * @param id the SITE_ADMIN global template to clone
   * @param tenantId caller's tenant (from JWT)
   * @returns the tenant template (existing clone or newly created)
   * @throws PdfReportTemplateNotFoundException if the source isn't a live global template
   * @throws PdfReportTemplateNameConflictException if the name clashes with an
   *   existing active tenant template
   */
  async cloneToTenant(
    id: string,
    tenantId: string,
  ): Promise<PdfReportTemplateEntity> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const existing = await tx.pdfReportTemplate.findFirst({
        where: { tenantId, clonedFromId: id, deletedAt: null },
      });
      if (existing) {
        return existing;
      }
      const source = await tx.pdfReportTemplate.findFirst({
        where: { id, tenantId: null, deletedAt: null },
      });
      if (!source) {
        throw new PdfReportTemplateNotFoundException(id);
      }
      try {
        return await tx.pdfReportTemplate.create({
          data: {
            tenantId,
            branchId: null,
            clonedFromId: id,
            type: source.type,
            name: source.name,
            isActive: source.isActive,
            meta: source.meta as Prisma.InputJsonValue,
            doc:
              source.doc === null
                ? undefined
                : (source.doc as Prisma.InputJsonValue),
          },
        });
      } catch (e) {
        this.rethrowUniqueViolation(e, source.name);
        throw e;
      }
    });
  }

  // ── Advance (block-based) rendering ──────────────────────────────────────────
  // Block templates store an `AdvanceDocument` in the `doc` column and are
  // rendered by the ported block renderer against SAMPLE context data (site-admin
  // previews are never bound to a real order). `preview-html` feeds the editor
  // iframe; `renderDocPdf` powers "Open PDF" / the listing preview.

  /**
   * Render a tenant template's block document to preview HTML (sample data).
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   */
  async renderDocHtml(id: string, tenantId: string): Promise<string> {
    const template = await this.findById(id, tenantId);
    return renderAdvanceDocumentToHtml({
      doc: this.readDoc(template.doc),
      context: sampleContext(toAdvanceContextType(template.type)),
    });
  }

  /**
   * Render a tenant template's block document to a PDF buffer (sample data).
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted
   * @throws PdfGenerationFailedException if rendering fails
   */
  async renderDocPdf(id: string, tenantId: string): Promise<Buffer> {
    const template = await this.findById(id, tenantId);
    return this.docToPdf(id, template.doc, template.type);
  }

  /**
   * Render a global (SITE_ADMIN) template's block document to preview HTML.
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted/not global
   */
  async renderGlobalDocHtml(id: string): Promise<string> {
    const template = await this.findGlobalById(id);
    return renderAdvanceDocumentToHtml({
      doc: this.readDoc(template.doc),
      context: sampleContext(toAdvanceContextType(template.type)),
    });
  }

  /**
   * Render a global (SITE_ADMIN) template's block document to a PDF buffer.
   * @throws PdfReportTemplateNotFoundException if missing/soft-deleted/not global
   * @throws PdfGenerationFailedException if rendering fails
   */
  async renderGlobalDocPdf(id: string): Promise<Buffer> {
    const template = await this.findGlobalById(id);
    return this.docToPdf(id, template.doc, template.type);
  }

  /** Shared block-doc → PDF path (HTML build + Puppeteer via `PdfService`). */
  private async docToPdf(
    id: string,
    docJson: Prisma.JsonValue,
    type: string,
  ): Promise<Buffer> {
    const { html, options } = buildAdvancePdfRender({
      doc: this.readDoc(docJson),
      context: sampleContext(toAdvanceContextType(type)),
    });
    try {
      return await this.pdfService.htmlToPdf(html, options);
    } catch (e) {
      throw new PdfGenerationFailedException(id, (e as Error).message);
    }
  }

  /**
   * Coerce the stored `doc` JSON back into an `AdvanceDocument`, falling back to
   * the seed document when null/absent (e.g. a classic HTML template opened in
   * the block editor).
   */
  private readDoc(docJson: Prisma.JsonValue): AdvanceDocument {
    if (docJson && typeof docJson === 'object' && !Array.isArray(docJson)) {
      return docJson as unknown as AdvanceDocument;
    }
    return defaultDocument();
  }

  /**
   * Persist a template's uploaded images into the durable, tenant-wide
   * `PrintTemplateImage` registry so their `{{image:<id>}}` tokens become
   * REUSABLE across templates (a token copied from one template resolves when
   * pasted into another). Upserts every `meta.images` entry `[token → url]` and
   * resurrects a soft-deleted row. Rows are never removed when a template is
   * deleted/edited, so an image referenced elsewhere stays resolvable.
   *
   * A nullable `tenantId` participates in the `@@unique([tenantId, token])`, and
   * Prisma rejects `null` in a compound-unique `upsert` where-key, so this
   * find-then-write is used instead. A P2002 on create is a benign concurrent
   * race (the same token was inserted first) and is ignored.
   *
   * @param client a Prisma client/transaction (tenant path: a `withTenant` tx;
   *   global path: the base client) — reads/writes obey the row's RLS policy.
   * @param tenantId owning tenant, or `null` for a SITE_ADMIN global-template image
   * @param meta the normalized meta whose `images` map is being registered
   */
  private async syncImageRegistry(
    client: Prisma.TransactionClient,
    tenantId: string | null,
    meta: PdfTemplateMeta,
  ): Promise<void> {
    const images = meta.images ?? {};
    for (const [token, url] of Object.entries(images)) {
      if (!token || !url) {
        continue;
      }
      const existing = await client.printTemplateImage.findFirst({
        where: { tenantId, token },
        select: { id: true },
      });
      if (existing) {
        await client.printTemplateImage.update({
          where: { id: existing.id },
          data: { url, deletedAt: null },
        });
        continue;
      }
      try {
        await client.printTemplateImage.create({
          data: { tenantId, token, url },
        });
      } catch (e) {
        if (
          !(
            e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2002'
          )
        ) {
          throw e;
        }
      }
    }
  }

  /**
   * Build the render context, back-filling any `{{image:<id>}}` token referenced
   * in the template's header/body/footer that isn't in the template's own
   * `meta.images` from the tenant-wide `PrintTemplateImage` registry — this is
   * what makes a pasted token from another template resolve. Registry hits are
   * merged UNDER a caller-supplied `context.images` (runtime images still win),
   * and only cover the missing tokens so they never shadow the template's own
   * `meta.images` (which `render` applies).
   * @param tenantId tenant scope, or `null` for a global template
   * @param meta the template's normalized meta
   * @param context the incoming render context
   * @returns a context whose `images` includes resolved registry tokens
   */
  private async withRegistryImages(
    tenantId: string | null,
    meta: PdfTemplateMeta,
    context: GeneratePdfDto,
  ): Promise<GeneratePdfDto> {
    const withHeader = withHeaderImage(meta, context);
    const referenced = extractImageTokens(
      meta.header_html,
      meta.body_html,
      meta.footer_html,
    );
    const own = meta.images ?? {};
    const missing = referenced.filter((id) => !(id in own));
    if (!missing.length) {
      return withHeader;
    }
    const rows = await this.prisma.printTemplateImage.findMany({
      where: { tenantId, token: { in: missing }, deletedAt: null },
      select: { token: true, url: true },
    });
    if (!rows.length) {
      return withHeader;
    }
    const registry = Object.fromEntries(rows.map((r) => [r.token, r.url]));
    return {
      ...withHeader,
      images: { ...registry, ...(withHeader.images ?? {}) },
    };
  }

  /**
   * Add the caller tenant's business branding to a render-by-type context: the
   * business (tenant) logo `Tenant.logoUrl` as the `{shop_logo}` image tag —
   * the legacy ezHealthTrack inventory tag of the same name (`business_info`
   * logo). In text it prints an `<img>`, inside an attribute the URL (so legacy
   * `<img src="{shop_logo}">` markup keeps working); with no logo it prints
   * nothing. A caller-supplied `shop_logo` variable/image is left as-is.
   * @param tenantId the caller's tenant
   * @param context the incoming render context
   * @returns the context with `shop_logo` filled
   */
  async withTenantBranding(
    tenantId: string,
    context: GeneratePdfDto,
  ): Promise<GeneratePdfDto> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { logoUrl: true },
    });
    return withImageTag(context, 'shop_logo', tenant?.logoUrl);
  }

  /**
   * Resolve the effective `{{image:<id>}}` src map for a template into a flat
   * `id → src` object: the template's own `meta.images`, back-filled from the
   * tenant-wide `PrintTemplateImage` registry for any referenced token not
   * uploaded on this template (a token pasted from another template), with any
   * runtime `runtimeImages` winning on collisions. This mirrors the effective
   * map the flat renderer builds ({@link withRegistryImages} + `render`), but as
   * a plain map the Latte path can pre-substitute BEFORE Latte parsing — the
   * Latte engine cannot resolve uploaded/registry images on its own.
   * @param tenantId tenant scope, or `null` for a global template
   * @param meta the template's normalized meta
   * @param runtimeImages generate-time images (highest precedence)
   */
  private async resolveTemplateImages(
    tenantId: string | null,
    meta: PdfTemplateMeta,
    runtimeImages?: Record<string, string>,
  ): Promise<Record<string, string>> {
    const own = meta.images ?? {};
    const referenced = extractImageTokens(
      meta.header_html,
      meta.body_html,
      meta.footer_html,
    );
    const missing = referenced.filter((id) => !(id in own));
    let registry: Record<string, string> = {};
    if (missing.length) {
      const rows = await this.prisma.printTemplateImage.findMany({
        where: { tenantId, token: { in: missing }, deletedAt: null },
        select: { token: true, url: true },
      });
      registry = Object.fromEntries(rows.map((r) => [r.token, r.url]));
    }
    const header = meta.header_image?.trim();
    return {
      ...own,
      ...registry,
      ...(header ? { header_image: header } : {}),
      ...(runtimeImages ?? {}),
    };
  }

  /**
   * Merge a client's partial `meta` over the defaults so the persisted blob
   * always has every key. Undefined values are dropped so they can't clobber a
   * default.
   */
  private normalizeMeta(meta?: PdfTemplateMetaDto): PdfTemplateMeta {
    const provided = Object.fromEntries(
      Object.entries(meta ?? {}).filter(([, v]) => v !== undefined),
    );
    return { ...PDF_TEMPLATE_META_DEFAULTS, ...provided };
  }

  /** Coerce a stored JSON meta value back into a complete meta object. */
  private readMeta(meta: Prisma.JsonValue): PdfTemplateMeta {
    const stored =
      meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
    return { ...PDF_TEMPLATE_META_DEFAULTS, ...stored };
  }

  /**
   * Map the template's page settings to Puppeteer PDF options. The top/bottom
   * page margins reserve the bands into which Chromium paints the header/footer
   * templates on every page; `displayHeaderFooter` is enabled only when the
   * template actually has header/footer content (else a plain body-only PDF).
   *
   * The page size is rendered by **exact millimetre `width`/`height`** rather
   * than Puppeteer's `format`, because Chromium's `format` only knows a handful
   * of sizes (A0–A6, Letter, Legal, …) — it can't produce the full A/B/C series
   * or the custom barcode sizes we import from the legacy project. Notes:
   * - `format` is forced to `undefined`: Chromium gives `format` priority over
   *   `width`/`height`, and `PdfService.htmlToPdf` defaults `format` to `'A4'`,
   *   which would otherwise silently override our dimensions.
   * - Landscape swaps width/height ourselves — the `landscape` flag is ignored
   *   once explicit dimensions are set (mirrors legacy mPDF's `<size>-L`).
   */
  private metaToPdfOptions(
    meta: PdfTemplateMeta,
    prepared: PreparedPdfHtml,
  ): PDFOptions {
    const landscape = meta.orientation === 'L';
    // Use the shared margin resolver so the reserved header/footer bands are
    // byte-for-byte the space the edge templates fill (see `buildPdfDocuments`);
    // this is what keeps header/body/footer from bleeding into each other.
    const m = resolvePageMarginsMm(meta);
    const margin = {
      top: `${m.top}mm`,
      right: `${m.right}mm`,
      bottom: `${m.bottom}mm`,
      left: `${m.left}mm`,
    };
    const base: PDFOptions = {
      printBackground: true,
      margin,
      displayHeaderFooter: prepared.hasHeaderFooter,
      headerTemplate: prepared.headerTemplate,
      footerTemplate: prepared.footerTemplate,
    };

    const dims = PDF_PAGE_DIMENSIONS_MM[meta.page_size as PdfPageSize];
    if (!dims) {
      // Unreachable for validated input; guard against legacy/dirty meta so a
      // stored value outside the catalogue still renders instead of crashing.
      return {
        ...base,
        format: meta.page_size as PDFOptions['format'],
        landscape,
      };
    }

    const width = landscape ? dims.height : dims.width;
    const height = landscape ? dims.width : dims.height;
    return {
      ...base,
      format: undefined,
      width: `${width}mm`,
      height: `${height}mm`,
    };
  }

  /**
   * Defence-in-depth check that `type` is a supported key (the DTO's `@IsIn`
   * already covers the request path).
   * @throws InvalidPdfReportTemplateTypeException on an unsupported type
   */
  private assertType(type: string): PdfReportTemplateType {
    if (!isPdfReportTemplateType(type)) {
      throw new InvalidPdfReportTemplateTypeException(type);
    }
    return type;
  }

  /**
   * If the caught error is a Prisma unique-constraint violation (P2002) on the
   * per-tenant active-name index, throw the typed 409; otherwise return so the
   * caller can rethrow.
   */
  private rethrowUniqueViolation(e: unknown, name: string): void {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      throw new PdfReportTemplateNameConflictException(name);
    }
  }
}
