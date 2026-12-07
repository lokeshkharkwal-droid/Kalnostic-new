import { PDF_TEMPLATE_META_DEFAULTS } from '../constants/pdf-template-meta.constant';
import { buildPdfDocuments, withProvisionalMarking } from './pdf-document.util';

/**
 * CR-04 decision B8: a document with no final test gets a page-wide banner, a disclaimer and a
 * PROVISIONAL watermark. The stored template is never changed.
 */
describe('withProvisionalMarking', () => {
  const meta = {
    ...PDF_TEMPLATE_META_DEFAULTS,
    header_html: '<p>Lab header</p>',
    footer_html: '<p>Lab footer</p>',
    watermark_text: 'DRAFT',
    watermark_image: 'https://example.test/logo.png',
  };

  it('puts a red banner before the header and a disclaimer after the footer', () => {
    const marked = withProvisionalMarking(meta);
    expect(marked.header_html.startsWith('<div')).toBe(true);
    expect(marked.header_html).toContain('PROVISIONAL REPORT — NOT FINAL');
    expect(marked.header_html.endsWith('<p>Lab header</p>')).toBe(true);
    expect(marked.footer_html.startsWith('<p>Lab footer</p>')).toBe(true);
    expect(marked.footer_html).toContain('A final report will follow');
  });

  it('replaces the template watermark (text and image) with PROVISIONAL', () => {
    const marked = withProvisionalMarking(meta);
    expect(marked.watermark_text).toBe('PROVISIONAL');
    expect(marked.watermark_image).toBe('');
  });

  it('does not change the meta it was given', () => {
    withProvisionalMarking(meta);
    expect(meta.watermark_text).toBe('DRAFT');
    expect(meta.header_html).toBe('<p>Lab header</p>');
  });

  it('shows up in the built document: watermark in the body, banner and disclaimer in the page bands', () => {
    const m = withProvisionalMarking(meta);
    const doc = buildPdfDocuments(
      m,
      m.header_html,
      '<p>body</p>',
      m.footer_html,
    );
    expect(doc.bodyHtml).toContain('class="pdf-watermark">PROVISIONAL<');
    expect(doc.bodyHtml).not.toContain('pdf-watermark-image"><img');
    expect(doc.headerTemplate).toContain('PROVISIONAL REPORT — NOT FINAL');
    expect(doc.footerTemplate).toContain('provisional report');
    expect(doc.hasHeaderFooter).toBe(true);
  });
});
