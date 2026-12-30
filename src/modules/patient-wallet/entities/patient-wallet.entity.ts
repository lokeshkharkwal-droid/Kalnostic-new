import {
  PatientWallet,
  PatientWalletTransaction,
  Prisma,
} from '@prisma/client';

/** The patient fields surfaced alongside a wallet row (list + detail). */
const WALLET_PATIENT_SELECT = {
  id: true,
  firstName: true,
  middleName: true,
  lastName: true,
  mobile: true,
  email: true,
  umId: true,
} satisfies Prisma.PatientSelect;

/** A wallet row loaded with its patient's identity fields. */
export type PatientWalletWithPatient = PatientWallet & {
  patient: Prisma.PatientGetPayload<{ select: typeof WALLET_PATIENT_SELECT }>;
};

/** `include` to load a wallet's patient identity in one query. */
export const WALLET_PATIENT_INCLUDE = {
  patient: { select: WALLET_PATIENT_SELECT },
} satisfies Prisma.PatientWalletInclude;

/** Response shape for a wallet — `balance` as a plain `number` (rupees). */
export interface PatientWalletEntity {
  id: string;
  tenantId: string;
  branchId: string | null;
  patientId: string;
  patientName: string;
  patientMobile: string | null;
  patientUmId: string | null;
  balance: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Response shape for a ledger entry — money fields as plain `number`. */
export interface PatientWalletTransactionEntity {
  id: string;
  walletId: string;
  type: PatientWalletTransaction['type'];
  amount: number;
  balance: number;
  orderId: string | null;
  paymentDetailsId: string | null;
  reference: string | null;
  comment: string | null;
  createdBy: string | null;
  createdAt: Date;
}

/** Compose a patient's display name from its parts. */
function patientName(p: {
  firstName: string;
  middleName: string | null;
  lastName: string | null;
}): string {
  return [p.firstName, p.middleName, p.lastName]
    .filter((v): v is string => !!v && v.trim() !== '')
    .join(' ');
}

/**
 * Map a Prisma wallet row (with its patient) to the response entity, coercing the
 * `Decimal` balance to a plain `number` so downstream arithmetic never touches a
 * raw `Prisma.Decimal` (its `+` string-concatenates).
 */
export function mapWallet(row: PatientWalletWithPatient): PatientWalletEntity {
  return {
    id: row.id,
    tenantId: row.tenantId,
    branchId: row.branchId,
    patientId: row.patientId,
    patientName: patientName(row.patient),
    patientMobile: row.patient.mobile,
    patientUmId: row.patient.umId,
    balance: row.balance.toNumber(),
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Map a Prisma ledger row to the response entity (Decimals → numbers). */
export function mapWalletTransaction(
  row: PatientWalletTransaction,
): PatientWalletTransactionEntity {
  return {
    id: row.id,
    walletId: row.walletId,
    type: row.type,
    amount: row.amount.toNumber(),
    balance: row.balance.toNumber(),
    orderId: row.orderId,
    paymentDetailsId: row.paymentDetailsId,
    reference: row.reference,
    comment: row.comment,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}
