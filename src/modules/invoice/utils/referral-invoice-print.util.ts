import { B2bClientType } from '@prisma/client';
import { formatMoney } from '../../../common/utils/money-format.util';
import {
  formatTenantDate,
  formatTenantDateTime,
} from '../../../common/utils/tenant-date-format.util';
import { toBranchLocalInstant } from '../../../common/utils/tat-working-time.util';

/** The invoice fields the Referral Invoice print needs (a subset of `Invoice`). */
export interface ReferralInvoicePrintInvoice {
  invoiceNo: string;
  invoiceDate: Date;
  invoiceDueDate: Date;
  notes: string | null;
  /** Organisation (panel) name snapshotted on the invoice. */
  partyName: string;
  grossAmount: number;
  tdsAmount: number;
  netAmount: number;
  paidInvoice: number;
  outstandingInvoice: number;
}

/** The panel master address fields (live row, not snapshotted on the invoice). */
export interface ReferralInvoicePrintPanel {
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
}

/** One test / panel / direct line of a bill. */
export interface ReferralInvoicePrintTest {
  name: string;
  code: string;
  /** Line price. */
  price: number;
  /** Line discount only (an order-level discount is never spread to lines). */
  discount: number;
}

/** One bill (order) on the invoice, with its money figures and lines. */
export interface ReferralInvoicePrintBill {
  /** `Order.billId`, or the order code when the order has no bill id. */
  billId: string;
  createdAt: Date;
  patientName: string;
  patientUmId: string;
  patientMobile: string;
  b2bClient: B2bClientType | null;
  /** Doctor name as stored + qualifications, already joined; '' when none. */
  referredByName: string;
  gross: number;
  discount: number;
  net: number;
  paid: number;
  due: number;
  tests: ReferralInvoicePrintTest[];
}

/** Tenant display settings used to format dates and times. */
export interface ReferralInvoicePrintLocale {
  timezone: string;
  dateFormat: string;
  timeFormat: string;
}

/** The business (tenant) identity printed in the header. */
export interface ReferralInvoicePrintCompany {
  /** `Tenant.name`. */
  name: string;
  /** `Tenant.email`, '' when not set. */
  email: string;
  /** `Tenant.phone`, '' when not set. */
  phone: string;
}

/** Everything the builder needs. */
export interface ReferralInvoicePrintInput {
  invoice: ReferralInvoicePrintInvoice;
  panel: ReferralInvoicePrintPanel | null;
  bills: ReferralInvoicePrintBill[];
  locale: ReferralInvoicePrintLocale;
  /** The print time (injected so the output is testable). */
  now: Date;
  /** Business logo URL (`Tenant.logoUrl`), '' when none. */
  logoUrl: string;
  /** Business name / email / phone (`Tenant`) for the header tags. */
  company: ReferralInvoicePrintCompany;
}

/** The rendering data for both template engines. */
export interface ReferralInvoicePrintContext {
  /** Flat engine: root tags. */
  variables: Record<string, unknown>;
  /** Flat engine: image-valued tags. */
  images: Record<string, string>;
  /** Flat engine: one-level repeat rows (`bills`; tests are Latte-only). */
  sections: Record<string, Array<Record<string, unknown>>>;
  /** Latte engine: root tags plus `bills[].tests[]`. */
  latteData: Record<string, unknown>;
}

/** Plain labels for the order's B2B client type (the "Referral" column). */
const B2B_CLIENT_LABEL: Record<B2bClientType, string> = {
  CASH: 'Cash',
  CREDIT: 'Credit',
  WALLET: 'Wallet',
};

/** Round to two decimals (paise). */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** True for a real, valid Date (not undefined, not `new Date('nope')`). */
function isValidDate(d: unknown): d is Date {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

/** A finite number, or 0 for NaN / Infinity / missing, so one bad value cannot blank a Total. */
function finiteOr0(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

/**
 * Join the panel's address parts into one line (`line1, line2, city, state,
 * pincode`), skipping empty parts. '' when the panel is unknown or has none.
 * @param panel the panel address fields, or null
 */
export function joinPanelAddress(
  panel: ReferralInvoicePrintPanel | null,
): string {
  if (!panel) return '';
  return [
    panel.addressLine1,
    panel.addressLine2,
    panel.city,
    panel.state,
    panel.pincode,
  ]
    .map((p) => (p ?? '').trim())
    .filter((p) => p !== '')
    .join(', ');
}

/**
 * The "Referral" column label for an order's B2B client type (`Cash`,
 * `Credit`, `Wallet`); blank when the order has none.
 * @param type the order's `b2bClient`
 */
export function b2bClientLabel(type: B2bClientType | null): string {
  return type ? (B2B_CLIENT_LABEL[type] ?? '') : '';
}

/**
 * Build the referring doctor text: the name as stored, then every non-empty
 * qualification joined by a single space (`Amareshwar Bilakanti MD DVL`). No
 * "Dr" is added. Blank when the order has no doctor.
 * @param nameParts first / middle / last name (empty parts are skipped)
 * @param qualifications degree names in display order (empty ones are skipped)
 */
export function joinDoctorWithQualifications(
  nameParts: Array<string | null | undefined>,
  qualifications: Array<string | null | undefined>,
): string {
  const name = nameParts
    .map((p) => (p ?? '').trim())
    .filter((p) => p !== '')
    .join(' ');
  if (name === '') return '';
  const degrees = qualifications
    .map((q) => (q ?? '').trim())
    .filter((q) => q !== '');
  return [name, ...degrees].join(' ');
}

/**
 * Turn an invoice, its bills and the tenant locale into the data both template
 * engines render the Referral Invoice from. Pure: no database access.
 *
 * Totals rule (decided): the invoice-level `invoice_*` money tags are the sums of
 * the bill columns, so the Total row always adds up. The invoice's own money
 * (after TDS, received, outstanding) is exposed by the separate
 * `invoice_payable/tds/received/outstanding_*` tags.
 * Money tags are formatted strings (`*_formatted`). Bills are sorted oldest
 * first. `invoice_round_off_formatted` bridges the paise in the bill columns to
 * the whole-rupee invoice amount; `invoice_has_tds` is a boolean.
 * @param input invoice, panel, bills, locale, print time, logo and company
 */
export function buildReferralInvoicePrintContext(
  input: ReferralInvoicePrintInput,
): ReferralInvoicePrintContext {
  const { invoice, panel, locale, now, logoUrl, company } = input;
  // A bad timezone name falls back to the instant itself (UTC); an invalid date
  // prints blank. Neither may fail the whole invoice.
  const local = (d: Date): Date => {
    try {
      return toBranchLocalInstant(d, locale.timezone);
    } catch {
      return d;
    }
  };
  const date = (d: Date): string =>
    !isValidDate(d) ? '' : formatTenantDate(local(d), locale.dateFormat);
  const dateTime = (d: Date): string =>
    !isValidDate(d)
      ? ''
      : formatTenantDateTime(local(d), locale.dateFormat, locale.timeFormat);

  // Oldest first; equal times fall back to the bill id in natural order, so
  // DIG-2 comes before DIG-10. A bill with no valid date sorts last.
  const time = (d: Date): number =>
    !isValidDate(d) ? Number.MAX_SAFE_INTEGER : d.getTime();
  const bills = [...input.bills].sort(
    (a, b) =>
      time(a.createdAt) - time(b.createdAt) ||
      a.billId.localeCompare(b.billId, undefined, { numeric: true }),
  );

  const sum = (pick: (b: ReferralInvoicePrintBill) => number): number =>
    round2(bills.reduce((s, b) => s + finiteOr0(pick(b)), 0));

  const billRows = bills.map((b) => {
    const when = dateTime(b.createdAt);
    return {
      bill_id: b.billId,
      bill_date_time: when,
      patient_name: b.patientName,
      patient_um_id: b.patientUmId,
      patient_mobile: b.patientMobile,
      referral_type: b2bClientLabel(b.b2bClient),
      bill_gross_amount_formatted: formatMoney(b.gross),
      bill_discount_amount_formatted: formatMoney(b.discount),
      bill_net_amount_formatted: formatMoney(b.net),
      bill_paid_amount_formatted: formatMoney(b.paid),
      bill_balance_amount_formatted: formatMoney(b.due),
      referred_by_name: b.referredByName,
      tests: b.tests.map((t) => ({
        // A test row carries the bill's own date and time.
        test_date_time: when,
        test_code: t.code,
        test_name: t.name,
        test_price_formatted: formatMoney(t.price),
        test_discount_amount_formatted: formatMoney(t.discount),
        // Never negative: a discount larger than the price shows a 0.00 net.
        test_net_amount_formatted: formatMoney(
          Math.max(0, round2(finiteOr0(t.price) - finiteOr0(t.discount))),
        ),
      })),
    };
  });

  const variables: Record<string, unknown> = {
    invoice_number: invoice.invoiceNo,
    invoice_date: date(invoice.invoiceDate),
    invoice_due_date: date(invoice.invoiceDueDate),
    referring_panel: invoice.partyName,
    referring_panel_address: joinPanelAddress(panel),
    invoice_note: invoice.notes ?? '',
    // Total row = sums of the bill columns.
    invoice_gross_amount_formatted: formatMoney(sum((b) => b.gross)),
    invoice_discount_amount_formatted: formatMoney(sum((b) => b.discount)),
    invoice_net_amount_formatted: formatMoney(sum((b) => b.net)),
    invoice_paid_amount_formatted: formatMoney(sum((b) => b.paid)),
    invoice_balance_amount_formatted: formatMoney(sum((b) => b.due)),
    // Round off: the invoice is whole rupees (each order's due is rounded when the
    // invoice is made), the bill columns keep paise. This is the difference, so
    // Total due + Round off = the invoice amount before TDS.
    invoice_round_off_formatted: formatMoney(
      round2(finiteOr0(invoice.grossAmount) - sum((b) => b.due)),
    ),
    // True when the invoice has TDS (lets a template show a TDS row only then).
    invoice_has_tds: finiteOr0(invoice.tdsAmount) > 0,
    // The invoice's own money.
    invoice_payable_amount_formatted: formatMoney(invoice.netAmount),
    invoice_tds_amount_formatted: formatMoney(invoice.tdsAmount),
    invoice_received_amount_formatted: formatMoney(invoice.paidInvoice),
    invoice_outstanding_amount_formatted: formatMoney(
      invoice.outstandingInvoice,
    ),
    bill_count: bills.length,
    printed_date_time: dateTime(now),
    shop_logo: logoUrl,
    company_name: company.name,
    company_email: company.email,
    company_phone: company.phone,
  };

  // Flat engine: one level only, so the bill rows go without their tests.
  const flatRows = billRows.map(({ tests: _tests, ...row }) => row);

  return {
    variables,
    images: logoUrl ? { shop_logo: logoUrl } : {},
    sections: { bills: flatRows },
    latteData: { ...variables, bills: billRows },
  };
}

/**
 * True when a template's saved `meta` has no header, body or footer HTML (all
 * missing or whitespace), i.e. printing it would produce a blank page.
 * @param meta the template's `meta` JSON
 */
export function isReferralTemplateEmpty(meta: unknown): boolean {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<
    string,
    unknown
  >;
  return ['header_html', 'body_html', 'footer_html'].every((k) => {
    const v = m[k];
    return typeof v !== 'string' || v.trim() === '';
  });
}
