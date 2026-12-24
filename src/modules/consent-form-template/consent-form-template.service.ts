import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { hasVisibleRichText } from '../../common/utils/sanitize-rich-text.util';
import { CreateConsentFormTemplateDto } from './dto/create-consent-form-template.dto';
import { UpdateConsentFormTemplateDto } from './dto/update-consent-form-template.dto';
import { ListConsentFormTemplateDto } from './dto/list-consent-form-template.dto';
import { ConsentFormTemplateEntity } from './entities/consent-form-template.entity';
import {
  ConsentFormTemplateContentEmptyException,
  ConsentFormTemplateNameConflictException,
  ConsentFormTemplateNotFoundException,
} from './exceptions/consent-form-template.exceptions';

/**
 * Consent form template management (Business Admin › Templates › Consent
 * Forms) — the legacy ezHealthTrack business-level `consent_form` rows.
 * Tenant-scoped, tenant-level (CLAUDE.md §4.6): every query carries `tenantId`
 * (defence in depth on top of RLS, §4.3) and skips soft-deleted rows. A
 * patient's Consent tab "Add Form" lists the ACTIVE templates and copies one
 * (placeholders filled) into the patient's own consent form.
 */
@Injectable()
export class ConsentFormTemplateService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Create a consent form template.
   * @param tenantId owning tenant (from JWT)
   * @param dto validated payload (content already sanitized by the DTO)
   * @param actorId person id of the creator
   * @returns the created template
   * @throws ConsentFormTemplateContentEmptyException if the content shows no text
   * @throws ConsentFormTemplateNameConflictException if an active template in
   *   this tenant already uses the name
   */
  async create(
    tenantId: string,
    dto: CreateConsentFormTemplateDto,
    actorId?: string,
  ): Promise<ConsentFormTemplateEntity> {
    if (!hasVisibleRichText(dto.content)) {
      throw new ConsentFormTemplateContentEmptyException();
    }
    const data: Prisma.ConsentFormTemplateUncheckedCreateInput = {
      name: dto.name.trim(),
      content: dto.content,
      isActive: dto.isActive ?? true,
      tenantId,
      createdBy: actorId ?? null,
      updatedBy: actorId ?? null,
    };
    try {
      return await this.prisma.consentFormTemplate.create({ data });
    } catch (e) {
      this.rethrowConflict(e, data.name);
      throw e;
    }
  }

  /**
   * Fetch one (not deleted) template scoped to its tenant.
   * @param id template id
   * @param tenantId tenant scope
   * @throws ConsentFormTemplateNotFoundException if missing or soft-deleted
   */
  async findById(
    id: string,
    tenantId: string,
  ): Promise<ConsentFormTemplateEntity> {
    const template = await this.prisma.consentFormTemplate.findFirst({
      where: { id, tenantId, deletedAt: null },
    });
    if (!template) {
      throw new ConsentFormTemplateNotFoundException(id);
    }
    return template;
  }

  /**
   * List the tenant's templates (offset pagination, alphabetical by name).
   * Optional case-insensitive `search` on the name and an `isActive` filter.
   * @param tenantId tenant scope
   * @param query pagination + optional filters
   */
  async findAll(
    tenantId: string,
    query: ListConsentFormTemplateDto,
  ): Promise<PaginatedResult<ConsentFormTemplateEntity>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.ConsentFormTemplateWhereInput = {
      tenantId,
      deletedAt: null,
    };
    if (query.isActive !== undefined) where.isActive = query.isActive;
    const search = query.search?.trim();
    if (search) where.name = { contains: search, mode: 'insensitive' };
    const [data, total] = await Promise.all([
      this.prisma.consentFormTemplate.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.consentFormTemplate.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  /**
   * Update a consent form template. Only the provided fields change. Patient
   * consent forms already created from it keep their own copy of the text.
   * @param id template id
   * @param tenantId tenant scope
   * @param dto partial update
   * @param actorId person id of the editor
   * @throws ConsentFormTemplateNotFoundException / …ContentEmptyException /
   *   …NameConflictException
   */
  async update(
    id: string,
    tenantId: string,
    dto: UpdateConsentFormTemplateDto,
    actorId?: string,
  ): Promise<ConsentFormTemplateEntity> {
    const existing = await this.findById(id, tenantId);
    if (dto.content !== undefined && !hasVisibleRichText(dto.content)) {
      throw new ConsentFormTemplateContentEmptyException();
    }
    const data: Prisma.ConsentFormTemplateUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.content !== undefined) data.content = dto.content;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (actorId !== undefined) data.updatedBy = actorId;
    try {
      await this.prisma.consentFormTemplate.update({ where: { id }, data });
    } catch (e) {
      this.rethrowConflict(
        e,
        (data.name as string | undefined) ?? existing.name,
      );
      throw e;
    }
    return this.findById(id, tenantId);
  }

  /**
   * Soft-delete a consent form template (sets `deletedAt`). Patient consent
   * forms created from it are unaffected (they hold their own text).
   * @param id template id
   * @param tenantId tenant scope
   * @throws ConsentFormTemplateNotFoundException if missing/soft-deleted
   */
  async remove(
    id: string,
    tenantId: string,
  ): Promise<ConsentFormTemplateEntity> {
    await this.findById(id, tenantId);
    return this.prisma.consentFormTemplate.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  /**
   * Map a P2002 on the `(tenant_id, name)` active-rows index to a 409. Returns
   * silently for any other error so the caller rethrows it unchanged.
   */
  private rethrowConflict(e: unknown, name: string): void {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      throw new ConsentFormTemplateNameConflictException(name);
    }
  }
}
