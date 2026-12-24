import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';
import { PermissionCheckService } from '../permissions/services/permission-check.service';
import { BranchScopeDeniedException } from '../dashboard/exceptions/dashboard.exceptions';

/**
 * `GET /orders?branchId=` must not let a caller read a branch they don't work in.
 */
describe('OrderController.findAll — branchId scope', () => {
  const orders = { findAll: jest.fn(), hasBranchProfile: jest.fn() };
  const permissions = { has: jest.fn() };
  const controller = new OrderController(
    orders as unknown as OrderService,
    permissions as unknown as PermissionCheckService,
    {} as never,
  );
  const list = (query: ListOrdersDto, branchId: string | null = 'mine') =>
    controller.findAll(
      'tenant-1',
      { branchId, profileKey: 'receptionist' },
      'person-1',
      query,
    );

  beforeEach(() => {
    jest.resetAllMocks();
    orders.findAll.mockResolvedValue('page');
    orders.hasBranchProfile.mockResolvedValue(false);
    permissions.has.mockResolvedValue(false);
  });

  it('refuses a branch the caller has no profile for', async () => {
    await expect(list({ branchId: 'other' })).rejects.toThrow(
      BranchScopeDeniedException,
    );
    expect(orders.findAll).not.toHaveBeenCalled();
  });

  it('allows the active branch without a lookup, and no branch at all', async () => {
    await expect(list({ branchId: 'mine' })).resolves.toBe('page');
    await expect(list({})).resolves.toBe('page');
    expect(orders.hasBranchProfile).not.toHaveBeenCalled();
  });

  it('allows another branch the caller has a profile for', async () => {
    orders.hasBranchProfile.mockResolvedValue(true);
    await expect(list({ branchId: 'other' })).resolves.toBe('page');
    expect(orders.hasBranchProfile).toHaveBeenCalledWith(
      'tenant-1',
      'person-1',
      'other',
    );
  });

  it('allows any branch for a tenant-level profile', async () => {
    await expect(list({ branchId: 'other' }, null)).resolves.toBe('page');
  });

  it('keeps cross-branch patient history for holders of the permission only', async () => {
    const query = { branchId: 'other', patientId: 'patient-1' };
    await expect(list(query)).rejects.toThrow(BranchScopeDeniedException);
    permissions.has.mockResolvedValue(true);
    await expect(list(query)).resolves.toBe('page');
  });
});
