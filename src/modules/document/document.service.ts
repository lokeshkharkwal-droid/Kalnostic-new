import { Injectable } from '@nestjs/common';
import { Prisma, DocumentStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { CategoryService } from '../category/category.service';
import { DepartmentService } from '../department/department.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import { DocumentScope, scopedWhere } from './document-scope';
import {
  DOCUMENT_INCLUDE,
  DocumentVersionEntity,
  DocumentWithRelations,
} from './entities/document.entity';
import {
  DocumentNotFoundException,
  DocumentNumberConflictException,
  DocumentVersionConflictException,
  DocumentVersionNotFoundException,
  InvalidDocumentAuthorException,
} from './exceptions/document.exceptions';

/** The full set of editable, snapshotted document fields. */
interface DocumentSnapshotFields {
  documentNumber: string;
  documentType: DocumentWithRelations['documentType'];
  title: string;
  categoryId: string | null;
  departmentId: string | null;
  authorId: string | null;
  approvedById: string | null;
  status: DocumentWithRelations['status'];
  effectiveDate: Date | null;
  expiryDate: Date | null;
  reviewDate: Date | null;
  fileName: string | null;
  fileUrl: string | null;
  description: string | null;
}

/** Coerce an optional ISO date string into a `Date` (or null when absent). */
function toNullableDate(value?: string | null): Date | null {
  return value ? new Date(value) : null;
}

/**
 * Document management for the Branch Admin and Business Admin sections. Every method
 * takes a `DocumentScope` (section + tenant + branch), so neither section can read or
 * change the other's documents — an id from the other section is simply not found.
 * Every query carries the scope (defence in depth on top of RLS, §4.3) and filters
 * soft-deleted rows. The `Document` row is the current/active version;
 * an immutable snapshot of every version is preserved in `DocumentVersion`, which
 * is never updated or deleted. Catalogue + author references are validated via
 * the exported services / staff lookup (never a direct cross-module file import,
 * rule #3).
 */
@Injectable()
export class DocumentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly categoryService: CategoryService,
    private readonly departmentService: DepartmentService,
  ) {}

  /**
   * Create a document and seed version 1 of its history (one transaction).
   * @param scope the section (and branch) that will own the document
   * @param dto validated document payload
   * @param actorId person id of the creator (recorded on the version)
   * @returns the created document with its catalogue relations
   * @throws DocumentNumberConflictException if the number is taken in the scope
   */
  async create(
    scope: DocumentScope,
    dto: CreateDocumentDto,
    actorId: string,
  ): Promise<DocumentWithRelations> {
    const { tenantId, section, branchId } = scope;
    await this.validateRefs(tenantId, dto);
    await this.assertNumberAvailable(scope, dto.documentNumber);

    const snapshot: DocumentSnapshotFields = {
      documentNumber: dto.documentNumber,
      documentType: dto.documentType,
      title: dto.title,
      categoryId: dto.categoryId ?? null,
      departmentId: dto.departmentId ?? null,
      authorId: dto.authorId ?? null,
      approvedById: dto.approvedById ?? null,
      status: dto.status ?? 'DRAFT',
      effectiveDate: toNullableDate(dto.effectiveDate),
      expiryDate: toNullableDate(dto.expiryDate),
      reviewDate: toNullableDate(dto.reviewDate),
      fileName: dto.fileName ?? null,
      fileUrl: dto.fileUrl ?? null,
      description: dto.description ?? null,
    };

    return this.prisma.withTenant(tenantId, async (tx) => {
      const doc = await tx.document.create({
        data: {
          tenantId,
          section,
          branchId,
          ...snapshot,
          version: dto.version,
          latestVersionNo: 1,
          createdBy: actorId,
          updatedBy: actorId,
        },
        include: DOCUMENT_INCLUDE,
      });
      await tx.documentVersion.create({
        data: {
          tenantId,
          branchId,
          documentId: doc.id,
          versionNo: 1,
          version: dto.version,
          ...snapshot,
          changedBy: actorId,
        },
      });
      return doc;
    });
  }

  /**
   * Fetch one active document of the scope.
   * @throws DocumentNotFoundException if missing, soft-deleted or in another scope
   */
  async findById(
    id: string,
    scope: DocumentScope,
  ): Promise<DocumentWithRelations> {
    const doc = await this.prisma.document.findFirst({
      where: { id, ...scopedWhere(scope) },
      include: DOCUMENT_INCLUDE,
    });
    if (!doc) {
      throw new DocumentNotFoundException(id);
    }
    return doc;
  }

  /**
   * List the scope's active documents (offset pagination), newest first. Optional
   * filters: case-insensitive `search` (matches `documentNumber` or `title`),
   * status, document type, category, department.
   */
  async findAll(
    scope: DocumentScope,
    query: ListDocumentsQueryDto,
  ): Promise<PaginatedResult<DocumentWithRelations>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.DocumentWhereInput = {
      ...scopedWhere(scope),
      ...(query.status ? { status: query.status } : {}),
      ...(query.documentType ? { documentType: query.documentType } : {}),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    };
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { documentNumber: { contains: search, mode: 'insensitive' } },
        { title: { contains: search, mode: 'insensitive' } },
      ];
    }
    const data = await this.prisma.document.findMany({
      where,
      include: DOCUMENT_INCLUDE,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    });
    const total = await this.prisma.document.count({ where });
    return { data, total, page, limit };
  }

  /**
   * Exact document count per status for the caller's scope, computed in the
   * database (one `count` per status in a single transaction — the parallel-count
   * pattern used by `TenantService.getDashboardCounts`). Every `DocumentStatus`
   * key is always present (0 when none). Counts describe the full status
   * distribution and are **not** narrowed by list filters.
   */
  async getStatusSummary(
    scope: DocumentScope,
  ): Promise<Record<DocumentStatus, number>> {
    const base = scopedWhere(scope);
    const statuses = Object.values(DocumentStatus);
    const counts = await this.prisma.$transaction(
      statuses.map((status) =>
        this.prisma.document.count({ where: { ...base, status } }),
      ),
    );
    return statuses.reduce(
      (acc, status, i) => {
        acc[status] = counts[i] ?? 0;
        return acc;
      },
      {} as Record<DocumentStatus, number>,
    );
  }

  /**
   * Edit a document. **Every edit creates a new preserved version**: the current
   * row is updated in place and a fresh immutable snapshot (next `versionNo`) is
   * appended; all earlier snapshots are untouched. The new `version` string must
   * be unique within the document.
   * @throws DocumentNotFoundException if the document is not in the scope
   * @throws DocumentVersionConflictException if `version` is already used
   * @throws DocumentNumberConflictException if a changed number collides
   */
  async update(
    id: string,
    scope: DocumentScope,
    dto: UpdateDocumentDto,
    actorId: string,
  ): Promise<DocumentWithRelations> {
    const { tenantId, branchId } = scope;
    const current = await this.findById(id, scope);
    await this.validateRefs(tenantId, dto);

    // The version string must introduce a new, unique value for this document.
    const versionTaken = await this.prisma.documentVersion.findFirst({
      where: { documentId: id, version: dto.version },
      select: { id: true },
    });
    if (versionTaken) {
      throw new DocumentVersionConflictException(dto.version);
    }

    if (
      dto.documentNumber !== undefined &&
      dto.documentNumber !== current.documentNumber
    ) {
      await this.assertNumberAvailable(scope, dto.documentNumber, id);
    }

    const next: DocumentSnapshotFields = {
      documentNumber: dto.documentNumber ?? current.documentNumber,
      documentType: dto.documentType ?? current.documentType,
      title: dto.title ?? current.title,
      categoryId:
        dto.categoryId !== undefined ? dto.categoryId : current.categoryId,
      departmentId:
        dto.departmentId !== undefined
          ? dto.departmentId
          : current.departmentId,
      authorId: dto.authorId !== undefined ? dto.authorId : current.authorId,
      approvedById:
        dto.approvedById !== undefined
          ? dto.approvedById
          : current.approvedById,
      status: dto.status ?? current.status,
      effectiveDate:
        dto.effectiveDate !== undefined
          ? toNullableDate(dto.effectiveDate)
          : current.effectiveDate,
      expiryDate:
        dto.expiryDate !== undefined
          ? toNullableDate(dto.expiryDate)
          : current.expiryDate,
      reviewDate:
        dto.reviewDate !== undefined
          ? toNullableDate(dto.reviewDate)
          : current.reviewDate,
      fileName: dto.fileName !== undefined ? dto.fileName : current.fileName,
      fileUrl: dto.fileUrl !== undefined ? dto.fileUrl : current.fileUrl,
      description:
        dto.description !== undefined ? dto.description : current.description,
    };
    const nextNo = current.latestVersionNo + 1;

    return this.prisma.withTenant(tenantId, async (tx) => {
      const updated = await tx.document.update({
        where: { id },
        data: {
          ...next,
          version: dto.version,
          latestVersionNo: nextNo,
          updatedBy: actorId,
        },
        include: DOCUMENT_INCLUDE,
      });
      await tx.documentVersion.create({
        data: {
          tenantId,
          branchId,
          documentId: id,
          versionNo: nextNo,
          version: dto.version,
          ...next,
          changedBy: actorId,
        },
      });
      return updated;
    });
  }

  /**
   * Soft-delete a document (sets `deletedAt`; version snapshots and the stored
   * file are preserved).
   * @throws DocumentNotFoundException if the document is not in the scope
   */
  async remove(
    id: string,
    scope: DocumentScope,
    actorId: string,
  ): Promise<DocumentWithRelations> {
    await this.findById(id, scope);
    return this.prisma.withTenant(scope.tenantId, async (tx) => {
      return tx.document.update({
        where: { id },
        data: { deletedAt: new Date(), updatedBy: actorId },
        include: DOCUMENT_INCLUDE,
      });
    });
  }

  /**
   * List the complete, read-only version history of a document (newest first).
   * @throws DocumentNotFoundException if the document is not in the scope
   */
  async findVersions(
    id: string,
    scope: DocumentScope,
    page = 1,
    limit = 20,
  ): Promise<PaginatedResult<DocumentVersionEntity>> {
    await this.findById(id, scope);
    const where: Prisma.DocumentVersionWhereInput = {
      documentId: id,
      tenantId: scope.tenantId,
    };
    const data = await this.prisma.documentVersion.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { versionNo: 'desc' },
    });
    const total = await this.prisma.documentVersion.count({ where });
    return { data, total, page, limit };
  }

  /**
   * Fetch a single read-only version snapshot of a document.
   * @throws DocumentVersionNotFoundException if the version does not exist
   */
  async findVersionById(
    id: string,
    versionId: string,
    scope: DocumentScope,
  ): Promise<DocumentVersionEntity> {
    await this.findById(id, scope);
    const version = await this.prisma.documentVersion.findFirst({
      where: { id: versionId, documentId: id, tenantId: scope.tenantId },
    });
    if (!version) {
      throw new DocumentVersionNotFoundException(id, versionId);
    }
    return version;
  }

  /**
   * Validate that any supplied catalogue/author references belong to the tenant.
   * Reuses the exported Category/Department services; author + approver are
   * verified as active tenant staff via a `TenantStaffMembership` lookup.
   */
  private async validateRefs(
    tenantId: string,
    dto: {
      categoryId?: string;
      departmentId?: string;
      authorId?: string;
      approvedById?: string;
    },
  ): Promise<void> {
    if (dto.categoryId) {
      await this.categoryService.findById(dto.categoryId, tenantId);
    }
    if (dto.departmentId) {
      await this.departmentService.findById(dto.departmentId, tenantId);
    }
    if (dto.authorId) {
      await this.assertTenantStaff(dto.authorId, tenantId);
    }
    if (dto.approvedById) {
      await this.assertTenantStaff(dto.approvedById, tenantId);
    }
  }

  /** Throw unless `personId` is an active staff member of the tenant. */
  private async assertTenantStaff(
    personId: string,
    tenantId: string,
  ): Promise<void> {
    const membership = await this.prisma.tenantStaffMembership.findFirst({
      where: { personId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!membership) {
      throw new InvalidDocumentAuthorException(personId);
    }
  }

  /**
   * Throw if another active document of the scope already uses `documentNumber`.
   * @param excludeId optional document id to exclude (the row being updated)
   */
  private async assertNumberAvailable(
    scope: DocumentScope,
    documentNumber: string,
    excludeId?: string,
  ): Promise<void> {
    const dup = await this.prisma.document.findFirst({
      where: {
        ...scopedWhere(scope),
        documentNumber,
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (dup) {
      throw new DocumentNumberConflictException(documentNumber, scope.section);
    }
  }
}
