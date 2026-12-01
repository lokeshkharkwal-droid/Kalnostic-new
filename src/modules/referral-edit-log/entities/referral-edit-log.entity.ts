/** The user who saved an edit (resolved from `persons`). */
export interface ReferralEditLogActor {
  id: string;
  /** "First Middle Last"; null when the person no longer resolves. */
  name: string | null;
}

/** One row of a referral's Edit History Log, as returned by the API. */
export interface ReferralEditLogEntry {
  id: string;
  /** Per-record sequential version (V1 = first saved edit). */
  versionNo: number;
  /** When the edit was saved (UTC). */
  changedAt: Date;
  /** Who saved it; null when no actor was recorded. */
  changedBy: ReferralEditLogActor | null;
  /** Stable keys of the edited fields (the frontend maps them to labels). */
  changedFields: string[];
}
