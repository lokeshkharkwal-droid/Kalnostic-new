import { InvoicePartyType, InvoicePaymentStatus } from '@prisma/client';
import { InvoiceService } from './invoice.service';
import {
  InvoicePrintCancelledException,
  InvoicePrintOrdersMissingException,
  InvoicePrintPartyNotSupportedException,
  InvoicePrintTemplateEmptyException,
  InvoicePrintTemplateInactiveException,
  InvoicePrintTemplateTypeException,
} from './exceptions/invoice.exceptions';
import { loadLogoDataUri } from './utils/logo-data-uri.util';

// The logo loader does real network I/O; it has its own spec.
jest.mock('./utils/logo-data-uri.util', () => ({
  loadLogoDataUri: jest.fn(),
}));
const loadLogoMock = loadLogoDataUri as jest.MockedFunction<
  typeof loadLogoDataUri
>;
beforeEach(() => {
  loadLogoMock.mockReset();
  loadLogoMock.mockResolvedValue('data:image/png;base64,AAAA');
});

/** A saved template with some content. */
const TEMPLATE = {
  id: 'tpl-1',
  type: 'referral_invoice',
  isActive: true,
  meta: { header_html: '<b>h</b>', body_html: '<p>b</p>', footer_html: '' },
};

const TENANT = 'tenant-1';
const BRANCH = 'branch-1';

type Mocks = ReturnType<typeof build>;

/** Build an InvoiceService whose collaborators are all jest mocks. */
function build() {
  const prisma = {
    referralDoctor: { findMany: jest.fn().mockResolvedValue([]) },
    referralPanel: {
      findFirst: jest.fn().mockResolvedValue({
        addressLine1: '1 Main Rd',
        addressLine2: null,
        city: 'Nirmal',
        state: 'TS',
        pincode: '504106',
      }),
    },
    tenant: {
      findUnique: jest.fn().mockResolvedValue({
        logoUrl: 'https://l/logo.png',
        name: 'Legit Medical',
        email: 'lab@example.com',
        phone: '9000000000',
      }),
    },
  };
  const orderService = {
    getOrdersForInvoicePrint: jest.fn().mockResolvedValue([
      {
        order: {
          id: 'o1',
          billId: 'DIG-001',
          orderCode: 'ORD-1',
          createdAt: new Date('2026-10-01T12:14:00.000Z'),
          referredByDoctorId: 'doc-1',
          b2bClient: 'CREDIT',
          patient: {
            firstName: 'Y',
            middleName: null,
            lastName: 'Shailaja',
            umId: 'PAT-1',
            mobile: '9000000001',
          },
          items: [
            {
              unitPrice: 80,
              discount: 0,
              direct: null,
              branchLabTest: { testName: 'TFT', testCode: 'T1' },
              branchLabPanel: null,
            },
          ],
        },
        figures: { gross: 80, discount: 0, net: 80, paid: 0, due: 80 },
      },
    ]),
  };
  const pdfReportTemplateService = {
    findById: jest.fn().mockResolvedValue(TEMPLATE),
    generatePdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-fake')),
  };
  const pdfTemplateConfigService = {
    resolveTemplateIdForType: jest.fn().mockResolvedValue('default-tpl'),
  };
  const tenantService = {
    getLocale: jest.fn().mockResolvedValue({
      timezone: 'Asia/Kolkata',
      dateFormat: 'DD.MM.YYYY',
      timeFormat: '12h',
    }),
  };
  const service = new InvoiceService(
    prisma as never,
    orderService as never,
    pdfReportTemplateService as never,
    pdfTemplateConfigService as never,
    tenantService as never,
    { reallocate: jest.fn() } as never,
  );
  return {
    service,
    prisma,
    orderService,
    pdfReportTemplateService,
    pdfTemplateConfigService,
  };
}

/** Make `getOne` return a minimal invoice (the real one is covered elsewhere). */
function stubInvoice(m: Mocks, over: Record<string, unknown> = {}) {
  jest.spyOn(m.service, 'getOne').mockResolvedValue({
    id: 'inv-1',
    invoiceNo: 'INV-0002',
    partyType: InvoicePartyType.B2B,
    partyId: 'panel-1',
    partyName: 'Gandhi Skin Eye Hospital NIRMAL',
    paymentStatus: InvoicePaymentStatus.PENDING,
    cancelledAt: null,
    createdAt: new Date('2026-11-03T07:18:00.000Z'),
    invoiceDate: new Date('2026-11-03T07:18:00.000Z'),
    invoiceDueDate: new Date('2026-11-30T00:00:00.000Z'),
    grossAmount: 80,
    tdsAmount: 0,
    netAmount: 80,
    paidInvoice: 0,
    outstandingInvoice: 80,
    notes: null,
    sourceOrders: [{ orderId: 'o1', invoicedAmount: 80 }],
    ...over,
  } as never);
}

type PdfCall = [
  string,
  string,
  { variables: Record<string, unknown> },
  {
    bills: Array<{
      bill_id: string;
      referred_by_name: string;
      tests: Array<{ test_name: string }>;
    }>;
  },
];

/** First `generatePdf` call, typed. */
function firstPdfCall(m: Mocks): PdfCall {
  return m.pdfReportTemplateService.generatePdf.mock.calls[0] as PdfCall;
}

describe('InvoiceService.print', () => {
  it('refuses a cancelled invoice (status) before touching templates or data', async () => {
    const m = build();
    stubInvoice(m, { paymentStatus: InvoicePaymentStatus.CANCELLED });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH),
    ).rejects.toBeInstanceOf(InvoicePrintCancelledException);
    expect(m.pdfReportTemplateService.generatePdf).not.toHaveBeenCalled();
    expect(m.orderService.getOrdersForInvoicePrint).not.toHaveBeenCalled();
  });

  it('refuses a cancelled invoice (cancelledAt set)', async () => {
    const m = build();
    stubInvoice(m, { cancelledAt: new Date() });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH),
    ).rejects.toBeInstanceOf(InvoicePrintCancelledException);
  });

  it('refuses a non-B2B invoice', async () => {
    const m = build();
    stubInvoice(m, { partyType: InvoicePartyType.REFERRED_BY });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH),
    ).rejects.toBeInstanceOf(InvoicePrintPartyNotSupportedException);
    expect(m.pdfReportTemplateService.generatePdf).not.toHaveBeenCalled();
  });

  it('refuses an explicit template that is not a referral_invoice template', async () => {
    const m = build();
    stubInvoice(m);
    m.pdfReportTemplateService.findById.mockResolvedValue({
      id: 'tpl-x',
      type: 'lab_report',
    });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH, 'tpl-x'),
    ).rejects.toBeInstanceOf(InvoicePrintTemplateTypeException);
    expect(m.pdfReportTemplateService.generatePdf).not.toHaveBeenCalled();
  });

  it('renders with the explicit template and passes latteData to the engine', async () => {
    const m = build();
    stubInvoice(m);
    const { pdf, invoiceNo } = await m.service.print(
      'inv-1',
      TENANT,
      BRANCH,
      'tpl-1',
    );

    expect(pdf.toString()).toBe('%PDF-fake');
    expect(invoiceNo).toBe('INV-0002');
    expect(
      m.pdfTemplateConfigService.resolveTemplateIdForType,
    ).not.toHaveBeenCalled();
    const [tplId, tenantId, context, latteData] = firstPdfCall(m);
    expect(tplId).toBe('tpl-1');
    expect(tenantId).toBe(TENANT);
    expect(context.variables.referring_panel).toBe(
      'Gandhi Skin Eye Hospital NIRMAL',
    );
    expect(context.variables.company_name).toBe('Legit Medical');
    expect(context.variables.company_email).toBe('lab@example.com');
    expect(context.variables.company_phone).toBe('9000000000');
    expect(latteData.bills).toHaveLength(1);
    expect(latteData.bills[0]!.bill_id).toBe('DIG-001');
    expect(latteData.bills[0]!.tests[0]!.test_name).toBe('TFT');
  });

  it('falls back to the Configuration default for referral_invoice when no template is sent', async () => {
    const m = build();
    stubInvoice(m);
    await m.service.print('inv-1', TENANT, BRANCH);
    expect(
      m.pdfTemplateConfigService.resolveTemplateIdForType,
    ).toHaveBeenCalledWith(TENANT, BRANCH, 'referral_invoice');
    expect(firstPdfCall(m)[0]).toBe('default-tpl');
  });

  it('refuses a template with no header, body or footer (would print a blank page)', async () => {
    const m = build();
    stubInvoice(m);
    m.pdfReportTemplateService.findById.mockResolvedValue({
      ...TEMPLATE,
      meta: { header_html: '  ', body_html: '', footer_html: '\n' },
    });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH, 'tpl-1'),
    ).rejects.toBeInstanceOf(InvoicePrintTemplateEmptyException);
    expect(m.pdfReportTemplateService.generatePdf).not.toHaveBeenCalled();
  });

  it('also validates the default template it resolves (type and emptiness)', async () => {
    const m = build();
    stubInvoice(m);
    m.pdfReportTemplateService.findById.mockResolvedValue({
      ...TEMPLATE,
      meta: {},
    });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH),
    ).rejects.toBeInstanceOf(InvoicePrintTemplateEmptyException);
  });

  it('still prints the panel address after the panel is soft-deleted', async () => {
    const m = build();
    stubInvoice(m);
    await m.service.print('inv-1', TENANT, BRANCH);
    const call = m.prisma.referralPanel.findFirst.mock.calls[0] as [
      { where: unknown },
    ];
    const where = call[0].where;
    expect(where).toEqual({ id: 'panel-1', tenantId: TENANT });
    expect(firstPdfCall(m)[2].variables.referring_panel_address).toBe(
      '1 Main Rd, Nirmal, TS, 504106',
    );
  });

  it('passes the tenant logo through the safe loader and prints the embedded result', async () => {
    const m = build();
    stubInvoice(m);
    loadLogoMock.mockResolvedValue('data:image/png;base64,QUJD');
    await m.service.print('inv-1', TENANT, BRANCH);
    expect(loadLogoMock.mock.calls[0]![0]).toBe('https://l/logo.png');
    expect(firstPdfCall(m)[2].variables.shop_logo).toBe(
      'data:image/png;base64,QUJD',
    );
  });

  it('prints without a logo when the loader drops it', async () => {
    const m = build();
    stubInvoice(m);
    loadLogoMock.mockResolvedValue('');
    await m.service.print('inv-1', TENANT, BRANCH);
    expect(firstPdfCall(m)[2].variables.shop_logo).toBe('');
  });

  it('loads referring doctors in one query and joins name + degrees', async () => {
    const m = build();
    stubInvoice(m);
    m.prisma.referralDoctor.findMany.mockResolvedValue([
      {
        id: 'doc-1',
        firstName: 'Amareshwar',
        middleName: null,
        lastName: 'Bilakanti',
        qualifications: [{ degreeName: 'MD' }, { degreeName: 'DVL' }],
      },
    ]);
    await m.service.print('inv-1', TENANT, BRANCH);
    expect(m.prisma.referralDoctor.findMany).toHaveBeenCalledTimes(1);
    const latteData = firstPdfCall(m)[3];
    expect(latteData.bills[0]!.referred_by_name).toBe(
      'Amareshwar Bilakanti MD DVL',
    );
  });

  it('refuses a switched-off (inactive) template', async () => {
    const m = build();
    stubInvoice(m);
    m.pdfReportTemplateService.findById.mockResolvedValue({
      ...TEMPLATE,
      isActive: false,
    });
    await expect(
      m.service.print('inv-1', TENANT, BRANCH, 'tpl-1'),
    ).rejects.toBeInstanceOf(InvoicePrintTemplateInactiveException);
    expect(m.pdfReportTemplateService.generatePdf).not.toHaveBeenCalled();
  });

  it('refuses to print when an order of the invoice can no longer be found', async () => {
    const m = build();
    stubInvoice(m, {
      sourceOrders: [
        { orderId: 'o1', invoicedAmount: 80 },
        { orderId: 'o2', invoicedAmount: 50 },
      ],
    });
    // The mock returns only order o1.
    const err = await m.service
      .print('inv-1', TENANT, BRANCH)
      .catch((e) => e as Error);
    expect(err).toBeInstanceOf(InvoicePrintOrdersMissingException);
    const body = JSON.stringify(
      (err as InvoicePrintOrdersMissingException).getResponse(),
    );
    expect(body).toContain('INVOICE_PRINT_ORDERS_MISSING');
    expect(body).toContain('1 order(s)');
    expect(m.pdfReportTemplateService.generatePdf).not.toHaveBeenCalled();
  });

  it('prints when every source order is found', async () => {
    const m = build();
    stubInvoice(m);
    await expect(
      m.service.print('inv-1', TENANT, BRANCH),
    ).resolves.toBeDefined();
  });

  it('asks the renderer to measure the header/footer exactly (opt-in; other prints unchanged)', async () => {
    const m = build();
    stubInvoice(m);
    await m.service.print('inv-1', TENANT, BRANCH);
    expect(
      (m.pdfReportTemplateService.generatePdf.mock.calls[0] as unknown[])[4],
    ).toEqual({
      exactHeaderFooterMeasure: true,
    });
  });
});
