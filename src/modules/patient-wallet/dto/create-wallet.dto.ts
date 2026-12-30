import { IsUUID } from 'class-validator';

/**
 * Body for `POST /patient-wallets` — register a prepaid wallet for a patient.
 * Only the patient is supplied; the tenant and branch come from the JWT context
 * (never the body), and the wallet opens with a zero balance.
 */
export class CreateWalletDto {
  /** The patient to open a wallet for (must belong to the caller's tenant). */
  @IsUUID()
  patientId: string;
}
