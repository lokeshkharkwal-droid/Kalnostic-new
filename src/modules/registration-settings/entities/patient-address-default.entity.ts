/**
 * The active branch's address in the patient's own field names, as a NEW patient
 * form should start with it. Every part is trimmed; a blank part is null.
 * The branch has no address line 2 or area, so those are never part of it.
 */
export interface PatientAddressFromBranch {
  /** From the branch's `address_line`. */
  addressLine1: string | null;
  country: string | null;
  state: string | null;
  city: string | null;
  pincode: string | null;
}

/**
 * `GET /registration-settings/patient-address-default`: whether new patients of the
 * active branch start with the branch's address ("Use Branch Address for Patient",
 * Branch Settings › Registration Settings), and that address.
 */
export interface PatientAddressDefault {
  /** The branch's switch. False when the caller has no active branch. */
  enabled: boolean;
  /**
   * The branch's address, only when `enabled`. Null when the switch is off or the
   * branch has no address at all, so the form keeps its normal empty address.
   */
  address: PatientAddressFromBranch | null;
}
