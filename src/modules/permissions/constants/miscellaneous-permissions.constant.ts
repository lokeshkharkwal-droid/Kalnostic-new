import type { ResolvedBranchPermission } from '../../users/users.service';

/**
 * The "Miscellaneous" section of the permission pop-ups (Business Admin › Default
 * Role Permission and Branch Admin › Module Permissions).
 *
 * It is stored next to the other permission overrides but is deliberately kept out
 * of `SYSTEM_MODULES` and `PERMISSION_SPEC`: those feed the module dropdowns, branch
 * module enablement, menus and `GET /users/manage/me/permissions`. These six items
 * are only shown and saved; nothing reads them yet.
 */
export const MISCELLANEOUS_MODULE_KEY = 'miscellaneous';

const MISCELLANEOUS_LABEL = 'Miscellaneous';

/** How a Miscellaneous item is edited: a 0–100 number, Yes / No, or an "Allowed" chip. */
export type MiscellaneousControl = 'percent' | 'yes_no' | 'chip';

export interface MiscellaneousPermission {
  permissionKey: string;
  label: string;
  control: MiscellaneousControl;
}

/** The six items, in display order. */
export const MISCELLANEOUS_PERMISSIONS: readonly MiscellaneousPermission[] = [
  {
    permissionKey: 'miscellaneous:discount_allowed',
    label: 'Discount allowed (%)',
    control: 'percent',
  },
  {
    permissionKey: 'miscellaneous:override_minimum_percent_of_net_amount',
    label: 'Override Minimum % of Net Amount to Proceed',
    control: 'yes_no',
  },
  {
    permissionKey: 'miscellaneous:access_to_print_restricted_reports',
    label: 'Access to Print Restricted Reports',
    control: 'chip',
  },
  {
    permissionKey: 'miscellaneous:override_test_price_at_create_order',
    label: 'Override test price at Create Order',
    control: 'chip',
  },
  {
    permissionKey: 'miscellaneous:override_emergency_prices',
    label: 'Override Emergency Prices',
    control: 'chip',
  },
  {
    permissionKey: 'miscellaneous:override_maximum_discount',
    label: 'Override Maximum Discount',
    control: 'chip',
  },
];

const CONTROL_BY_KEY = new Map(
  MISCELLANEOUS_PERMISSIONS.map((p) => [p.permissionKey, p.control]),
);

/** Whether a key is one of the six Miscellaneous items. */
export function isMiscellaneousPermissionKey(permissionKey: string): boolean {
  return CONTROL_BY_KEY.has(permissionKey);
}

/**
 * The number to store for a permission item: only "Discount allowed (%)" keeps one,
 * so a stray `value` on any yes/no permission is never written.
 */
export function permissionNumberValue(item: {
  permissionKey: string;
  value?: number;
}): number | null {
  return CONTROL_BY_KEY.get(item.permissionKey) === 'percent'
    ? (item.value ?? null)
    : null;
}

/** The part of a stored override row the resolver needs. */
export interface StoredPermissionOverride {
  permissionKey: string;
  allowed: boolean;
  numberValue: number | null;
}

/**
 * Resolve the six items for one permission pop-up. An item nobody has set is off, and
 * "Discount allowed (%)" is `null` ("not set", which is not the same as 0).
 *
 * `baseline` / `baselineValue` are what applies when `own` has no row, i.e. the
 * inherited value. For a user that is the role's value at the branch, so a user-level
 * "No" over a role-level "Yes" is a real deviation and gets saved.
 *
 * @param own the overrides being edited (the role's, or the user's)
 * @param inherited the overrides underneath them (the role's, when editing a user)
 */
export function resolveMiscellaneousPermissions(
  own: readonly StoredPermissionOverride[],
  inherited: readonly StoredPermissionOverride[] = [],
): ResolvedBranchPermission[] {
  const ownByKey = new Map(own.map((o) => [o.permissionKey, o]));
  const inheritedByKey = new Map(inherited.map((o) => [o.permissionKey, o]));

  return MISCELLANEOUS_PERMISSIONS.map((p) => {
    const ownRow = ownByKey.get(p.permissionKey);
    const inheritedRow = inheritedByKey.get(p.permissionKey);
    const baseline = inheritedRow?.allowed ?? false;
    const entry: ResolvedBranchPermission = {
      moduleKey: MISCELLANEOUS_MODULE_KEY,
      moduleLabel: MISCELLANEOUS_LABEL,
      section: MISCELLANEOUS_MODULE_KEY,
      sectionLabel: MISCELLANEOUS_LABEL,
      permissionKey: p.permissionKey,
      label: p.label,
      baseline,
      allowed: ownRow?.allowed ?? baseline,
      control: p.control,
    };
    if (p.control === 'percent') {
      entry.baselineValue = inheritedRow?.numberValue ?? null;
      entry.value = ownRow?.numberValue ?? entry.baselineValue;
    }
    return entry;
  });
}
