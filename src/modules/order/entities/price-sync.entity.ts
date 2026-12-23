import type {
  DeleteBlockReason,
  SyncLineKind,
  SyncLineStatus,
} from '../utils/price-sync.util';

/** Order money at one moment, in the payment ledger's unit (rupees). */
export interface PriceSyncTotals {
  gross: number;
  discount: number;
  net: number;
  payable: number;
  /** Still to be paid (never below 0). */
  balance: number;
}

/** One order line in the Sync price dialog. */
export interface PriceSyncLine {
  orderItemId: string;
  kind: SyncLineKind;
  name: string;
  code: string | null;
  status: SyncLineStatus;
  /** The price stored on the line now. */
  oldPrice: number;
  /** The new list's price (REPRICED only); null otherwise. */
  newPrice: number | null;
  oldDiscount: number;
  /** The line's discount after the sync (re-computed, kept or cleared). */
  newDiscount: number;
  /** OFF_LIST only: whether Delete may be chosen. */
  canDelete: boolean | null;
  deleteBlockReason: DeleteBlockReason | null;
  /** Tooltip text for a disabled Delete, e.g. "Report approved, cannot be removed." */
  deleteBlockMessage: string | null;
  /** The choice this dry run assumed for an OFF_LIST line (CONTINUE when none was sent). */
  decision: 'CONTINUE' | 'DELETE' | null;
  /** The line's discount is a manual one the user can keep or clear. */
  hasManualDiscount: boolean;
}

/** A notice the dialog shows (it never blocks Apply). */
export interface PriceSyncWarning {
  code: 'PREPAID_PANEL' | 'PATIENT_PAID_ON_CREDIT_PANEL';
  message: string;
}

/** Something that stops Apply (the dialog disables the button and says why). */
export interface PriceSyncBlocker {
  code: string;
  message: string;
}

/** Result of `POST /orders/:id/price-sync/preview`. */
export interface PriceSyncPreview {
  orderId: string;
  orderCode: string;
  /** False for an order Sync does not apply to (draft, quote, cancelled ...). */
  applicable: boolean;
  /** True when every priced line is already reconciled with the order's list. */
  pricesSynced: boolean;
  /**
   * A fingerprint of what this preview is based on (the order's referral context, the lists it resolves to, every line's price and
   * discount, and the order discount). The client sends it back as `expectedContextKey` on Apply; if the order changed in between,
   * Apply is refused (409 `ORDER_PRICE_SYNC_STALE`) instead of saving something other than what the user was shown.
   */
  contextKey: string;
  /** The lists the order's referral context resolves to now. */
  targetLists: {
    testListId: string | null;
    panelListId: string | null;
    testListName: string | null;
    panelListName: string | null;
  };
  lines: PriceSyncLine[];
  /** How many lines are off-list (need a Delete / Continue choice). */
  offListCount: number;
  orderDiscount: {
    oldAmount: number;
    newAmount: number;
    /** A manual order discount the user can keep or clear. */
    isManual: boolean;
  };
  /** The payer the order will have after the change. */
  payer: {
    type: 'CASH' | 'CREDIT' | 'PREPAID' | null;
    /** What the patient has paid so far (payments minus refunds). */
    patientPaid: number;
  };
  totals: { current: PriceSyncTotals; afterSync: PriceSyncTotals };
  warnings: PriceSyncWarning[];
  blockers: PriceSyncBlocker[];
}
