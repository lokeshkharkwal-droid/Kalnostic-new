import {
  PERMISSION_KEYS,
  derivedDefaultAllowed,
  modulePermissionKeys,
} from './module-permissions.constant';

/**
 * CR-04 Provisional Report: two permissions under Laboratory > Reporting. "Access to provisional" opens the
 * Provisional tab (like every `access_to_*` key). "Release provisional report" starts ON only for people who
 * already hold "Access to result done" (CR-04 v4.0: release is from Result Done only; "Access to validation pending"
 * no longer matters); an explicit allow or deny always wins over that default.
 */
describe('Provisional Report permissions', () => {
  it('have the keys the frontend uses, under Laboratory > Reporting', () => {
    expect(PERMISSION_KEYS.LAB_ACCESS_PROVISIONAL).toBe(
      'lab_operations:reporting__access_to_provisional',
    );
    expect(PERMISSION_KEYS.LAB_RELEASE_PROVISIONAL).toBe(
      'lab_operations:reporting__release_provisional_report',
    );
    const keys = modulePermissionKeys('lab_operations');
    expect(keys).toContain(PERMISSION_KEYS.LAB_ACCESS_PROVISIONAL);
    expect(keys).toContain(PERMISSION_KEYS.LAB_RELEASE_PROVISIONAL);
  });

  describe('derivedDefaultAllowed for "Release provisional report"', () => {
    const key = PERMISSION_KEYS.LAB_RELEASE_PROVISIONAL;
    const holding =
      (...held: string[]) =>
      (k: string) =>
        held.includes(k);

    it('is ON when "Access to result done" is allowed', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE),
          true,
        ),
      ).toBe(true);
    });

    it('is OFF when "Access to result done" is missing, even with "Access to validation pending"', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(PERMISSION_KEYS.LAB_ACCESS_VALIDATION_PENDING),
          true,
        ),
      ).toBe(false);
    });

    it('does not need "Access to validation pending" any more', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE),
          true,
        ),
      ).toBe(true);
    });

    it('never WIDENS a baseline: a role whose baseline lacks the key stays without it, even holding the dependency (B2B)', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE),
          false,
        ),
      ).toBe(false);
    });

    it('is undefined for any other key (they use the module baseline)', () => {
      expect(
        derivedDefaultAllowed(
          PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE,
          () => true,
          true,
        ),
      ).toBeUndefined();
    });
  });
});
