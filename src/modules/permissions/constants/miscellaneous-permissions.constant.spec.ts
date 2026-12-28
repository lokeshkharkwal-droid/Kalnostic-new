import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BranchPermissionItemDto } from '../../users/dto/update-branch-permissions.dto';
import { BranchRolePermissionItemDto } from '../dto/update-branch-role-permissions.dto';
import {
  MISCELLANEOUS_MODULE_KEY,
  MISCELLANEOUS_PERMISSIONS,
  permissionNumberValue,
  resolveMiscellaneousPermissions,
} from './miscellaneous-permissions.constant';
import { MODULE_PERMISSION_CATALOG } from './module-permissions.constant';
import { isValidModuleKey } from './system-modules.constant';

const DISCOUNT = 'miscellaneous:discount_allowed';
const MINIMUM = 'miscellaneous:override_minimum_percent_of_net_amount';
const row = (
  permissionKey: string,
  allowed: boolean,
  numberValue: number | null = null,
) => ({ permissionKey, allowed, numberValue });
const find = (
  rows: ReturnType<typeof resolveMiscellaneousPermissions>,
  key: string,
) => rows.find((r) => r.permissionKey === key);

describe('Miscellaneous permissions', () => {
  it('has the six items in order with their controls', () => {
    expect(MISCELLANEOUS_PERMISSIONS.map((p) => [p.label, p.control])).toEqual([
      ['Discount allowed (%)', 'percent'],
      ['Override Minimum % of Net Amount to Proceed', 'yes_no'],
      ['Access to Print Restricted Reports', 'chip'],
      ['Override test price at Create Order', 'chip'],
      ['Override Emergency Prices', 'chip'],
      ['Override Maximum Discount', 'chip'],
    ]);
  });

  it('stays out of the module catalogue, so no module or menu can pick it up', () => {
    expect(isValidModuleKey(MISCELLANEOUS_MODULE_KEY)).toBe(false);
    expect(
      MODULE_PERMISSION_CATALOG.some(
        (e) => e.moduleKey === MISCELLANEOUS_MODULE_KEY,
      ),
    ).toBe(false);
  });

  it('defaults to off, with the discount not set', () => {
    const rows = resolveMiscellaneousPermissions([]);
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => !r.allowed && !r.baseline)).toBe(true);
    expect(find(rows, DISCOUNT)).toMatchObject({
      value: null,
      baselineValue: null,
    });
  });

  it("starts a user from the role's values", () => {
    const rows = resolveMiscellaneousPermissions(
      [],
      [row(DISCOUNT, true, 20), row(MINIMUM, true)],
    );
    expect(find(rows, DISCOUNT)).toMatchObject({
      value: 20,
      baselineValue: 20,
    });
    expect(find(rows, MINIMUM)).toMatchObject({
      allowed: true,
      baseline: true,
    });
  });

  it("lets a user's No and 0% win over the role's Yes and 20%", () => {
    const rows = resolveMiscellaneousPermissions(
      [row(DISCOUNT, true, 0), row(MINIMUM, false)],
      [row(DISCOUNT, true, 20), row(MINIMUM, true)],
    );
    expect(find(rows, DISCOUNT)).toMatchObject({ value: 0, baselineValue: 20 });
    expect(find(rows, MINIMUM)).toMatchObject({
      allowed: false,
      baseline: true,
    });
  });

  it('keeps a number only for the discount', () => {
    expect(permissionNumberValue({ permissionKey: DISCOUNT, value: 0 })).toBe(
      0,
    );
    expect(permissionNumberValue({ permissionKey: DISCOUNT })).toBeNull();
    expect(
      permissionNumberValue({ permissionKey: MINIMUM, value: 5 }),
    ).toBeNull();
    expect(
      permissionNumberValue({ permissionKey: 'finance:x', value: 5 }),
    ).toBeNull();
  });

  it.each([BranchPermissionItemDto, BranchRolePermissionItemDto])(
    'accepts only whole numbers from 0 to 100 (%p)',
    (Dto) => {
      const errorsFor = (value: unknown) =>
        validateSync(
          plainToInstance(Dto as new () => object, {
            moduleKey: MISCELLANEOUS_MODULE_KEY,
            permissionKey: DISCOUNT,
            allowed: true,
            value,
          }),
        ).length;
      expect([0, 55, 100, undefined].map(errorsFor)).toEqual([0, 0, 0, 0]);
      expect([-1, 101, 12.5, '10'].map(errorsFor)).toEqual([1, 1, 1, 1]);
    },
  );
});
