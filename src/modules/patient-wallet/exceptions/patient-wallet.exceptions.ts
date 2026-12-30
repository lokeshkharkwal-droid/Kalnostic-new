import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/** 404 — wallet not found within the tenant (or soft-deleted). */
export class WalletNotFoundException extends KaltrosException {
  constructor(context: Record<string, unknown>) {
    super(
      'PATIENT_WALLET_NOT_FOUND',
      'Wallet not found for the selected patient',
      context,
      HttpStatus.NOT_FOUND,
    );
  }
}

/** 409 — the patient already has an active wallet in this tenant. */
export class WalletAlreadyExistsException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_WALLET_ALREADY_EXISTS',
      'This patient already has a wallet',
      { patientId },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — the requested debit exceeds the available balance. */
export class InsufficientWalletBalanceException extends KaltrosException {
  constructor(balance: number, attempted: number) {
    super(
      'PATIENT_WALLET_INSUFFICIENT_BALANCE',
      `Insufficient wallet balance. Available ₹${balance.toFixed(2)}, requested ₹${attempted.toFixed(2)}`,
      { balance, attempted },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/** 409 — the wallet is inactive, so it cannot take funds or payments. */
export class WalletInactiveException extends KaltrosException {
  constructor(id: string) {
    super(
      'PATIENT_WALLET_INACTIVE',
      'This wallet is inactive',
      { id },
      HttpStatus.CONFLICT,
    );
  }
}

/** 422 — the selected patient is not in the caller's tenant. */
export class WalletPatientNotFoundException extends KaltrosException {
  constructor(patientId: string) {
    super(
      'PATIENT_WALLET_PATIENT_NOT_FOUND',
      'Patient not found',
      { patientId },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
