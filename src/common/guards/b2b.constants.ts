/** The active-role key that triggers B2B isolation + module gating. */
export const B2B_ROLE_KEY = 'b2b_referring_panel';

/**
 * Default-deny path allow-list for B2B Referring Panel tokens. A request whose
 * path (after the global `/api/v1` prefix is stripped) does not start with one
 * of these prefixes is rejected with 403. Covers the six B2B features plus the
 * shared infrastructure endpoints the app shell needs after login.
 */
export const B2B_ALLOWED_PATH_PREFIXES: readonly string[] = [
  '/auth', //             refresh / logout / switch-profile / me
  '/users/manage/me', //  permissions + profile for the shell
  '/modules', //          branch module catalogue (TopBar tabs)
  '/tenant/locale', //    timezone/currency for display
  '/user-preferences', // the user's own UI preferences (default date filter on Order Console / Billing)
  '/branches', //         branch lookups (read); writes still 403 via existing perms
  '/orders', //           Registration → Order Console + Finance → Billing
  '/invoices', //         Finance → Invoices
  '/payments', //         order payments (billing)
  '/finance/payments', // Finance → Payments ledger
  '/b2b-lab-lists', //    Finance → Lab List (the panel's own assigned lists, read-only)
  // Finance → Invoices "Make Payment": start an online (PayU) payment for the
  // panel's OWN invoice and poll its result. Scoped to the `invoice` + `transactions`
  // sub-paths only — the staff order-payment route (`/payment-gateway/initiate`) and
  // everything else under `/payment-gateway` stays denied for B2B.
  '/payment-gateway/invoice', //      Finance → Invoices: pay own invoice online (initiate)
  '/payment-gateway/transactions', // poll the online-payment transaction status (result page)
  '/lab-reports', //      Technician → Reporting
  '/pdf-report-templates', //             print-template picker + config (bill/trf/report print)
  '/accession/order-samples/order', //  Order Console overview: an order's samples (own panel only, checked in the service)
  '/accession/order-samples/print-label', //  Print Label (single)
  '/accession/order-samples/print-labels', // Print Labels (bulk)
] as const;

/**
 * Whether a request path is allowed for a B2B session.
 * @param path the request path with the global api prefix already stripped
 */
export function isB2bAllowedPath(path: string): boolean {
  return B2B_ALLOWED_PATH_PREFIXES.some(
    (p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`),
  );
}

/**
 * The only write (non-read) requests a B2B session may send under `/lab-reports`: print one
 * report, print all reports of an order, and share them (message to the patient).
 * Everything else under `/lab-reports` (approve, validate, publish, resubmit, release, save,
 * notes, attachments, ...) is a lab action: the B2B panel is a read-and-print viewer. The
 * matching permission keys are the Reporting tab view keys, which the B2B role holds, so the
 * permission guard alone cannot keep B2B out of them.
 */
const B2B_LAB_REPORT_WRITE_ALLOW_LIST: readonly RegExp[] = [
  /^\/lab-reports\/[^/]+\/print$/,
  /^\/lab-reports\/order\/[^/]+\/(print-all|share|share-all)$/,
];

/** HTTP methods that never change data. */
const READ_ONLY_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

/**
 * Whether a B2B session may send this request under `/payments`. The panel may VIEW the payments of its own orders (the
 * reads are scoped to the panel in the service); it may never record, edit, revert or delete one: its money goes through a
 * finance invoice, and a referral-panel user is not a cashier. Reads (GET/HEAD/OPTIONS) go on; any other method, or a
 * missing one, is refused. Paths outside `/payments` are not touched (`/finance/payments` is a different area).
 * @param method the HTTP method (case-insensitive); a missing method is treated as a write
 * @param path the request path with the global api prefix and query string already stripped
 * @returns true when the request may go on
 */
export function isB2bAllowedPaymentRequest(
  method: string | undefined,
  path: string,
): boolean {
  if (path !== '/payments' && !path.startsWith('/payments/')) return true;
  return READ_ONLY_METHODS.includes((method ?? '').toUpperCase());
}

/**
 * Whether a B2B session may send this request to the lab-report area. Reads are always
 * allowed (the path allow-list already ran); any other method is allowed only for the
 * print and share routes in {@link B2B_LAB_REPORT_WRITE_ALLOW_LIST}. Default deny.
 * @param method the HTTP method (case-insensitive); a missing method is treated as a write
 * @param path the request path with the global api prefix and query string already stripped
 * @returns true when the request may go on
 */
export function isB2bAllowedLabReportRequest(
  method: string | undefined,
  path: string,
): boolean {
  if (path !== '/lab-reports' && !path.startsWith('/lab-reports/')) return true;
  if (READ_ONLY_METHODS.includes((method ?? '').toUpperCase())) return true;
  return B2B_LAB_REPORT_WRITE_ALLOW_LIST.some((re) => re.test(path));
}
