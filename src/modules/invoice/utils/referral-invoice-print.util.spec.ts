import {
  b2bClientLabel,
  buildReferralInvoicePrintContext,
  joinDoctorWithQualifications,
  isReferralTemplateEmpty,
  joinPanelAddress,
  type ReferralInvoicePrintBill,
  type ReferralInvoicePrintInput,
} from './referral-invoice-print.util';
import { renderLatte } from '../../pdf-report-template/services/latte-renderer.util';

const LOCALE = {
  timezone: 'Asia/Kolkata',
  dateFormat: 'DD.MM.YYYY',
  timeFormat: '12h',
};

function bill(
  over: Partial<ReferralInvoicePrintBill> = {},
): ReferralInvoicePrintBill {
  return {
    billId: 'DIG-001',
    // 12:14 UTC = 05:44 PM IST on 01 Oct 2026.
    createdAt: new Date('2026-10-01T12:14:00.000Z'),
    patientName: 'Y Shailaja',
    patientUmId: 'PAT-000123',
    patientMobile: '9000000001',
    b2bClient: 'CREDIT',
    referredByName: 'Amareshwar Bilakanti MD DVL',
    gross: 80,
    discount: 0,
    net: 80,
    paid: 0,
    due: 80,
    tests: [
      {
        name: 'Thyroid Function Test (TFT)',
        code: 'TFT',
        price: 80,
        discount: 0,
      },
    ],
    ...over,
  };
}

function input(
  over: Partial<ReferralInvoicePrintInput> = {},
): ReferralInvoicePrintInput {
  return {
    invoice: {
      invoiceNo: 'INV-0007',
      invoiceDate: new Date('2026-11-03T07:18:18.000Z'),
      invoiceDueDate: new Date('2026-11-30T00:00:00.000Z'),
      notes: null,
      partyName: 'Gandhi Skin Eye Hospital NIRMAL',
      grossAmount: 240,
      tdsAmount: 24,
      netAmount: 216,
      paidInvoice: 100,
      outstandingInvoice: 116,
    },
    panel: {
      addressLine1: 'Main Road',
      addressLine2: null,
      city: 'Nirmal',
      state: 'Telangana',
      pincode: '504106',
    },
    bills: [bill()],
    locale: LOCALE,
    now: new Date('2026-11-03T07:18:00.000Z'),
    logoUrl: '',
    company: {
      name: 'Legit Medical Diagnostics',
      email: 'lab@example.com',
      phone: '9000000000',
    },
    ...over,
  };
}

describe('joinPanelAddress', () => {
  it('joins the non-empty parts with a comma', () => {
    expect(
      joinPanelAddress({
        addressLine1: 'Main Road',
        addressLine2: '  ',
        city: 'Nirmal',
        state: null,
        pincode: '504106',
      }),
    ).toBe('Main Road, Nirmal, 504106');
  });

  it('is blank when the panel is unknown or has no address', () => {
    expect(joinPanelAddress(null)).toBe('');
    expect(
      joinPanelAddress({
        addressLine1: null,
        addressLine2: null,
        city: null,
        state: null,
        pincode: null,
      }),
    ).toBe('');
  });
});

describe('b2bClientLabel', () => {
  it('uses the plain labels Cash, Credit and Wallet', () => {
    expect(b2bClientLabel('CASH')).toBe('Cash');
    expect(b2bClientLabel('CREDIT')).toBe('Credit');
    expect(b2bClientLabel('WALLET')).toBe('Wallet');
  });

  it('is blank when the order has no B2B client type', () => {
    expect(b2bClientLabel(null)).toBe('');
  });
});

describe('joinDoctorWithQualifications', () => {
  it('prints the name as stored then all qualifications separated by a space', () => {
    expect(
      joinDoctorWithQualifications(
        ['Amareshwar', null, 'Bilakanti'],
        ['MD', 'DVL'],
      ),
    ).toBe('Amareshwar Bilakanti MD DVL');
  });

  it('does not add "Dr" and skips empty qualifications', () => {
    expect(
      joinDoctorWithQualifications(['Devidas'], ['', '  ', 'MS', null, 'ENT']),
    ).toBe('Devidas MS ENT');
  });

  it('is blank when there is no doctor name', () => {
    expect(joinDoctorWithQualifications([null, '  '], ['MD'])).toBe('');
  });
});

describe('buildReferralInvoicePrintContext', () => {
  it('fills the header tags (invoice id as is, panel name, formatted date)', () => {
    const { variables } = buildReferralInvoicePrintContext(input());
    expect(variables.invoice_number).toBe('INV-0007');
    expect(variables.invoice_date).toBe('03.11.2026');
    expect(variables.invoice_due_date).toBe('30.11.2026');
    expect(variables.referring_panel).toBe('Gandhi Skin Eye Hospital NIRMAL');
    expect(variables.referring_panel_address).toBe(
      'Main Road, Nirmal, Telangana, 504106',
    );
    expect(variables.invoice_note).toBe('');
  });

  it('prints the invoice note when present', () => {
    const { variables } = buildReferralInvoicePrintContext(
      input({ invoice: { ...input().invoice, notes: 'Pay within 15 days' } }),
    );
    expect(variables.invoice_note).toBe('Pay within 15 days');
  });

  it('prints the print time in the tenant timezone and format', () => {
    const { variables } = buildReferralInvoicePrintContext(input());
    // 07:18 UTC = 12:48 PM IST (the reference PDF footer).
    expect(variables.printed_date_time).toBe('03.11.2026, 12:48 PM');
  });

  it('has no period tags (decided: no From/To)', () => {
    const { variables, latteData } = buildReferralInvoicePrintContext(input());
    expect(variables).not.toHaveProperty('period_from');
    expect(variables).not.toHaveProperty('period_to');
    expect(latteData).not.toHaveProperty('period_from');
  });

  it('Total row tags are the sums of the bill columns, Gross included', () => {
    const { variables } = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({
            billId: 'A',
            gross: 1000,
            discount: 100,
            net: 900,
            paid: 200,
            due: 700,
          }),
          bill({
            billId: 'B',
            gross: 2350,
            discount: 0,
            net: 2350,
            paid: 0,
            due: 2350,
          }),
        ],
      }),
    );
    expect(variables.invoice_gross_amount_formatted).toBe('3,350.00');
    expect(variables.invoice_discount_amount_formatted).toBe('100.00');
    expect(variables.invoice_net_amount_formatted).toBe('3,250.00');
    expect(variables.invoice_paid_amount_formatted).toBe('200.00');
    expect(variables.invoice_balance_amount_formatted).toBe('3,050.00');
    expect(variables.bill_count).toBe(2);
  });

  it("exposes the invoice's own money separately (after TDS, received, outstanding)", () => {
    const { variables } = buildReferralInvoicePrintContext(input());
    expect(variables.invoice_payable_amount_formatted).toBe('216.00');
    expect(variables.invoice_tds_amount_formatted).toBe('24.00');
    expect(variables.invoice_received_amount_formatted).toBe('100.00');
    expect(variables.invoice_outstanding_amount_formatted).toBe('116.00');
  });

  it('sorts the bills oldest first', () => {
    const { latteData } = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({
            billId: 'LATE',
            createdAt: new Date('2026-10-20T10:00:00.000Z'),
          }),
          bill({
            billId: 'EARLY',
            createdAt: new Date('2026-10-02T10:00:00.000Z'),
          }),
          bill({
            billId: 'MID',
            createdAt: new Date('2026-10-10T10:00:00.000Z'),
          }),
        ],
      }),
    );
    const ids = (latteData.bills as Array<{ bill_id: string }>).map(
      (b) => b.bill_id,
    );
    expect(ids).toEqual(['EARLY', 'MID', 'LATE']);
  });

  it('builds each bill row with formatted money, label and patient tags', () => {
    const { latteData } = buildReferralInvoicePrintContext(input());
    const [row] = latteData.bills as Array<Record<string, unknown>>;
    expect(row).toMatchObject({
      bill_id: 'DIG-001',
      bill_date_time: '01.10.2026, 5:44 PM',
      patient_name: 'Y Shailaja',
      patient_um_id: 'PAT-000123',
      patient_mobile: '9000000001',
      referral_type: 'Credit',
      bill_gross_amount_formatted: '80.00',
      bill_discount_amount_formatted: '0.00',
      bill_net_amount_formatted: '80.00',
      bill_paid_amount_formatted: '0.00',
      bill_balance_amount_formatted: '80.00',
      referred_by_name: 'Amareshwar Bilakanti MD DVL',
    });
  });

  it("test rows carry the bill's date and time, code, name and line amounts only", () => {
    const { latteData } = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({
            // An order-level discount: the bill shows it, the tests do not.
            gross: 230,
            discount: 23,
            net: 207,
            tests: [
              { name: 'TFT', code: 'T1', price: 80, discount: 0 },
              { name: 'ASO Titre', code: '', price: 150, discount: 10 },
            ],
          }),
        ],
      }),
    );
    const [row] = latteData.bills as Array<{
      bill_discount_amount_formatted: string;
      tests: Array<Record<string, unknown>>;
    }>;
    expect(row!.bill_discount_amount_formatted).toBe('23.00');
    expect(row!.tests).toEqual([
      {
        test_date_time: '01.10.2026, 5:44 PM',
        test_code: 'T1',
        test_name: 'TFT',
        test_price_formatted: '80.00',
        test_discount_amount_formatted: '0.00',
        test_net_amount_formatted: '80.00',
      },
      {
        test_date_time: '01.10.2026, 5:44 PM',
        test_code: '',
        test_name: 'ASO Titre',
        test_price_formatted: '150.00',
        test_discount_amount_formatted: '10.00',
        test_net_amount_formatted: '140.00',
      },
    ]);
  });

  it('prints blank for a bill with no doctor and no B2B client type', () => {
    const { latteData } = buildReferralInvoicePrintContext(
      input({ bills: [bill({ referredByName: '', b2bClient: null })] }),
    );
    const [row] = latteData.bills as Array<Record<string, unknown>>;
    expect(row!.referred_by_name).toBe('');
    expect(row!.referral_type).toBe('');
  });

  it('gives the flat engine the bill rows without their tests', () => {
    const { sections } = buildReferralInvoicePrintContext(input());
    expect(sections.bills).toHaveLength(1);
    expect(sections.bills![0]).not.toHaveProperty('tests');
    expect(sections.bills![0]).toHaveProperty('bill_id', 'DIG-001');
  });

  it('puts the logo in both engines when the business has one, nothing otherwise', () => {
    const none = buildReferralInvoicePrintContext(input());
    expect(none.images).toEqual({});
    expect(none.variables.shop_logo).toBe('');

    const withLogo = buildReferralInvoicePrintContext(
      input({ logoUrl: 'https://cdn.example/logo.png' }),
    );
    expect(withLogo.images).toEqual({
      shop_logo: 'https://cdn.example/logo.png',
    });
    expect(withLogo.latteData.shop_logo).toBe('https://cdn.example/logo.png');
  });

  it('exposes the business name, email and phone as company tags (blank stays blank)', () => {
    const full = buildReferralInvoicePrintContext(input());
    expect(full.variables.company_name).toBe('Legit Medical Diagnostics');
    expect(full.variables.company_email).toBe('lab@example.com');
    expect(full.latteData.company_phone).toBe('9000000000');

    const blank = buildReferralInvoicePrintContext(
      input({ company: { name: 'Acme Lab', email: '', phone: '' } }),
    );
    expect(blank.variables.company_name).toBe('Acme Lab');
    expect(blank.variables.company_email).toBe('');
    expect(blank.variables.company_phone).toBe('');
  });

  it('handles an invoice with no bills (all totals 0.00)', () => {
    const { variables, latteData } = buildReferralInvoicePrintContext(
      input({ bills: [] }),
    );
    expect(variables.invoice_gross_amount_formatted).toBe('0.00');
    expect(variables.bill_count).toBe(0);
    expect(latteData.bills).toEqual([]);
  });
});

describe('referral invoice Latte template contract', () => {
  it('renders header tags, the bill loop and the nested test loop from latteData', () => {
    const { latteData } = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({
            billId: 'DIG-001',
            tests: [
              { name: 'TFT', code: 'T1', price: 80, discount: 0 },
              { name: 'ASO Titre', code: '', price: 150, discount: 10 },
            ],
          }),
          bill({ billId: 'DIG-002', tests: [] }),
        ],
      }),
    );
    const template = [
      '<h1>Organization Report for {$referring_panel}</h1>',
      '<p>{$invoice_number}|{$invoice_gross_amount_formatted}</p>',
      '{foreach $bills as $bill}',
      '<div class="b">{$bill->bill_id}:{$bill->patient_name}',
      '{foreach $bill->tests as $t}',
      '<i>{$t->test_name}={$t->test_net_amount_formatted}</i>',
      '{/foreach}',
      '</div>',
      '{/foreach}',
      '<footer>{PAGENO}/{nb}</footer>',
    ].join('');
    const html = renderLatte(template, latteData);

    // Rendered (not the raw-source fallback), with real values in place.
    expect(html).not.toContain('{foreach');
    expect(html).not.toContain('{$');
    expect(html).toContain('Organization Report for ');
    expect(html).toContain(String(latteData.invoice_number));
    expect(html).toContain('DIG-001:');
    expect(html).toContain('DIG-002:');
    expect(html).toContain('<i>TFT=80.00</i>');
    expect(html).toContain('<i>ASO Titre=140.00</i>');
    // Two bills -> two blocks; the 2nd bill has no tests so no extra <i>.
    expect(html.match(/class="b"/g)).toHaveLength(2);
    expect(html.match(/<i>/g)).toHaveLength(2);
    expect(html).toContain('pageNumber');
    expect(html).toContain('totalPages');
  });
});

describe('isReferralTemplateEmpty', () => {
  it('is empty when header, body and footer are all missing or blank', () => {
    expect(isReferralTemplateEmpty(null)).toBe(true);
    expect(isReferralTemplateEmpty({})).toBe(true);
    expect(
      isReferralTemplateEmpty({
        header_html: ' ',
        body_html: '',
        footer_html: '\n',
      }),
    ).toBe(true);
    expect(isReferralTemplateEmpty({ body_html: 42 })).toBe(true);
  });

  it('is not empty when any of the three has content', () => {
    expect(isReferralTemplateEmpty({ body_html: '<p>x</p>' })).toBe(false);
    expect(isReferralTemplateEmpty({ header_html: 'H' })).toBe(false);
    expect(isReferralTemplateEmpty({ footer_html: 'F' })).toBe(false);
  });
});

describe('buildReferralInvoicePrintContext - bad data does not break the print', () => {
  it('survives an unknown timezone (prints the UTC time instead of throwing)', () => {
    const out = buildReferralInvoicePrintContext(
      input({ locale: { ...LOCALE, timezone: 'Mars/Phobos' } }),
    );
    expect(out.variables.invoice_date).toBeTruthy();
  });

  it('prints a blank date for an invalid Date instead of throwing', () => {
    const out = buildReferralInvoicePrintContext(
      input({ bills: [bill({ createdAt: new Date('nope') })] }),
    );
    const rows = out.sections.bills as Array<{ bill_date_time: string }>;
    expect(rows[0]!.bill_date_time).toBe('');
    const tests = (
      out.latteData.bills as Array<{ tests: Array<{ test_date_time: string }> }>
    )[0]!.tests;
    expect(tests[0]!.test_date_time).toBe('');
  });

  it('a NaN amount on one bill does not zero the Total row', () => {
    const out = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({ billId: 'A', gross: 100, net: 100, due: 100 }),
          bill({
            billId: 'B',
            gross: Number.NaN,
            net: Number.NaN,
            due: Number.NaN,
          }),
        ],
      }),
    );
    expect(out.variables.invoice_gross_amount_formatted).toBe('100.00');
    expect(out.variables.invoice_net_amount_formatted).toBe('100.00');
    expect(out.variables.invoice_balance_amount_formatted).toBe('100.00');
  });

  it('a test discount larger than its price prints a 0.00 net, never negative', () => {
    const out = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({
            tests: [{ name: 'T', code: 'T', price: 50, discount: 80 }],
          }),
        ],
      }),
    );
    const tests = (
      out.latteData.bills as Array<{
        tests: Array<{ test_net_amount_formatted: string }>;
      }>
    )[0]!.tests;
    expect(tests[0]!.test_net_amount_formatted).toBe('0.00');
  });

  it('bills with the same time sort in natural order (DIG-2 before DIG-10)', () => {
    const out = buildReferralInvoicePrintContext(
      input({
        bills: [bill({ billId: 'DIG-10' }), bill({ billId: 'DIG-2' })],
      }),
    );
    const ids = (out.sections.bills as Array<{ bill_id: string }>).map(
      (r) => r.bill_id,
    );
    expect(ids).toEqual(['DIG-2', 'DIG-10']);
  });

  it('a bill with an invalid date sorts after the dated ones', () => {
    const out = buildReferralInvoicePrintContext(
      input({
        bills: [
          bill({ billId: 'BAD', createdAt: new Date('nope') }),
          bill({ billId: 'OK' }),
        ],
      }),
    );
    const ids = (out.sections.bills as Array<{ bill_id: string }>).map(
      (r) => r.bill_id,
    );
    expect(ids).toEqual(['OK', 'BAD']);
  });
});

describe('buildReferralInvoicePrintContext - round off', () => {
  /** An invoice whose own (whole-rupee) amounts are the given ones. */
  const withInvoice = (
    gross: number,
    tds: number,
    bills: ReferralInvoicePrintBill[],
  ) => {
    const base = input();
    return buildReferralInvoicePrintContext({
      ...base,
      invoice: {
        ...base.invoice,
        grossAmount: gross,
        tdsAmount: tds,
        netAmount: gross - tds,
      },
      bills,
    });
  };

  it('is the difference between the whole-rupee invoice amount and the paise in the bills', () => {
    const out = withInvoice(285, 0, [
      bill({ gross: 300, net: 284.5, due: 284.5 }),
    ]);
    expect(out.variables.invoice_balance_amount_formatted).toBe('284.50');
    expect(out.variables.invoice_round_off_formatted).toBe('0.50');
    expect(out.variables.invoice_payable_amount_formatted).toBe('285.00');
  });

  it('is negative when the invoice rounds down', () => {
    const out = withInvoice(284, 0, [bill({ due: 284.4, net: 284.4 })]);
    expect(out.variables.invoice_round_off_formatted).toBe('-0.40');
  });

  it('is 0.00 for whole-rupee bills, and sums across many bills', () => {
    const whole = withInvoice(80, 0, [bill({ due: 80 })]);
    expect(whole.variables.invoice_round_off_formatted).toBe('0.00');
    const many = withInvoice(
      2,
      0,
      Array.from({ length: 3 }, (_, i) =>
        bill({ billId: `B${i}`, due: 0.5, net: 0.5 }),
      ),
    );
    // Three bills of 0.50 add up to 1.50; the invoice says 2.
    expect(many.variables.invoice_round_off_formatted).toBe('0.50');
  });

  it('flags TDS only when there is some, and keeps payable after TDS', () => {
    const none = withInvoice(285, 0, [bill({ due: 284.5 })]);
    expect(none.variables.invoice_has_tds).toBe(false);
    const some = withInvoice(285, 29, [bill({ due: 284.5 })]);
    expect(some.variables.invoice_has_tds).toBe(true);
    expect(some.variables.invoice_tds_amount_formatted).toBe('29.00');
    expect(some.variables.invoice_payable_amount_formatted).toBe('256.00');
  });

  it('is available to the Latte engine too', () => {
    const out = withInvoice(285, 0, [bill({ due: 284.5 })]);
    expect(out.latteData.invoice_round_off_formatted).toBe('0.50');
    expect(out.latteData.invoice_has_tds).toBe(false);
  });
});
