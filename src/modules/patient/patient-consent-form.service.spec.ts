import { PatientDocumentCategory } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { ConsentFormTemplateService } from '../consent-form-template/consent-form-template.service';
import { ConsentFormTemplateInactiveException } from '../consent-form-template/exceptions/consent-form-template.exceptions';
import { PdfReportTemplateService } from '../pdf-report-template/pdf-report-template.service';
import { PdfTemplateConfigService } from '../pdf-report-template/pdf-template-config.service';
import { PatientService } from './patient.service';
import { PatientConsentFormService } from './patient-consent-form.service';
import {
  PatientConsentNotPrintableException,
  PatientConsentPrintTemplateInactiveException,
  PatientConsentPrintTemplateTypeException,
  PatientNotFoundException,
} from './exceptions/patient.exceptions';

/** The `n`-th argument of a mock's first call, typed (a bare `mock.calls[0][n]` is `any`). */
function callArg<T>(fn: jest.Mock, n = 0): T {
  const call = fn.mock.calls[0] as unknown[] | undefined;
  return call?.[n] as T;
}

describe('PatientConsentFormService', () => {
  const patientRow = {
    salutation: null,
    firstName: 'Asha',
    middleName: null,
    lastName: 'Verma',
    dateOfBirth: null,
    age: 36,
    ageType: 'YEARS',
    gender: 'FEMALE',
    umId: 'UM-77',
    mobile: '9000000001',
    email: null,
    bloodGroup: null,
    addressLine1: null,
  };
  const createdDoc = {
    id: 'doc-1',
    category: PatientDocumentCategory.CONSENT,
    name: 'Pre-op / consent',
    contentHtml: '<p>I agree</p>',
    validUpto: null,
    documentDate: new Date('2026-12-16T00:00:00Z'),
    branchId: 'br-1',
  };
  let prisma: {
    patient: { findFirst: jest.Mock };
    branch: { findFirst: jest.Mock };
  };
  let findDoc: jest.Mock;
  let findTemplate: jest.Mock;
  let findPdfTemplate: jest.Mock;
  let generatePdf: jest.Mock;
  let resolveDefault: jest.Mock;
  let service: PatientConsentFormService;

  beforeEach(() => {
    prisma = {
      patient: { findFirst: jest.fn().mockResolvedValue(patientRow) },
      branch: { findFirst: jest.fn().mockResolvedValue({ name: 'Test1' }) },
    };
    findDoc = jest.fn().mockResolvedValue(createdDoc);
    findTemplate = jest.fn().mockResolvedValue({
      id: 'tpl-1',
      name: 'General',
      isActive: true,
      content: '<p>I, {display_name}, {gender}</p>',
    });
    findPdfTemplate = jest
      .fn()
      .mockResolvedValue({ id: 'pdf-1', type: 'consent_form', isActive: true });
    generatePdf = jest.fn().mockResolvedValue(Buffer.from('%PDF'));
    resolveDefault = jest.fn().mockResolvedValue('pdf-default');
    service = new PatientConsentFormService(
      prisma as unknown as PrismaService,
      { findPatientDocumentById: findDoc } as unknown as PatientService,
      { findById: findTemplate } as unknown as ConsentFormTemplateService,
      {
        getLocale: jest.fn().mockResolvedValue({
          dateFormat: 'DD/MM/YYYY',
          timezone: 'Asia/Kolkata',
        }),
      } as unknown as TenantService,
      {
        findById: findPdfTemplate,
        generatePdf,
      } as unknown as PdfReportTemplateService,
      {
        resolveTemplateIdForType: resolveDefault,
      } as unknown as PdfTemplateConfigService,
    );
  });

  describe('prefill', () => {
    it('fills the template for the patient (tenant-scoped patient read)', async () => {
      const res = await service.prefill('t1', 'pat-A', 'tpl-1');
      expect(prisma.patient.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pat-A', tenantId: 't1', deletedAt: null },
        }),
      );
      expect(findTemplate).toHaveBeenCalledWith('tpl-1', 't1');
      expect(res).toEqual({
        templateId: 'tpl-1',
        name: 'General',
        contentHtml: '<p>I, Asha Verma, Female</p>',
      });
    });

    it('refuses an inactive template and an unknown patient', async () => {
      findTemplate.mockResolvedValueOnce({
        id: 'tpl-1',
        isActive: false,
        content: 'x',
        name: 'x',
      });
      await expect(
        service.prefill('t1', 'pat-A', 'tpl-1'),
      ).rejects.toBeInstanceOf(ConsentFormTemplateInactiveException);
      prisma.patient.findFirst.mockResolvedValueOnce(null);
      await expect(
        service.prefill('t1', 'nope', 'tpl-1'),
      ).rejects.toBeInstanceOf(PatientNotFoundException);
    });
  });

  describe('print', () => {
    it('renders the chosen consent_form template with the body as certificate_data', async () => {
      const res = await service.print('t1', 'br-1', 'pat-A', 'doc-1', 'pdf-1');
      expect(findDoc).toHaveBeenCalledWith('doc-1', 't1', 'pat-A');
      expect(resolveDefault).not.toHaveBeenCalled();
      const id = callArg<string>(generatePdf, 0);
      const tenant = callArg<string>(generatePdf, 1);
      const ctx = callArg<{ variables: Record<string, string> }>(
        generatePdf,
        2,
      );
      const latte = callArg<Record<string, string>>(generatePdf, 3);
      expect([id, tenant]).toEqual(['pdf-1', 't1']);
      expect(ctx.variables).toMatchObject({
        certificate_data: '<p>I agree</p>',
        patient_name: 'Asha Verma',
        patient_um_id: 'UM-77',
        branch_name: 'Test1',
        consent_date: '16/12/2026',
      });
      expect(latte).toBe(ctx.variables);
      expect(res.name).toBe('Pre-op / consent');
    });

    it('falls back to the Configuration default for the active branch', async () => {
      await service.print('t1', 'br-9', 'pat-A', 'doc-1');
      expect(resolveDefault).toHaveBeenCalledWith('t1', 'br-9', 'consent_form');
      expect(callArg<string>(generatePdf)).toBe('pdf-default');
    });

    it('refuses an uploaded row, a wrong template type and an inactive template', async () => {
      findDoc.mockResolvedValueOnce({
        ...createdDoc,
        contentHtml: null,
        documentUrl: 'https://s3/x.pdf',
      });
      await expect(
        service.print('t1', null, 'pat-A', 'doc-1', 'pdf-1'),
      ).rejects.toBeInstanceOf(PatientConsentNotPrintableException);
      findPdfTemplate.mockResolvedValueOnce({
        id: 'pdf-1',
        type: 'bill_print',
        isActive: true,
      });
      await expect(
        service.print('t1', null, 'pat-A', 'doc-1', 'pdf-1'),
      ).rejects.toBeInstanceOf(PatientConsentPrintTemplateTypeException);
      findPdfTemplate.mockResolvedValueOnce({
        id: 'pdf-1',
        type: 'consent_form',
        isActive: false,
      });
      await expect(
        service.print('t1', null, 'pat-A', 'doc-1', 'pdf-1'),
      ).rejects.toBeInstanceOf(PatientConsentPrintTemplateInactiveException);
      expect(generatePdf).not.toHaveBeenCalled();
    });
  });
});
