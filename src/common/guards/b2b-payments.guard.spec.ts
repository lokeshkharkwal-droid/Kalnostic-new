import { ForbiddenException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { B2bModuleGuard } from './b2b-module.guard';
import { isB2bAllowedPaymentRequest } from './b2b.constants';
import { PaymentDetailsController } from '../../modules/payment-details/payment-details.controller';

/**
 * A referral-panel (B2B) session may VIEW the payments of its orders but never record, edit, revert or delete one: its money
 * goes through a finance invoice, and the Billings screen already draws Make Payment as disabled for it. The server refuses
 * it too, so the screen is not the only lock.
 */
function ctx(user: unknown, url: string, method = 'GET') {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user, url, method, path: url.split('?')[0] }),
    }),
  } as never;
}

describe('B2B session and /payments', () => {
  const guard = new B2bModuleGuard();
  const b2b = {
    active_profile_key: 'b2b_referring_panel',
    referral_panel_id: 'p1',
  };
  const staff = { active_profile_key: 'receptionist' };

  it('may read payments (list and one record)', () => {
    expect(guard.canActivate(ctx(b2b, '/api/v1/payments?orderId=o1'))).toBe(
      true,
    );
    expect(guard.canActivate(ctx(b2b, '/api/v1/payments/p1'))).toBe(true);
    expect(guard.canActivate(ctx(b2b, '/api/v1/payments/p1', 'HEAD'))).toBe(
      true,
    );
    expect(guard.canActivate(ctx(b2b, '/api/v1/payments', 'OPTIONS'))).toBe(
      true,
    );
  });

  it.each([
    ['POST', '/api/v1/payments'],
    ['PATCH', '/api/v1/payments/p1'],
    ['PUT', '/api/v1/payments/p1'],
    ['DELETE', '/api/v1/payments/p1'],
    ['POST', '/api/v1/payments/p1/revert'],
    ['POST', '/api/v1/payments?orderId=o1'],
  ])('is refused on %s %s', (method, url) => {
    expect(() => guard.canActivate(ctx(b2b, url, method))).toThrow(
      ForbiddenException,
    );
  });

  it('treats a missing method as a write', () => {
    expect(isB2bAllowedPaymentRequest(undefined, '/payments')).toBe(false);
    expect(isB2bAllowedPaymentRequest(undefined, '/payments/p1/revert')).toBe(
      false,
    );
  });

  it('is case-insensitive about the method', () => {
    expect(isB2bAllowedPaymentRequest('get', '/payments')).toBe(true);
    expect(isB2bAllowedPaymentRequest('post', '/payments')).toBe(false);
  });

  it('does not touch other areas, even ones that look alike', () => {
    expect(isB2bAllowedPaymentRequest('POST', '/finance/payments')).toBe(true);
    expect(isB2bAllowedPaymentRequest('POST', '/payments-x')).toBe(true);
    expect(isB2bAllowedPaymentRequest('POST', '/orders/o1/payments')).toBe(
      true,
    );
    expect(
      isB2bAllowedPaymentRequest('POST', '/invoices/i1/receive-payment'),
    ).toBe(true);
  });

  it('never changes what staff can do', () => {
    expect(guard.canActivate(ctx(staff, '/api/v1/payments', 'POST'))).toBe(
      true,
    );
    expect(
      guard.canActivate(ctx(staff, '/api/v1/payments/p1/revert', 'POST')),
    ).toBe(true);
  });

  /** Guards the future: every write route the payment controller declares is refused for a B2B session. */
  it('refuses EVERY write route the payments controller declares', () => {
    const proto = PaymentDetailsController.prototype as unknown as Record<
      string,
      unknown
    >;
    const prefix =
      (Reflect.getMetadata(
        PATH_METADATA,
        PaymentDetailsController,
      ) as string) ?? '';
    const writes = new Set([
      RequestMethod.POST,
      RequestMethod.PUT,
      RequestMethod.PATCH,
      RequestMethod.DELETE,
    ]);
    let seen = 0;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as
        | number
        | undefined;
      if (method === undefined || !writes.has(method)) continue;
      const sub = (Reflect.getMetadata(PATH_METADATA, handler) as string) ?? '';
      const path = `/api/v1/${[prefix, sub].filter(Boolean).join('/')}`
        .replace(/\/+/g, '/')
        .replace(/:[^/]+/g, 'x1');
      seen += 1;
      expect(() =>
        guard.canActivate(ctx(b2b, path, RequestMethod[method])),
      ).toThrow(ForbiddenException);
    }
    expect(seen).toBeGreaterThanOrEqual(4); // create, update, revert, delete
  });
});
