import {
  PATIENT_DUE_ORDER_SCOPE,
  ledgerDue,
  patientDueScopeSql,
} from './patient-dues-scope.util';

/**
 * The one definition of "an order that counts as the patient's own previous due": not a panel's order, not an order on an
 * active invoice. The dues total, the dues screen and the booking of cleared dues all use it.
 */
describe('PATIENT_DUE_ORDER_SCOPE', () => {
  it('leaves out every order that has a referral panel (any panel type)', () => {
    expect(PATIENT_DUE_ORDER_SCOPE.referralPanelId).toBeNull();
  });

  it('leaves out an order with an ACTIVE invoice link to a NON-deleted invoice, and nothing else', () => {
    expect(PATIENT_DUE_ORDER_SCOPE.invoiceLinks).toEqual({
      none: { deletedAt: null, invoice: { deletedAt: null } },
    });
  });

  it('adds no other condition (status, branch and patient are decided by the caller)', () => {
    expect(Object.keys(PATIENT_DUE_ORDER_SCOPE).sort()).toEqual([
      'invoiceLinks',
      'referralPanelId',
    ]);
  });
});

describe('patientDueScopeSql', () => {
  const frag = patientDueScopeSql('tenant-1');

  it('is the same rule in raw SQL: no panel, no active invoice link on a live invoice', () => {
    expect(frag.sql).toContain('o.referral_panel_id IS NULL');
    expect(frag.sql).toContain('NOT EXISTS');
    expect(frag.sql).toContain('invoice_source_orders l');
    expect(frag.sql).toContain('JOIN invoices i ON i.id = l.invoice_id');
    expect(frag.sql).toContain('l.order_id = o.id');
    expect(frag.sql).toContain('l.deleted_at IS NULL');
    expect(frag.sql).toContain('i.deleted_at IS NULL');
  });

  it('passes the tenant as a bound parameter (never concatenated into the text)', () => {
    expect(frag.values).toEqual(['tenant-1']);
    expect(frag.sql).not.toContain('tenant-1');
    expect(frag.sql).toContain('l.tenant_id = ?');
  });

  it('starts with AND so it can follow the other conditions of the locking query', () => {
    expect(frag.sql.trimStart().startsWith('AND ')).toBe(true);
  });
});

describe('ledgerDue (what an order still owes, from its payment rows)', () => {
  const row = (o: Record<string, number>) => ({
    netAmount: 0,
    paidAmount: 0,
    refundAmount: 0,
    refundCharge: 0,
    ...o,
  });

  it('is net minus paid when nothing was refunded', () => {
    expect(ledgerDue([row({ netAmount: 1000, paidAmount: 400 })])).toBe(600);
  });

  it('adds a refunded payment back: paid 500, refunded 500 owes the whole 1,000', () => {
    expect(
      ledgerDue([
        row({ netAmount: 1000, paidAmount: 500 }),
        row({ refundAmount: 500 }),
      ]),
    ).toBe(1000);
  });

  it('adds back a partial refund and a retained refund charge', () => {
    expect(
      ledgerDue([
        row({ netAmount: 1000, paidAmount: 500 }),
        row({ refundAmount: 100, refundCharge: 50 }),
      ]),
    ).toBe(650);
  });

  it('an overpayment that was returned owes nothing', () => {
    expect(
      ledgerDue([
        row({ netAmount: 1000, paidAmount: 1200 }),
        row({ refundAmount: 200 }),
      ]),
    ).toBe(0);
  });

  it('never goes below 0 (an overpaid order does not offset anything)', () => {
    expect(ledgerDue([row({ netAmount: 500, paidAmount: 900 })])).toBe(0);
  });

  it('a refund larger than the payment cannot create a negative payment', () => {
    expect(
      ledgerDue([
        row({ netAmount: 1000, paidAmount: 100 }),
        row({ refundAmount: 400 }),
      ]),
    ).toBe(1000);
  });

  it('adds the payments of several rows (snapshot row + a later payment)', () => {
    expect(
      ledgerDue([
        row({ netAmount: 300, paidAmount: 0 }),
        row({ paidAmount: 100 }),
      ]),
    ).toBe(200);
  });

  it('copes with paise, with Prisma-style decimals as strings, and with missing refund fields', () => {
    expect(
      ledgerDue([
        { netAmount: '1000.50', paidAmount: '400.25' },
        { netAmount: 0, paidAmount: 0, refundAmount: '100.10' },
      ]),
    ).toBe(700.35);
  });

  it('an order with no rows owes nothing', () => {
    expect(ledgerDue([])).toBe(0);
  });
});
