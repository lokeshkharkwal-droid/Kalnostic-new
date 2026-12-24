import 'reflect-metadata';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PatientDocumentCategory } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { ConsentFormTemplateNotFoundException } from '../consent-form-template/exceptions/consent-form-template.exceptions';
import { PatientService } from './patient.service';
import { CreatePatientDocumentDto } from './dto/create-patient-document.dto';
import {
  PatientConsentContentEmptyException,
  PatientDocumentConsentFieldsException,
  PatientDocumentKindChangeException,
  PatientDocumentNotFoundException,
  PatientDocumentSourceException,
} from './exceptions/patient.exceptions';

/** The `n`-th argument of a mock's first call, typed (a bare `mock.calls[0][n]` is `any`). */
function callArg<T>(fn: jest.Mock, n = 0): T {
  const call = fn.mock.calls[0] as unknown[] | undefined;
  return call?.[n] as T;
}

/**
 * Patient documents carry exactly one source: an UPLOADED file URL (Documents
 * tab + Consent tab "Upload Form" — unchanged) or a consent form CREATED in the
 * app (Consent tab "Add Form": `contentHtml`). Rows are always read through
 * (tenant, patient), so another patient's form is unreachable.
 */
describe('PatientService — uploaded vs created consent documents', () => {
  let prisma: {
    patient: { findFirst: jest.Mock };
    patientDocument: {
      create: jest.Mock;
      update: jest.Mock;
      findFirst: jest.Mock;
    };
    consentFormTemplate: { findFirst: jest.Mock };
  };
  let service: PatientService;
  const patient = {
    id: 'pat-A',
    tenantId: 't1',
    branchId: 'br-1',
    salutation: null,
    firstName: 'Asha',
    middleName: null,
    lastName: 'Verma',
  };
  const base = {
    category: PatientDocumentCategory.CONSENT,
    name: 'Pre-op consent',
    type: 'IPD Consent',
    documentDate: '2026-12-16',
  };

  beforeEach(() => {
    prisma = {
      patient: { findFirst: jest.fn().mockResolvedValue(patient) },
      patientDocument: {
        create: jest
          .fn()
          .mockImplementation(
            ({ data }: { data: Record<string, unknown> }) => ({
              id: 'doc-1',
              ...data,
            }),
          ),
        update: jest
          .fn()
          .mockImplementation(
            ({ data }: { data: Record<string, unknown> }) => ({
              id: 'doc-1',
              ...data,
            }),
          ),
        findFirst: jest.fn(),
      },
      consentFormTemplate: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tpl-1' }),
      },
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  const created = () =>
    callArg<{ data: Record<string, unknown> }>(prisma.patientDocument.create)
      .data;

  it('stores an UPLOAD exactly as before (URL, no consent fields)', async () => {
    await service.addPatientDocument(
      't1',
      'pat-A',
      { ...base, documentUrl: 'https://s3/x.pdf' },
      'me',
    );
    expect(created()).toMatchObject({
      category: 'CONSENT',
      name: 'Pre-op consent',
      type: 'IPD Consent',
      documentUrl: 'https://s3/x.pdf',
      contentHtml: null,
      validUpto: null,
      consentFormTemplateId: null,
      tenantId: 't1',
      branchId: 'br-1',
      patientId: 'pat-A',
      createdBy: 'me',
    });
  });

  it('stores a CREATED consent form with its content, validity and template', async () => {
    await service.addPatientDocument('t1', 'pat-A', {
      ...base,
      contentHtml: '<p>I agree</p>',
      validUpto: '2027-01-31',
      consentFormTemplateId: 'tpl-1',
    });
    expect(prisma.consentFormTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: 'tpl-1', tenantId: 't1', deletedAt: null },
      select: { id: true },
    });
    expect(created()).toMatchObject({
      documentUrl: null,
      contentHtml: '<p>I agree</p>',
      validUpto: new Date('2027-01-31'),
      consentFormTemplateId: 'tpl-1',
    });
  });

  it.each([
    ['neither source', {}, PatientDocumentSourceException],
    [
      'both sources',
      { documentUrl: 'https://s3/x.pdf', contentHtml: '<p>x</p>' },
      PatientDocumentSourceException,
    ],
    [
      'blank content',
      { contentHtml: '<p>&nbsp;</p>' },
      PatientConsentContentEmptyException,
    ],
  ])('refuses %s', async (_label, extra, error) => {
    await expect(
      service.addPatientDocument('t1', 'pat-A', {
        ...base,
        ...extra,
      }),
    ).rejects.toBeInstanceOf(error);
    expect(prisma.patientDocument.create).not.toHaveBeenCalled();
  });

  it('keeps consent-only fields off Documents-tab rows', async () => {
    await expect(
      service.addPatientDocument('t1', 'pat-A', {
        ...base,
        category: PatientDocumentCategory.DOCUMENT,
        contentHtml: '<p>x</p>',
      }),
    ).rejects.toBeInstanceOf(PatientDocumentConsentFieldsException);
    await expect(
      service.addPatientDocument('t1', 'pat-A', {
        ...base,
        category: PatientDocumentCategory.DOCUMENT,
        documentUrl: 'https://s3/x.pdf',
        validUpto: '2027-01-01',
      }),
    ).rejects.toBeInstanceOf(PatientDocumentConsentFieldsException);
  });

  it('refuses a template from another tenant / deleted', async () => {
    prisma.consentFormTemplate.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.addPatientDocument('t1', 'pat-A', {
        ...base,
        contentHtml: '<p>x</p>',
        consentFormTemplateId: 'tpl-other',
      }),
    ).rejects.toBeInstanceOf(ConsentFormTemplateNotFoundException);
  });

  describe('update', () => {
    const uploadedRow = {
      id: 'doc-1',
      tenantId: 't1',
      patientId: 'pat-A',
      category: 'CONSENT',
      documentUrl: 'https://s3/x.pdf',
      contentHtml: null,
      patient,
    };
    const createdRow = {
      ...uploadedRow,
      documentUrl: null,
      contentHtml: '<p>I agree</p>',
    };

    it('reads the row through (id, patient, tenant) — another patient gets 404', async () => {
      prisma.patientDocument.findFirst.mockResolvedValueOnce(null);
      await expect(
        service.updatePatientDocument('doc-1', 't1', 'pat-B', { name: 'x' }),
      ).rejects.toBeInstanceOf(PatientDocumentNotFoundException);
      expect(prisma.patientDocument.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'doc-1',
          patientId: 'pat-B',
          tenantId: 't1',
          deletedAt: null,
        },
        include: { patient: true },
      });
    });

    it('edits a created form content and clears its validity with null', async () => {
      prisma.patientDocument.findFirst.mockResolvedValueOnce(createdRow);
      await service.updatePatientDocument('doc-1', 't1', 'pat-A', {
        contentHtml: '<p>Changed</p>',
        validUpto: null,
      });
      expect(
        callArg<{ data: Record<string, unknown> }>(
          prisma.patientDocument.update,
        ).data,
      ).toMatchObject({
        contentHtml: '<p>Changed</p>',
        validUpto: null,
        documentUrl: undefined,
      });
    });

    it('leaves validity alone when it is not sent', async () => {
      prisma.patientDocument.findFirst.mockResolvedValueOnce(uploadedRow);
      await service.updatePatientDocument('doc-1', 't1', 'pat-A', {
        name: 'New',
      });
      expect(
        callArg<{ data: Record<string, unknown> }>(
          prisma.patientDocument.update,
        ).data.validUpto,
      ).toBeUndefined();
    });

    it('never switches kinds', async () => {
      prisma.patientDocument.findFirst.mockResolvedValueOnce(createdRow);
      await expect(
        service.updatePatientDocument('doc-1', 't1', 'pat-A', {
          documentUrl: 'https://s3/y.pdf',
        }),
      ).rejects.toBeInstanceOf(PatientDocumentKindChangeException);
      prisma.patientDocument.findFirst.mockResolvedValueOnce(uploadedRow);
      await expect(
        service.updatePatientDocument('doc-1', 't1', 'pat-A', {
          contentHtml: '<p>x</p>',
        }),
      ).rejects.toBeInstanceOf(PatientDocumentKindChangeException);
      prisma.patientDocument.findFirst.mockResolvedValueOnce(createdRow);
      await expect(
        service.updatePatientDocument('doc-1', 't1', 'pat-A', {
          category: PatientDocumentCategory.DOCUMENT,
        }),
      ).rejects.toBeInstanceOf(PatientDocumentConsentFieldsException);
      expect(prisma.patientDocument.update).not.toHaveBeenCalled();
    });
  });
});

describe('CreatePatientDocumentDto — created consent content', () => {
  it('strips anything active from the content and needs no URL', async () => {
    const dto = plainToInstance(CreatePatientDocumentDto, {
      category: 'CONSENT',
      name: 'Consent',
      type: 'Consent Form',
      documentDate: '2026-12-16',
      contentHtml:
        '<p onclick="x()">Hi</p><script>alert(1)</script><img src="javascript:alert(1)">',
    });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.contentHtml).toBe('<p>Hi</p><img />');
  });

  it('rejects non-string content (strict) and a bad validity date', async () => {
    const dto = plainToInstance(CreatePatientDocumentDto, {
      category: 'CONSENT',
      name: 'Consent',
      type: 'Consent Form',
      documentDate: '2026-12-16',
      contentHtml: 5,
      validUpto: 'not-a-date',
    });
    const props = (await validate(dto)).map((e) => e.property).sort();
    expect(props).toEqual(['contentHtml', 'validUpto']);
  });
});
