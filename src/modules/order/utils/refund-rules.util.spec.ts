import { patientOwedForRefund } from './refund-rules.util';

describe('patientOwedForRefund', () => {
  it('a normal order: the patient owes the net, so only an overpayment is refundable', () => {
    expect(
      patientOwedForRefund({
        cancelled: false,
        creditPanelPayer: false,
        net: 3850,
      }),
    ).toBe(3850);
  });

  it('a cancelled order owes nothing', () => {
    expect(
      patientOwedForRefund({
        cancelled: true,
        creditPanelPayer: false,
        net: 3850,
      }),
    ).toBe(0);
  });

  it('a Credit panel order: the panel owes the amount, so what the patient paid is refundable', () => {
    // net 3850, paid 1000 -> refundable = max(0, 1000 - 0) = 1000 (instead of 0)
    expect(
      patientOwedForRefund({
        cancelled: false,
        creditPanelPayer: true,
        net: 3850,
      }),
    ).toBe(0);
  });
});
