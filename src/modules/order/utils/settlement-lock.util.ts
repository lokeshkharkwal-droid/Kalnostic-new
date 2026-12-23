import { Prisma, SettlementPartyType, SettlementStatus } from '@prisma/client';

/**
 * The four referral fields of an order. Each one is the party a settlement of the matching
 * {@link SettlementPartyType} is paid to (the settlement reads its party from this field).
 */
export type ReferralField =
  | 'referralPanelId'
  | 'referredByDoctorId'
  | 'internalReferralId'
  | 'externalReferralId';

/** The settlement party type that takes its party from each order referral field. */
export const SETTLEMENT_PARTY_OF_FIELD: Record<
  ReferralField,
  SettlementPartyType
> = {
  referralPanelId: SettlementPartyType.B2B,
  referredByDoctorId: SettlementPartyType.REFERRED_BY,
  internalReferralId: SettlementPartyType.INTERNAL_REFERRAL_USER,
  externalReferralId: SettlementPartyType.EXTERNAL_REFERRAL_USER,
};

/** Wording of each field in the refusal message. */
export const REFERRAL_FIELD_LABEL: Record<ReferralField, string> = {
  referralPanelId: 'referral panel',
  referredByDoctorId: 'referred-by doctor',
  internalReferralId: 'internal referral',
  externalReferralId: 'external referral',
};

/**
 * Which referral fields a patch really CHANGES. A field the patch does not mention
 * (`undefined`) is untouched; `null` is a real value ("remove it"); saving the value the
 * order already has is not a change.
 * @param dto the incoming patch
 * @param current the order as stored
 * @returns the changed fields, in a fixed order
 */
export function changedReferralFields(
  dto: Partial<Record<ReferralField, string | null | undefined>>,
  current: Record<ReferralField, string | null>,
): ReferralField[] {
  const fields = Object.keys(SETTLEMENT_PARTY_OF_FIELD) as ReferralField[];
  return fields.filter((f) => dto[f] !== undefined && dto[f] !== current[f]);
}

/**
 * The settlements that currently hold money of an order: a pending, approved,
 * partially settled or settled settlement that reserved one of the order's payments.
 * A rejected settlement releases its payments, so it does not count. While one exists,
 * the referral field the settlement was made for must not change: the payout goes to the
 * party saved on the settlement, although the order no longer names that party.
 * @param client the Prisma client or an open transaction
 * @param tenantId tenant scope
 * @param orderId the order
 * @param partyType only settlements made for this party type (the changed field's); omit
 *   it to count every settlement of the order (used by Sync price)
 * @returns the distinct settlement ids (empty = nothing holds the order's payments)
 */
export async function settlementsHoldingOrderPayments(
  client: Pick<Prisma.TransactionClient, 'settlementSourcePayment'>,
  tenantId: string,
  orderId: string,
  partyType?: SettlementPartyType,
): Promise<string[]> {
  const rows = await client.settlementSourcePayment.findMany({
    where: {
      tenantId,
      deletedAt: null,
      payment: { orderId, deletedAt: null },
      settlement: {
        deletedAt: null,
        status: { not: SettlementStatus.REJECTED },
        ...(partyType ? { partyType } : {}),
      },
    },
    select: { settlementId: true },
  });
  return [...new Set(rows.map((r) => r.settlementId))];
}
