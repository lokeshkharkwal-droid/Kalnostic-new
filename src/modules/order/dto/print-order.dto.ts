import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/**
 * The order-scoped PDF template `type`s that `POST /orders/:id/print` can render.
 * A subset of `PDF_REPORT_TEMPLATE_TYPES` — the document types whose data comes
 * from a single order (its items, patient, referral, payment ledger). Kept as a
 * local literal (not the full type union) so the endpoint only accepts these
 * order documents; lab reports and per-accession-sample labels have their own
 * endpoints. `order_barcode_print` renders a barcode for the ORDER's own
 * identifier (`orderCode`) — distinct from `order_label_print`, which is the
 * per-`OrderSample` specimen barcode printed via
 * `POST /accession/samples/print-label(s)`. `order_envelope_print` renders the
 * report envelope for the tests the user selected (`testKeys`).
 */
export const ORDER_PRINT_TYPES = [
  'order_print',
  'bill_print',
  'accounts_biling',
  'referral_patient_bill_print',
  'trf_print',
  'lab_quotation_print',
  'order_barcode_print',
  'order_envelope_print',
] as const;

/** Union of the order-scoped print type keys. */
export type OrderPrintType = (typeof ORDER_PRINT_TYPES)[number];

/** Body for `POST /orders/:id/print`. */
export class PrintOrderDto {
  /**
   * Which order document to render: `order_print` (the order slip),
   * `bill_print` (the patient bill), `accounts_biling` (the accounts/B2B billing
   * document), `referral_patient_bill_print` (the patient bill for an order
   * billed to a referral panel), `trf_print` (Test Requisition Form),
   * `lab_quotation_print` (the quotation), `order_barcode_print` (the
   * order's own identifier barcode), or `order_envelope_print` (the report
   * envelope).
   */
  @IsIn(ORDER_PRINT_TYPES)
  type: OrderPrintType;

  /**
   * Which `PdfReportTemplate` to render with. The frontend picker always sends
   * the selected template id. Omit to fall back to the tenant's single active
   * template of `type` (throws if none or if more than one exists).
   */
  @IsOptional()
  @IsUUID()
  templateId?: string;

  /**
   * `order_envelope_print` only (ignored by every other type): the `key`s of the
   * tests to print, as returned by `GET /orders/:id/envelope-tests`. Omit to
   * print every test of the order. Keys that don't belong to the order are
   * ignored; if none match, the request fails with `ORDER_ENVELOPE_NO_TESTS`.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  testKeys?: string[];
}
