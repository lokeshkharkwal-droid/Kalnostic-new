import { ForbiddenException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { B2bModuleGuard } from './b2b-module.guard';
import { isB2bAllowedLabReportRequest } from './b2b.constants';
import { InventoryUsageController } from '../../modules/lab-report/inventory-usage.controller';
import { LabReportAttachmentController } from '../../modules/lab-report/lab-report-attachment.controller';
import { LabReportController } from '../../modules/lab-report/lab-report.controller';
import { TatAdjustmentController } from '../../modules/lab-report/tat-adjustment.controller';

function ctx(user: unknown, url: string, method = 'GET') {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user, url, method, path: url.split('?')[0] }),
    }),
  } as never;
}

describe('B2bModuleGuard', () => {
  const guard = new B2bModuleGuard();
  const b2b = {
    active_profile_key: 'b2b_referring_panel',
    referral_panel_id: 'p1',
  };

  it('lets non-B2B users through any path', () => {
    expect(
      guard.canActivate(
        ctx({ active_profile_key: 'receptionist' }, '/api/v1/inventory'),
      ),
    ).toBe(true);
  });

  it('lets non-B2B users do every lab-report action', () => {
    const staff = { active_profile_key: 'lab_technician' };
    for (const action of ['approve', 'validate', 'publish', 'provisional']) {
      expect(
        guard.canActivate(
          ctx(staff, `/api/v1/lab-reports/abc/${action}`, 'POST'),
        ),
      ).toBe(true);
    }
  });

  it('allows B2B users on allow-listed paths', () => {
    expect(guard.canActivate(ctx(b2b, '/api/v1/orders?page=1'))).toBe(true);
    expect(guard.canActivate(ctx(b2b, '/api/v1/finance/payments'))).toBe(true);
    expect(guard.canActivate(ctx(b2b, '/api/v1/lab-reports/abc'))).toBe(true);
    // Printing: template picker/config + label render.
    expect(
      guard.canActivate(
        ctx(b2b, '/api/v1/pdf-report-templates?type=bill_print&status=ACTIVE'),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(ctx(b2b, '/api/v1/pdf-report-templates/config')),
    ).toBe(true);
    expect(
      guard.canActivate(
        ctx(b2b, '/api/v1/accession/order-samples/print-labels'),
      ),
    ).toBe(true);
    // Order Console overview: an order's samples (own panel only, checked in the service).
    expect(
      guard.canActivate(
        ctx(b2b, '/api/v1/accession/order-samples/order/o1/grouped'),
      ),
    ).toBe(true);
  });

  it('rejects B2B users on non-allow-listed paths', () => {
    expect(() => guard.canActivate(ctx(b2b, '/api/v1/inventory'))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(ctx(b2b, '/api/v1/sales/leads'))).toThrow(
      ForbiddenException,
    );
    // The label print path must not open the rest of the accession module.
    expect(() =>
      guard.canActivate(ctx(b2b, '/api/v1/accession/inhouse-orders')),
    ).toThrow(ForbiddenException);
    // ...and the order-samples prefix opens only the per-order samples route.
    expect(() =>
      guard.canActivate(ctx(b2b, '/api/v1/accession/order-samples')),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard.canActivate(ctx(b2b, '/api/v1/accession/order-samples/s1/collect')),
    ).toThrow(ForbiddenException);
  });

  describe('lab-report writes (CR-04 test pass: B2B could reach approve)', () => {
    it('lets B2B read the lab-report area (GET, HEAD, OPTIONS)', () => {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        expect(
          guard.canActivate(ctx(b2b, '/api/v1/lab-reports?page=1', method)),
        ).toBe(true);
        expect(
          guard.canActivate(
            ctx(b2b, '/api/v1/lab-reports/abc/versions', method),
          ),
        ).toBe(true);
      }
    });

    it('lets B2B print and share reports', () => {
      for (const path of [
        '/api/v1/lab-reports/abc/print',
        '/api/v1/lab-reports/order/o1/print-all',
        '/api/v1/lab-reports/order/o1/share',
        '/api/v1/lab-reports/order/o1/share-all',
        '/api/v1/lab-reports/abc/print?x=1',
      ]) {
        expect(guard.canActivate(ctx(b2b, path, 'POST'))).toBe(true);
      }
    });

    it('refuses every lab action for B2B with 403', () => {
      for (const action of [
        'approve',
        'validate',
        'publish',
        'provisional',
        'resubmit',
        'reject',
        'error-reported',
        'edit-report',
        'save',
        'submit',
        're-run',
        'lock',
        'notes',
        'attachments',
      ]) {
        expect(() =>
          guard.canActivate(
            ctx(b2b, `/api/v1/lab-reports/abc/${action}`, 'POST'),
          ),
        ).toThrow(ForbiddenException);
      }
      expect(() =>
        guard.canActivate(ctx(b2b, '/api/v1/lab-reports/abc/results', 'PATCH')),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(
          ctx(b2b, '/api/v1/lab-reports/abc/attachments/a1', 'DELETE'),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(
          ctx(b2b, '/api/v1/lab-reports/abc/inventory', 'POST'),
        ),
      ).toThrow(ForbiddenException);
    });

    it('is not fooled by method case, a trailing slash or a near-miss path', () => {
      expect(() =>
        guard.canActivate(ctx(b2b, '/api/v1/lab-reports/abc/approve', 'post')),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(ctx(b2b, '/api/v1/lab-reports/abc/approve/', 'POST')),
      ).toThrow(ForbiddenException);
      // A print route with extra segments is not the print route.
      expect(() =>
        guard.canActivate(
          ctx(b2b, '/api/v1/lab-reports/abc/print/approve', 'POST'),
        ),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(ctx(b2b, '/api/v1/lab-reports/abc/print', 'PATCH')),
      ).not.toThrow();
    });

    it('treats a missing method as a write', () => {
      expect(
        isB2bAllowedLabReportRequest(undefined, '/lab-reports/a/approve'),
      ).toBe(false);
    });

    it('does not touch paths outside the lab-report area', () => {
      expect(isB2bAllowedLabReportRequest('POST', '/orders/o1/payments')).toBe(
        true,
      );
      expect(isB2bAllowedLabReportRequest('POST', '/lab-reports-x/a')).toBe(
        true,
      );
    });

    /**
     * Guards the future: lists every write route the lab-report controllers declare and
     * checks that B2B may send only print, print-all, share and share-all. A new lab
     * action added later is refused for B2B without anyone touching the guard; a route
     * that should be open to B2B has to be added to the allow-list on purpose.
     */
    it('allows exactly the print and share routes among all declared lab-report writes', () => {
      const controllers = [
        LabReportController,
        LabReportAttachmentController,
        InventoryUsageController,
        TatAdjustmentController,
      ];
      const readMethods = [
        RequestMethod.GET,
        RequestMethod.HEAD,
        RequestMethod.OPTIONS,
      ];
      const allowed: string[] = [];
      const refused: string[] = [];
      for (const controller of controllers) {
        const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string;
        for (const name of Object.getOwnPropertyNames(controller.prototype)) {
          const handler = (
            controller.prototype as unknown as Record<string, unknown>
          )[name] as object;
          if (typeof handler !== 'function') continue;
          const method = Reflect.getMetadata(METHOD_METADATA, handler) as
            | RequestMethod
            | undefined;
          if (method === undefined || readMethods.includes(method)) continue;
          const sub = Reflect.getMetadata(PATH_METADATA, handler) as string;
          const path = `/${prefix}/${sub}`
            .replace(/\/+/g, '/')
            .replace(/\/$/, '')
            .replace(/:[A-Za-z]+/g, 'x1');
          const ok = isB2bAllowedLabReportRequest(RequestMethod[method], path);
          (ok ? allowed : refused).push(`${RequestMethod[method]} ${path}`);
        }
      }
      // Sanity: the scan really saw the routes (approve is one of them).
      expect(refused).toContain('POST /lab-reports/x1/approve');
      expect(refused).toContain('POST /lab-reports/x1/validate');
      expect(refused).toContain('POST /lab-reports/x1/publish');
      expect(allowed.sort()).toEqual([
        'POST /lab-reports/order/x1/print-all',
        'POST /lab-reports/order/x1/share',
        'POST /lab-reports/order/x1/share-all',
        'POST /lab-reports/x1/print',
      ]);
    });
  });
});
