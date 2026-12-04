import { PdfReportTemplateService } from './pdf-report-template.service';
import { TemplateRenderService } from './services/template-render.service';
import { PDF_TEMPLATE_META_DEFAULTS } from './constants/pdf-template-meta.constant';
import { TEMPLATES } from '../../../prisma/seed-print-templates';
import type { PrismaService } from '../../prisma/prisma.service';
import type { BranchService } from '../branch/branch.service';
import type { PdfService } from '../pdf/pdf.service';
import type { LatteReportRenderService } from './services/latte-render.service';

/**
 * Image tags ported from the legacy ezHealthTrack pharmacy invoice:
 *  - `{header_image}` ← the template's own uploaded header image (`meta.header_image`),
 *  - `{shop_logo}` ← the business (tenant) logo (legacy tag of the same name),
 * plus the seeded "Sample Inventory Sales Invoice" template that exercises every
 * inventory invoice tag.
 */

const TENANT = 'tenant-1';

function makeService(opts: {
  meta?: Record<string, unknown>;
  logoUrl?: string | null;
}) {
  const htmlToPdf = jest.fn().mockResolvedValue(Buffer.from('%PDF'));
  const prisma = {
    pdfReportTemplate: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'tpl-1',
        tenantId: TENANT,
        type: 'inventory_invoice',
        meta: { ...PDF_TEMPLATE_META_DEFAULTS, ...(opts.meta ?? {}) },
      }),
    },
    printTemplateImage: { findMany: jest.fn().mockResolvedValue([]) },
    tenant: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          opts.logoUrl === undefined ? null : { logoUrl: opts.logoUrl },
        ),
    },
  };
  const service = new PdfReportTemplateService(
    prisma as unknown as PrismaService,
    {} as unknown as BranchService,
    { htmlToPdf } as unknown as PdfService,
    new TemplateRenderService(),
    {} as unknown as LatteReportRenderService,
  );
  /** Everything the PDF engine received (body + header/footer templates). */
  const rendered = () => JSON.stringify(htmlToPdf.mock.calls[0]);
  return { service, prisma, rendered };
}

describe('PdfReportTemplateService — {header_image}', () => {
  const URL = 'https://cdn.example/header.png';

  it('prints the uploaded header image full-width in text, the URL in an attribute', async () => {
    const { service, rendered } = makeService({
      meta: {
        header_html: '<div>{header_image}</div>',
        body_html: '<p>Body</p><img class="h" src="{header_image}" />',
        header_image: URL,
      },
    });
    await service.generatePdf('tpl-1', TENANT, {});
    const html = rendered();
    expect(html).toContain(
      `<img src=\\"${URL}\\" alt=\\"header_image\\" style=\\"width:100%\\" />`,
    );
    expect(html).toContain(`<img class=\\"h\\" src=\\"${URL}\\" />`);
    expect(html).not.toContain('{header_image}');
  });

  it('prints nothing when no header image is uploaded (legacy behaviour)', async () => {
    const { service, rendered } = makeService({
      meta: { body_html: '<p>[{header_image}]</p>' },
    });
    await service.generatePdf('tpl-1', TENANT, {});
    expect(rendered()).toContain('<p>[]</p>');
  });

  it('a caller-supplied header_image wins', async () => {
    const { service, rendered } = makeService({
      meta: { body_html: '<p>{header_image}</p>', header_image: URL },
    });
    await service.generatePdf('tpl-1', TENANT, {
      variables: { header_image: 'caller' },
      images: { header_image: 'https://cdn.example/caller.png' },
    });
    expect(rendered()).toContain('https://cdn.example/caller.png');
    expect(rendered()).not.toContain(URL);
  });
});

describe('PdfReportTemplateService.withTenantBranding — {shop_logo}', () => {
  it('adds the tenant logo as image + URL variable', async () => {
    const logo = 'https://cdn.example/logo.png';
    const { service, prisma } = makeService({ logoUrl: logo });
    const ctx = await service.withTenantBranding(TENANT, {
      variables: { invoice_number: 'S-1' },
    });
    expect(prisma.tenant.findUnique).toHaveBeenCalledWith({
      where: { id: TENANT },
      select: { logoUrl: true },
    });
    expect(ctx.variables).toEqual({
      invoice_number: 'S-1',
      shop_logo: logo,
    });
    expect(ctx.images).toEqual({ shop_logo: logo });
  });

  it('renders as an <img> in text and inside an {{#if}} guard', async () => {
    const logo = 'https://cdn.example/logo.png';
    const { service, rendered } = makeService({
      logoUrl: logo,
      meta: {
        body_html:
          '<p>{shop_logo}</p>{{#if shop_logo}}<img class="l" src="{shop_logo}" />{{/if}}',
      },
    });
    await service.generatePdf(
      'tpl-1',
      TENANT,
      await service.withTenantBranding(TENANT, {}),
    );
    const html = rendered();
    expect(html).toContain(`<img src=\\"${logo}\\" alt=\\"shop_logo\\" />`);
    expect(html).toContain(`<img class=\\"l\\" src=\\"${logo}\\" />`);
  });

  it('no logo → the tag and its {{#if}} block print nothing', async () => {
    const { service, rendered } = makeService({
      logoUrl: null,
      meta: {
        body_html:
          '<p>[{shop_logo}]</p>{{#if shop_logo}}<img src="{shop_logo}" />{{/if}}',
      },
    });
    await service.generatePdf(
      'tpl-1',
      TENANT,
      await service.withTenantBranding(TENANT, {}),
    );
    expect(rendered()).toContain('<p>[]</p>');
    expect(rendered()).not.toContain('<img');
  });

  it('keeps a caller-supplied shop_logo', async () => {
    const { service } = makeService({ logoUrl: 'https://cdn.example/x.png' });
    const ctx = await service.withTenantBranding(TENANT, {
      variables: { shop_logo: 'mine' },
      images: { shop_logo: 'https://cdn.example/mine.png' },
    });
    expect(ctx.variables?.shop_logo).toBe('mine');
    expect(ctx.images?.shop_logo).toBe('https://cdn.example/mine.png');
  });
});

/**
 * Every tag the inventory backend's `SaleService.renderInvoicePdf`
 * (inventory-mono-repo `apps/backend/src/modules/sale/sale.service.ts`) emits —
 * the pre-existing ones plus the legacy ezHealthTrack tags ported under their
 * old names — and the two image tags filled here. Keep in step with that
 * method and kaltros-fe `INVENTORY_INVOICE_VARIABLES`.
 */
const INVENTORY_INVOICE_TAGS = {
  variables: [
    // pre-existing
    'invoice_number',
    'invoice_date',
    'customer_name',
    'customer_phone',
    'customer_email',
    'customer_address',
    'customer_gst',
    'business_name',
    'business_address',
    'business_phone',
    'business_email',
    'business_gst',
    'subtotal',
    'order_discount',
    'total_tax',
    'shipping',
    'roundoff',
    'grand_total',
    'paid',
    'balance',
    'payment_status',
    'note',
    // legacy (old names)
    'client_age',
    'client_gender',
    'referral_name',
    'warehouse_name',
    'product_discount',
    'quantity_total',
    'grand_total_amount',
    'text_total_amount',
    'tax_statement',
    'header_image',
    'shop_logo',
  ],
  items: [
    'no',
    'product_name',
    'product_code',
    'hsn_code',
    'pack_size',
    'quantity',
    'unit',
    'unit_price',
    'discount',
    'tax_rate',
    'tax_amount',
    'item_cgst',
    'item_sgst',
    'subtotal',
    'serial_no',
    'expiry',
  ],
  tax_items: ['tax_gst_name', 'tax_gst_tax'],
};

describe('Seeded "Sample Inventory Sales Invoice" template', () => {
  const tpl = TEMPLATES.find((t) => t.type === 'inventory_invoice');
  const meta = {
    ...PDF_TEMPLATE_META_DEFAULTS,
    ...(tpl?.meta ?? {}),
  } as typeof PDF_TEMPLATE_META_DEFAULTS;
  const html = `${meta.header_html}${meta.body_html}${meta.footer_html}`;

  it('exists, is A5 and never overrides a tenant mapping', () => {
    expect(tpl?.name).toBe('Sample Inventory Sales Invoice');
    expect(tpl?.setDefault).toBe('if-unmapped');
    expect(meta.page_size).toBe('A5');
  });

  it('uses every inventory invoice tag', () => {
    const all = [
      ...INVENTORY_INVOICE_TAGS.variables,
      ...INVENTORY_INVOICE_TAGS.items,
      ...INVENTORY_INVOICE_TAGS.tax_items,
    ];
    const missing = all.filter((t) => !html.includes(`{${t}}`));
    expect(missing).toEqual([]);
    expect(meta.body_html).toContain('{{#each items}}');
    expect(meta.body_html).toContain('{{#each tax_items}}');
  });

  it('renders with a full context leaving no tag unresolved', () => {
    const variables = Object.fromEntries(
      INVENTORY_INVOICE_TAGS.variables.map((k) => [k, `V_${k}`]),
    );
    const row = (keys: string[], n: number) =>
      Object.fromEntries(keys.map((k) => [k, `R${n}_${k}`]));
    const { bodyHtml } = new TemplateRenderService().render(meta, {
      variables,
      images: { header_image: 'https://cdn.example/h.png' },
      sections: {
        items: [
          row(INVENTORY_INVOICE_TAGS.items, 1),
          row(INVENTORY_INVOICE_TAGS.items, 2),
        ],
        tax_items: [row(INVENTORY_INVOICE_TAGS.tax_items, 1)],
      },
    });
    expect(bodyHtml).not.toMatch(/\{[a-z_]+\}/);
    expect(bodyHtml).toContain('R2_product_name');
    expect(bodyHtml).toContain('R1_tax_gst_name');
    expect(bodyHtml).toContain('V_text_total_amount');
  });
});
