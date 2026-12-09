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
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuditAction, AuditModule } from '@prisma/client';
import { LabTestService } from './lab-test.service';
import { CreateLabTestDto } from './dto/create-lab-test.dto';
import { UpdateLabTestDto } from './dto/update-lab-test.dto';
import { AddLabTestVersionDto } from './dto/add-lab-test-version.dto';
import { CloneLabTestsDto } from './dto/clone-lab-tests.dto';
import { BulkEditLabTestsDto } from './dto/bulk-edit-lab-tests.dto';
import { ImportLabTestsDto } from './dto/import-lab-tests.dto';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ListLabTestsDto } from './dto/list-lab-tests.dto';
import { Audit } from '../../common/decorators/audit.decorator';
import { InvalidUploadFileException } from '../uploads/exceptions/uploads.exceptions';

const XLSX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_IMPORT_XLSX_BYTES = 10 * 1024 * 1024; // 10 MB, matches the generic attachment upload cap

/**
 * Lab-test endpoints, nested under a master data
 * (`/master-data/:masterDataId/lab-tests`). Business-authenticated; tenant comes
 * from the JWT. The global `JwtAuthGuard` protects all routes.
 */
@Controller('master-data/:masterDataId/lab-tests')
@UseGuards(PermissionGuard)
export class LabTestController {
  constructor(private readonly labTestService: LabTestService) {}

  /**
   * Create a lab test (with nested samples + result parameters) in a master data.
   */
  @Post()
  @RequirePermission(PERMISSION_KEYS.BA_MD_ADD_TEST)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Created a lab test',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('masterDataId') masterDataId: string,
    @Body() dto: CreateLabTestDto,
  ) {
    return this.labTestService.create(masterDataId, tenantId, personId, dto);
  }

  /**
   * List the master data's lab tests (paginated, full scalar rows). Supports the
   * same server-side search + classification/sampleType/status filters as the
   * `/listing` endpoint (the rich grid needs the full rows, not a view subset).
   */
  @Get()
  findAll(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Query() query: ListLabTestsDto,
  ) {
    return this.labTestService.findAll(masterDataId, tenantId, query);
  }

  /**
   * Listing screen for a master data's lab tests: search (`testName`/`testCode`),
   * classification + status filters, and a `view` selecting the projected columns
   * (and nested children for the child-centric views). Paginated by lab test.
   * Declared before the `:labTestId` routes so `listing` isn't matched as an id.
   */
  @Get('listing')
  listing(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Query() query: ListLabTestsDto,
  ) {
    return this.labTestService.listForView(masterDataId, tenantId, query);
  }

  /**
   * Deep-clone all lab tests from this master data into a target master data
   * (duplicate name/code skipped). Returns `{ copied, skipped }`.
   */
  @Post('clone')
  @RequirePermission(PERMISSION_KEYS.BA_MD_DUPLICATE_TEST)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Cloned lab tests into another master data',
  })
  clone(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Body() dto: CloneLabTestsDto,
  ) {
    return this.labTestService.cloneAll(
      masterDataId,
      dto.targetMasterDataId,
      tenantId,
    );
  }

  /**
   * Bulk-edit lab tests: apply per-test scalar changes to the selected ids.
   * Declared before the `:labTestId` routes so `bulk` isn't matched as an id.
   */
  @Patch('bulk')
  @RequirePermission(PERMISSION_KEYS.BA_MD_ALLOW_MULTIPLE_EDIT)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Bulk-edited lab tests',
  })
  bulkEdit(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Body() dto: BulkEditLabTestsDto,
  ) {
    return this.labTestService.bulkEdit(masterDataId, tenantId, dto);
  }

  /**
   * Bulk-import lab tests (create-only) from the frontend's parsed Excel rows.
   * Declared before the `:labTestId` routes so `import` isn't matched as an id.
   */
  @Post('import')
  @RequirePermission(PERMISSION_KEYS.BA_MD_ALLOW_IMPORT_TESTS)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.CREATE,
    description: 'Imported lab tests',
  })
  import(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('masterDataId') masterDataId: string,
    @Body() dto: ImportLabTestsDto,
  ) {
    return this.labTestService.importAll(masterDataId, tenantId, personId, dto);
  }

  /**
   * Full unpaginated export of this master data's active lab tests plus all of
   * their children (samples, result parameters, reference ranges/values), for
   * the frontend to build the single-worksheet "Lab Tests" Excel export.
   * Declared before the `:labTestId` routes so `export` isn't matched as an id.
   */
  @Get('export')
  export(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
  ) {
    return this.labTestService.exportAll(masterDataId, tenantId);
  }

  /**
   * Import (upsert) lab tests from an uploaded `.xlsx` workbook: ONE flat
   * worksheet ("Lab Tests", 120 columns) where a test spans one or more rows
   * (Samples align positionally; Result Parameters and their nested Reference
   * Ranges/Values form contiguous row-blocks — see `LabTestService.importXlsx`
   * for the full row-expansion rule). PARTIAL IMPORT: each test is validated
   * independently — a test with an error is skipped and reported in the
   * response's `skipped` array, but every other valid test in the file is
   * still created/updated. Only a file-level structural failure (unreadable
   * file, missing sheet/column, no data rows) rejects the whole upload.
   * Declared before the `:labTestId` routes so `import-xlsx` isn't matched
   * as an id.
   */
  @Post('import-xlsx')
  @RequirePermission(PERMISSION_KEYS.BA_MD_ALLOW_IMPORT_TESTS)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Imported lab tests from an Excel workbook',
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_IMPORT_XLSX_BYTES },
      fileFilter: (_req, file, cb) => {
        if (file.mimetype === XLSX_MIME_TYPE) {
          cb(null, true);
        } else {
          cb(new InvalidUploadFileException('Unsupported file type'), false);
        }
      },
    }),
  )
  importXlsx(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('masterDataId') masterDataId: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) {
      throw new InvalidUploadFileException('No file was uploaded');
    }
    return this.labTestService.importXlsx(
      masterDataId,
      tenantId,
      personId,
      file.buffer,
    );
  }

  /**
   * Fetch one lab test composed with its children.
   */
  @Get(':labTestId')
  findOne(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Param('labTestId') labTestId: string,
  ) {
    return this.labTestService.findById(masterDataId, labTestId, tenantId);
  }

  /**
   * Update a lab test (and replace child sets when provided).
   */
  @Patch(':labTestId')
  @RequirePermission(PERMISSION_KEYS.BA_MD_UPDATE_TEST)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Updated a lab test',
  })
  update(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Param('labTestId') labTestId: string,
    @Body() dto: UpdateLabTestDto,
  ) {
    return this.labTestService.update(masterDataId, labTestId, tenantId, dto);
  }

  /**
   * Soft-delete a lab test (cascade soft-deletes its children).
   */
  @Delete(':labTestId')
  @RequirePermission(PERMISSION_KEYS.BA_MD_DELETE_TEST)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.DELETE,
    description: 'Deleted a lab test',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @Param('masterDataId') masterDataId: string,
    @Param('labTestId') labTestId: string,
  ) {
    return this.labTestService.remove(masterDataId, labTestId, tenantId);
  }

  /**
   * Sync this Tenant Master Data lab test to every branch that already holds a
   * copy of it (the "second API" of the Business Admin edit → sync flow, spec
   * §1). Overwrites each branch copy's business-owned fields while preserving its
   * branch-editable ones; when the test has been deleted, removes the copies.
   * New tests are NOT pushed — branches pull those via "Import Master Data". Call
   * this after the edit/delete has been saved.
   */
  @Post(':labTestId/sync-to-branches')
  @RequirePermission(PERMISSION_KEYS.BA_MD_UPDATE_TEST)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Synchronised a lab test to all branches',
  })
  syncToBranches(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('masterDataId') masterDataId: string,
    @Param('labTestId') labTestId: string,
  ) {
    return this.labTestService.propagateTestToAllBranches(
      tenantId,
      masterDataId,
      labTestId,
      personId,
    );
  }

  /**
   * Append a version entry to the lab test's version history.
   */
  @Post(':labTestId/versions')
  @RequirePermission(PERMISSION_KEYS.BA_MD_UPDATE_TEST)
  @Audit({
    module: AuditModule.LAB_TEST,
    action: AuditAction.UPDATE,
    description: 'Added a lab test version',
  })
  addVersion(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Param('masterDataId') masterDataId: string,
    @Param('labTestId') labTestId: string,
    @Body() dto: AddLabTestVersionDto,
  ) {
    return this.labTestService.addVersion(
      masterDataId,
      labTestId,
      tenantId,
      personId,
      dto,
    );
  }
}
