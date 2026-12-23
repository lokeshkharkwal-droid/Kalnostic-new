/**
 * The order-level `header_fields` of a Lab All Report that are also exposed at
 * the ROOT of its Latte context, so they resolve as bare flat-style tags.
 */
export interface AllReportsRootAliasSource {
  order_code: string;
  order_id_barcode: string;
  order_id_qr_code: string;
  public_order_qr_code: string;
  qr_download_bill: string;
  qr_download_all_report: string;
}

/**
 * Root aliases for a Lab All Report's Latte context (`buildAllReportsContext`).
 *
 * The Latte engine looks a bare `{tag}` up at the context ROOT only, but these
 * values live under `header_fields`. Without a root copy, `<img
 * src="{order_id_barcode}">` printed `src=""` (a broken image) in an all-report
 * template's own header, body or footer, even though the same tag works in each
 * test's Lab Test Report body (whose context has every flat variable at its root).
 * With these aliases the flat-style tags the template editor offers resolve the
 * same in all three sections; `{$header_fields->…}` keeps working unchanged.
 *
 * Only ORDER-level values are aliased — they are the same for every test, so they
 * are unambiguous in an order-wide header/footer. Test-scoped tags (e.g.
 * `sample_id_barcode`) are not: they belong inside each test's own body.
 * @param headerFields the all-report `header_fields`
 * @returns the values to spread at the root of the Latte context
 */
export function allReportsLatteRootAliases(
  headerFields: AllReportsRootAliasSource,
): AllReportsRootAliasSource {
  return {
    // The flat-style `{order_code}` (the editor's "Order — order code" snippet).
    order_code: headerFields.order_code,
    // Order ID barcode / QR images (data URIs): `<img src="{order_id_barcode}">`,
    // `<img src="{order_id_qr_code}">`.
    order_id_barcode: headerFields.order_id_barcode,
    order_id_qr_code: headerFields.order_id_qr_code,
    // Public patient-order page QR: `<img src="{public_order_qr_code}">`.
    public_order_qr_code: headerFields.public_order_qr_code,
    // Public document-download QRs: `<img src="{qr_download_bill}">` /
    // `<img src="{qr_download_all_report}">`.
    qr_download_bill: headerFields.qr_download_bill,
    qr_download_all_report: headerFields.qr_download_all_report,
  };
}
