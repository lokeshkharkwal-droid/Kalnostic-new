import { DocumentSection } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CategoryService } from '../category/category.service';
import { DepartmentService } from '../department/department.service';
import { PrismaService } from '../../prisma/prisma.service';
import { documentScope } from './document-scope';
import { DocumentService } from './document.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { DocumentSectionQueryDto } from './dto/document-section-query.dto';
import { DocumentVersionsQueryDto } from './dto/document-versions-query.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import {
  DocumentBranchRequiredException,
  DocumentNotFoundException,
  DocumentNumberConflictException,
  DocumentVersionConflictException,
} from './exceptions/document.exceptions';

const TENANT = 'tenant-1';
const BRANCH = 'branch-1';
const ACTOR = 'person-1';
const { BRANCH_ADMIN, BUSINESS_ADMIN } = DocumentSection;

/** The filter each section must carry on every document query. */
const SCOPES = [
  [
    BRANCH_ADMIN,
    {
      tenantId: TENANT,
      section: BRANCH_ADMIN,
      branchId: BRANCH,
      deletedAt: null,
    },
  ],
  [
    BUSINESS_ADMIN,
    {
      tenantId: TENANT,
      section: BUSINESS_ADMIN,
      branchId: null,
      deletedAt: null,
    },
  ],
] as const;

const dto = {
  documentNumber: 'SOP-1',
  documentType: 'SOP',
  title: 'Doc',
  version: '1.0',
} as CreateDocumentDto;

function setup() {
  const db = {
    document: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: 'doc-1' }),
      update: jest.fn().mockResolvedValue({ id: 'doc-1' }),
    },
    documentVersion: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = {
    ...db,
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    withTenant: (_t: string, fn: (tx: typeof db) => unknown) => fn(db),
  };
  const service = new DocumentService(
    prisma as unknown as PrismaService,
    {} as CategoryService,
    {} as DepartmentService,
  );
  return { db, service };
}

/** First argument of the first call of a mock. */
const arg = (mock: jest.Mock) =>
  (mock.mock.calls as unknown[][])[0]?.[0] as {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  };

describe('documentScope', () => {
  it('uses the active branch for Branch Admin and ignores it for Business Admin', () => {
    expect(documentScope(TENANT, BRANCH_ADMIN, BRANCH).branchId).toBe(BRANCH);
    expect(documentScope(TENANT, BUSINESS_ADMIN, BRANCH).branchId).toBeNull();
    expect(documentScope(TENANT, BUSINESS_ADMIN, null).branchId).toBeNull();
  });

  it('rejects Branch Admin without an active branch', () => {
    expect(() => documentScope(TENANT, BRANCH_ADMIN, null)).toThrow(
      DocumentBranchRequiredException,
    );
  });
});

describe('section query parameter', () => {
  it.each([
    DocumentSectionQueryDto,
    DocumentVersionsQueryDto,
    ListDocumentsQueryDto,
  ])('%p requires a known section', (Dto) => {
    const errors = (q: object) =>
      validateSync(plainToInstance(Dto as new () => object, q)).length;
    expect(errors({})).toBe(1);
    expect(errors({ section: 'OTHER' })).toBe(1);
    expect(errors({ section: 'BRANCH_ADMIN' })).toBe(0);
    expect(errors({ section: 'BUSINESS_ADMIN' })).toBe(0);
  });
});

describe.each(SCOPES)('DocumentService — %s', (section, where) => {
  // The caller always has an active branch: the case that used to mix the sections.
  const scope = documentScope(TENANT, section, BRANCH);
  const branchId = where.branchId;

  it('stores the section and its branch on the document and its version', async () => {
    const { db, service } = setup();
    await service.create(scope, dto, ACTOR);
    expect(arg(db.document.create).data).toMatchObject({ section, branchId });
    expect(arg(db.documentVersion.create).data).toMatchObject({ branchId });
  });

  it('lists and counts only its own documents, whatever the filters', async () => {
    const { db, service } = setup();
    await service.findAll(scope, { section, search: 'x', status: 'DRAFT' });
    expect(arg(db.document.findMany).where).toMatchObject(where);
    expect(arg(db.document.count).where).toMatchObject(where);
    db.document.count.mockClear();
    await service.getStatusSummary(scope);
    expect(db.document.count).toHaveBeenCalledTimes(5);
    expect(arg(db.document.count).where).toMatchObject(where);
  });

  it('cannot read, edit, delete or see history outside its section', async () => {
    const { db, service } = setup();
    for (const call of [
      () => service.findById('doc-1', scope),
      () => service.update('doc-1', scope, { version: '2.0' }, ACTOR),
      () => service.remove('doc-1', scope, ACTOR),
      () => service.findVersions('doc-1', scope),
      () => service.findVersionById('doc-1', 'v-1', scope),
    ]) {
      db.document.findFirst.mockClear();
      await expect(call()).rejects.toBeInstanceOf(DocumentNotFoundException);
      expect(arg(db.document.findFirst).where).toEqual({
        id: 'doc-1',
        ...where,
      });
    }
    expect(db.document.update).not.toHaveBeenCalled();
    expect(db.documentVersion.findMany).not.toHaveBeenCalled();
  });

  it('edits in place, keeps its branch and adds the next version', async () => {
    const { db, service } = setup();
    db.document.findFirst.mockResolvedValue({ ...dto, latestVersionNo: 1 });
    await service.update('doc-1', scope, { version: '2.0' }, ACTOR);
    expect(arg(db.document.update).data).not.toHaveProperty('section');
    expect(arg(db.document.update).data).toMatchObject({ latestVersionNo: 2 });
    expect(arg(db.documentVersion.create).data).toMatchObject({
      branchId,
      versionNo: 2,
      version: '2.0',
      title: 'Doc',
    });
  });

  it('checks document numbers in its own section and rejects a reused version', async () => {
    const { db, service } = setup();
    db.document.findFirst.mockResolvedValue({ ...dto, latestVersionNo: 1 });
    await expect(service.create(scope, dto, ACTOR)).rejects.toBeInstanceOf(
      DocumentNumberConflictException,
    );
    expect(arg(db.document.findFirst).where).toEqual({
      ...where,
      documentNumber: 'SOP-1',
    });
    db.documentVersion.findFirst.mockResolvedValue({ id: 'v-1' });
    await expect(
      service.update('doc-1', scope, { version: '1.0' }, ACTOR),
    ).rejects.toBeInstanceOf(DocumentVersionConflictException);
    expect(db.document.create).not.toHaveBeenCalled();
  });
});
