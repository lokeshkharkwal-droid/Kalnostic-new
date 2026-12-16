/**
 * Branch Settings › Registration Settings: the registration switches a Branch
 * Admin owns for their branch. Stored on the branch's `registration_settings` row
 * but changed only from Branch Settings.
 */
export interface RegistrationBranchSettings {
  /**
   * ON: the Create Patient form and the new-patient form in Create Order start
   * with this branch's address filled in. Existing patients are never changed.
   * OFF (default): the address starts empty, as before.
   */
  useBranchAddressForPatient: boolean;
}
