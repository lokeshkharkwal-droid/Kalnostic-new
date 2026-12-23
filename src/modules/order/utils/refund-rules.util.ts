/**
 * How much of an order's total the PATIENT still owes, for the "Refund Without
 * Cancellation" cap (`refundable = effective paid - owed`).
 *
 * - A normal order: the patient owes the order's net, so only an overpayment beyond it is
 *   refundable.
 * - A cancelled order owes nothing: its whole retained amount is refundable.
 * - An order whose payer is a CREDIT (postpaid) panel: the panel owes the order amount,
 *   not the patient, so whatever the patient paid is refundable. The payment ledger does
 *   not record who paid, so the user chooses the amount and it is capped at the order's
 *   effective paid amount. After the refund the panel's receivable (net - paid) is the
 *   full order amount again.
 * @param input.cancelled the order is cancelled
 * @param input.creditPanelPayer the order's referral panel is a Credit (postpaid) panel
 * @param input.net the order's net amount (sum of the ledger's net)
 */
export function patientOwedForRefund(input: {
  cancelled: boolean;
  creditPanelPayer: boolean;
  net: number;
}): number {
  return input.cancelled || input.creditPanelPayer ? 0 : input.net;
}
