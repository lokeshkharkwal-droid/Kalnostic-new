import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import {
  isB2bAllowedLabReportRequest,
  isB2bAllowedPath,
  isB2bAllowedPaymentRequest,
} from './b2b.constants';
import {
  BUSINESS_ANY_PERMISSIONS_KEY,
  BUSINESS_PERMISSIONS_KEY,
} from '../../modules/permissions/decorators/require-permission.decorator';
import { B2B_BASELINE_PERMISSION_KEYS } from '../../modules/permissions/constants/module-permissions.constant';
import { AccessionController } from '../../modules/accession/accession.controller';
import { AuthController } from '../../modules/auth/auth.controller';
import { B2bLabListController } from '../../modules/b2b-lab-list/b2b-lab-list.controller';
import { BranchController } from '../../modules/branch/branch.controller';
import { ModulesController } from '../../modules/branch-catalogue/modules.controller';
import { FinancePaymentsController } from '../../modules/finance-payments/finance-payments.controller';
import { InvoiceController } from '../../modules/invoice/invoice.controller';
import { OrderController } from '../../modules/order/order.controller';
import { PaymentDetailsController } from '../../modules/payment-details/payment-details.controller';
import { PdfReportTemplateController } from '../../modules/pdf-report-template/pdf-report-template.controller';
import { PdfTemplateConfigController } from '../../modules/pdf-report-template/pdf-template-config.controller';
import { TenantLocaleController } from '../../modules/tenant/tenant-locale.controller';
import { UserPreferenceController } from '../../modules/user-preference/user-preference.controller';
import { UserManagementController } from '../../modules/users/user-management.controller';

type Fn = (...a: unknown[]) => unknown;
const WRITE = new Set([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

interface Row {
  route: string;
  keys: string[];
  anyKeys: string[];
  public: boolean;
}

function scan(controller: new (...a: never[]) => unknown): Row[] {
  const prefix =
    (Reflect.getMetadata(PATH_METADATA, controller) as string) ?? '';
  const proto = controller.prototype as unknown as Record<string, Fn>;
  const rows: Row[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue;
    const handler = proto[name];
    if (typeof handler !== 'function') continue;
    const method = Reflect.getMetadata(METHOD_METADATA, handler) as
      | number
      | undefined;
    if (method === undefined || !WRITE.has(method)) continue;
    const sub = (Reflect.getMetadata(PATH_METADATA, handler) as string) ?? '';
    const get = (k: string): string[] =>
      (Reflect.getMetadata(k, handler) as string[] | undefined) ??
      (Reflect.getMetadata(k, controller) as string[] | undefined) ??
      [];
    rows.push({
      route:
        `${RequestMethod[method]} /${[prefix, sub].filter(Boolean).join('/')}`.replace(
          /\/+/g,
          '/',
        ),
      keys: get(BUSINESS_PERMISSIONS_KEY),
      anyKeys: get(BUSINESS_ANY_PERMISSIONS_KEY),
      public: Reflect.getMetadata('isPublic', handler) === true,
    });
  }
  return rows;
}

describe('B2B-reachable write routes — audit', () => {
  const baseline = new Set(B2B_BASELINE_PERMISSION_KEYS);
  const controllers = [
    AccessionController,
    AuthController,
    B2bLabListController,
    BranchController,
    ModulesController,
    FinancePaymentsController,
    InvoiceController,
    OrderController,
    PaymentDetailsController,
    PdfReportTemplateController,
    PdfTemplateConfigController,
    TenantLocaleController,
    UserPreferenceController,
    UserManagementController,
  ];
  const rows = controllers.flatMap((c) => scan(c as never));
  const reachable = rows.filter((r) => {
    const path = r.route.split(' ')[1]!.replace(/:[^/]+/g, 'x1');
    const method = r.route.split(' ')[0]!;
    return (
      isB2bAllowedPath(path) &&
      isB2bAllowedLabReportRequest(method, path) &&
      isB2bAllowedPaymentRequest(method, path)
    );
  });

  /**
   * Writes a B2B session can reach whose ONLY controller-level guard is nothing / a key the B2B role already holds.
   * Some check a permission inside the handler (create/cancel order) or are the session's own business (auth,
   * preferences, print/share). The rest are KNOWN GAPS found 2026-12-07 (see PROVISIONAL_TEST_FINDINGS_ROUND3):
   * a B2B user can edit an order and collect samples. A NEW route appearing here fails this test, so it gets reviewed.
   */
  const KNOWN_UNGUARDED = [
    'POST /accession/order-samples/print-label',
    'POST /accession/order-samples/print-labels',
    'POST /auth/switch-profile',
    'POST /auth/change-password',
    'POST /auth/logout',
    'POST /invoices/:id/print',
    'POST /orders/', // permission asserted inside the handler per order type
    'POST /orders/:id/notes',
    'POST /orders/:id/payments-all', // combined-order pay-all — ungated like the other order writes
    'POST /orders/:id/print',
    'POST /orders/:id/share-bill',
    'POST /orders/:id/share-bill-all',
    'POST /orders/:id/share-quote',
    'POST /orders/:id/share-quote-all',
    'POST /orders/:id/share-appointment',
    'POST /orders/:id/share-appointment-all',
    'POST /orders/:id/share-trf',
    'POST /orders/:id/share-trf-all',
    'PATCH /orders/:id', // KNOWN GAP: a B2B session can edit its panel order
    'PATCH /orders/:id/items/:itemId/collect', // KNOWN GAP: lab/registration action
    'POST /orders/:id/collect-group', // KNOWN GAP: lab/registration action
    'PATCH /orders/:id/cancel', // permission asserted inside the handler
    'DELETE /orders/:id', // drafts only
    'POST /pdf-report-templates/global/:id/generate',
    'POST /pdf-report-templates/render-by-type/:type',
    'POST /pdf-report-templates/:id/generate',
    'POST /pdf-report-templates/:id/render',
    'PUT /pdf-report-templates/config', // KNOWN GAP to check: tenant-wide print config
    'PUT /user-preferences/date-filters/:screenKey',
    'DELETE /user-preferences/date-filters/:screenKey',
  ];

  it('every B2B-reachable write is either permission-guarded or on the reviewed list', () => {
    const weak = reachable
      .filter((r) => {
        const all = [...r.keys, ...r.anyKeys];
        return (
          !r.public && (all.length === 0 || all.every((k) => baseline.has(k)))
        );
      })
      .map((r) => r.route)
      .sort();
    expect(weak).toEqual([...KNOWN_UNGUARDED].sort());
  });
});
