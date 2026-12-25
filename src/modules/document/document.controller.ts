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
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequireAnyPermission } from '../permissions/decorators/require-permission.decorator';
import { ADMIN_KEY_GROUPS } from '../permissions/constants/module-permissions.constant';
import { AuditAction, AuditModule } from '@prisma/client';
import { DocumentService } from './document.service';
import { documentScope } from './document-scope';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import { DocumentSectionQueryDto } from './dto/document-section-query.dto';
import { DocumentVersionsQueryDto } from './dto/document-versions-query.dto';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { Audit } from '../../common/decorators/audit.decorator';

/**
 * Document endpoints (business-authenticated), shared by two independent sections.
 * Every route requires `?section=`:
 *
 * - `BRANCH_ADMIN` — documents of the caller's active branch (from the JWT; 400
 *   without one).
 * - `BUSINESS_ADMIN` — documents of the whole business; the active branch is ignored.
 *
 * A section never sees or changes the other's documents (404). The global
 * `JwtAuthGuard` protects all routes. Version history is read-only — there is no
 * endpoint to edit or delete an individual version.
 */
@Controller('documents')
@UseGuards(PermissionGuard)
export class DocumentController {
  constructor(private readonly documentService: DocumentService) {}

  /** Create a document in the section (seeds version 1). */
  @Post()
  @RequireAnyPermission(...ADMIN_KEY_GROUPS.DOC_ADD)
  @Audit({
    module: AuditModule.DOCUMENT,
    action: AuditAction.CREATE,
    description: 'Created a document',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Query() query: DocumentSectionQueryDto,
    @Body() dto: CreateDocumentDto,
  ) {
    return this.documentService.create(
      documentScope(tenantId, query.section, profile.branchId),
      dto,
      actorId,
    );
  }

  /** List the section's documents (paginated, with filters). */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: ListDocumentsQueryDto,
  ) {
    return this.documentService.findAll(
      documentScope(tenantId, query.section, profile.branchId),
      query,
    );
  }

  /**
   * Exact document count per status for the section, computed in the database.
   * Declared before `:id` so this static path is not captured by the param route.
   */
  @Get('status-summary')
  getStatusSummary(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: DocumentSectionQueryDto,
  ) {
    return this.documentService.getStatusSummary(
      documentScope(tenantId, query.section, profile.branchId),
    );
  }

  /** Fetch one document of the section (current version) by id. */
  @Get(':id')
  findOne(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query() query: DocumentSectionQueryDto,
  ) {
    return this.documentService.findById(
      id,
      documentScope(tenantId, query.section, profile.branchId),
    );
  }

  /** List the complete, read-only version history of a document (newest first). */
  @Get(':id/versions')
  findVersions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query() query: DocumentVersionsQueryDto,
  ) {
    return this.documentService.findVersions(
      id,
      documentScope(tenantId, query.section, profile.branchId),
      query.page ?? 1,
      query.limit ?? 20,
    );
  }

  /** Fetch a single read-only version snapshot of a document. */
  @Get(':id/versions/:versionId')
  findVersion(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Param('versionId') versionId: string,
    @Query() query: DocumentSectionQueryDto,
  ) {
    return this.documentService.findVersionById(
      id,
      versionId,
      documentScope(tenantId, query.section, profile.branchId),
    );
  }

  /**
   * Edit a document — creates a new preserved version on every edit.
   */
  @Patch(':id')
  @RequireAnyPermission(...ADMIN_KEY_GROUPS.DOC_UPDATE)
  @Audit({
    module: AuditModule.DOCUMENT,
    action: AuditAction.UPDATE,
    description: 'Edited a document (new version)',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Query() query: DocumentSectionQueryDto,
    @Body() dto: UpdateDocumentDto,
  ) {
    return this.documentService.update(
      id,
      documentScope(tenantId, query.section, profile.branchId),
      dto,
      actorId,
    );
  }

  /**
   * Soft-delete a document (version history is preserved).
   */
  @Delete(':id')
  @RequireAnyPermission(...ADMIN_KEY_GROUPS.DOC_DELETE)
  @Audit({
    module: AuditModule.DOCUMENT,
    action: AuditAction.DELETE,
    description: 'Deleted a document',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Query() query: DocumentSectionQueryDto,
  ) {
    return this.documentService.remove(
      id,
      documentScope(tenantId, query.section, profile.branchId),
      actorId,
    );
  }
}
