import { LatteReportRenderService } from '../../pdf-report-template/services/latte-render.service';
import { PDF_TEMPLATE_META_DEFAULTS } from '../../pdf-report-template/constants/pdf-template-meta.constant';
import { allReportsLatteRootAliases } from './all-reports-latte-root.util';

/**
 * A Lab All Report (Latte) template's own header / body / footer must resolve
 * `<img src="{order_id_barcode}">` like a Lab Test Report does. Before the root
 * aliases it printed `src=""` (a broken image in the footer band).
 */
describe('allReportsLatteRootAliases — Lab All Report Latte context', () => {
  const headerFields = {
    order_code: 'ORD-01051',
    order_id_barcode: 'data:image/png;base64,BARCODE01051',
    order_id_qr_code: 'data:image/png;base64,QR01051',
    public_order_qr_code: 'data:image/png;base64,PUBLICQR',
    qr_download_bill: 'data:image/png;base64,BILLQR',
    qr_download_all_report: 'data:image/png;base64,REPORTQR',
  };
  // The root shape `buildAllReportsContext` returns.
  const context = {
    report_tests: { groups: [], tests: [{ body_html: '<p>TEST BODY</p>' }] },
    header_fields: headerFields,
    ...allReportsLatteRootAliases(headerFields),
  };
  // The images map the Latte path passes (the first report's runtime images).
  const images = { order_id_barcode: headerFields.order_id_barcode };
  const render = (fragment: string, body = fragment) =>
    new LatteReportRenderService().render(
      {
        ...PDF_TEMPLATE_META_DEFAULTS,
        header_html: fragment,
        body_html: `{foreach $report_tests->tests as $r}{$r->body_html|noescape}{/foreach}${body}`,
        footer_html: fragment,
      },
      context,
      images,
    );

  it('copies exactly the order-level fields', () => {
    expect(allReportsLatteRootAliases(headerFields)).toEqual(headerFields);
  });

  it('fills <img src="{order_id_barcode}"> in the header, body and footer', () => {
    const out = render('<img src="{order_id_barcode}" alt="">');
    const want = `<img src="${headerFields.order_id_barcode}" alt="">`;
    expect(out.headerTemplate).toContain(want);
    expect(out.bodyHtml).toContain(want);
    expect(out.footerTemplate).toContain(want);
    expect(out.footerTemplate).not.toContain('src=""');
    // The per-test body still prints.
    expect(out.bodyHtml).toContain('<p>TEST BODY</p>');
  });

  it('fills <img src="{order_id_qr_code}"> in the footer', () => {
    const out = render('<img src="{order_id_qr_code}" alt="">');
    expect(out.footerTemplate).toContain(
      `<img src="${headerFields.order_id_qr_code}" alt="">`,
    );
  });

  it('keeps the existing tags, header_fields access and page numbers', () => {
    const out = render(
      '{order_code}|<img src="{public_order_qr_code}">|<img src="{qr_download_bill}">|<img src="{qr_download_all_report}">|<img src="{$header_fields->order_id_barcode}">|Page {PAGENO} of {nb}',
    );
    expect(out.footerTemplate).toContain(
      `ORD-01051|<img src="${headerFields.public_order_qr_code}">|<img src="${headerFields.qr_download_bill}">|<img src="${headerFields.qr_download_all_report}">|<img src="${headerFields.order_id_barcode}">|Page <span class="pageNumber"></span> of <span class="totalPages"></span>`,
    );
  });

  it('still turns a bare {order_id_barcode} in text into an <img>', () => {
    const out = render('<div>{order_id_barcode}</div>');
    expect(out.footerTemplate).toContain(
      `<div><img src="${headerFields.order_id_barcode}" alt="order_id_barcode" /></div>`,
    );
  });

  it('without the aliases the tag resolves to an empty src (the reported bug)', () => {
    const out = new LatteReportRenderService().render(
      {
        ...PDF_TEMPLATE_META_DEFAULTS,
        body_html: '{foreach $report_tests->tests as $r}{/foreach}',
        footer_html: '<img src="{order_id_barcode}" alt="">',
      },
      { report_tests: { tests: [] }, header_fields: headerFields },
      images,
    );
    expect(out.footerTemplate).toContain('<img src="" alt="">');
  });
});
