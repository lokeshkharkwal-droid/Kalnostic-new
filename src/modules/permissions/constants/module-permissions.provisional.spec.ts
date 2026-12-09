import {
  PERMISSION_KEYS,
  derivedDefaultAllowed,
  modulePermissionKeys,
} from './module-permissions.constant';

/**
 * CR-04 Provisional Report: two permissions under Laboratory > Reporting. "Access to provisional" opens the
 * Provisional tab (like every `access_to_*` key). "Release provisional report" starts ON only for people who
 * already hold both "Access to validation pending" and "Access to result done" (decision B7); an explicit
 * allow or deny always wins over that default.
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

    it('is ON when both dependencies are allowed', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(
            PERMISSION_KEYS.LAB_ACCESS_VALIDATION_PENDING,
            PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE,
          ),
          true,
        ),
      ).toBe(true);
    });

    it('is OFF when "Access to result done" is missing', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(PERMISSION_KEYS.LAB_ACCESS_VALIDATION_PENDING),
          true,
        ),
      ).toBe(false);
    });

    it('is OFF when "Access to validation pending" is missing', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE),
          true,
        ),
      ).toBe(false);
    });

    it('never WIDENS a baseline: a role whose baseline lacks the key stays without it, even holding both dependencies (B2B)', () => {
      expect(
        derivedDefaultAllowed(
          key,
          holding(
            PERMISSION_KEYS.LAB_ACCESS_VALIDATION_PENDING,
            PERMISSION_KEYS.LAB_ACCESS_RESULT_DONE,
          ),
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
