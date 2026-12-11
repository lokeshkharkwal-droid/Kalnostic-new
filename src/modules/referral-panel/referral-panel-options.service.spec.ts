import { ReferralPanelService } from './referral-panel.service';

/**
 * `ReferralPanelService.findOptions` (`GET /referral-panels/options`) — the
 * Prisma `where` it builds for each flag combination. The Order Console
 * "Ref. Panel" filter sends `branchId` + `includeInactive` (that branch's
 * active AND inactive panels); every other picker omits `includeInactive` and
 * must stay active-only.
 */
describe('ReferralPanelService.findOptions', () => {
  const TENANT = 't-1';
  const BRANCH = 'b-1';

  type FindArgs = {
    where: Record<string, unknown>;
    skip?: number;
    take?: number;
  };

  const build = () => {
    const rows = [
      { id: 'p1', name: 'Alpha' },
      { id: 'p2', name: 'Beta' },
    ];
    const findMany = jest.fn((_args: FindArgs) => Promise.resolve(rows));
    const count = jest.fn().mockResolvedValue(rows.length);
    const prisma = { referralPanel: { findMany, count } };
    const service = new ReferralPanelService(
      prisma as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
    );
    /** The args of the first `findMany` call (fails loudly if none was made). */
    const args = (): FindArgs => {
      const first = findMany.mock.calls[0]?.[0];
      if (!first) throw new Error('referralPanel.findMany was not called');
      return first;
    };
    const where = () => args().where;
    return { service, findMany, count, where, args };
  };

  it('defaults to active, non-deleted panels across the tenant', async () => {
    const { service, where } = build();
    await service.findOptions(TENANT);
    expect(where()).toEqual({
      tenantId: TENANT,
      deletedAt: null,
      isActive: true,
    });
  });

  it('includeInactive drops the active-only rule but never lists deleted panels', async () => {
    const { service, where } = build();
    await service.findOptions(TENANT, { includeInactive: true });
    expect(where()).toEqual({ tenantId: TENANT, deletedAt: null });
  });

  it('branchId alone is a strict branch match (no-branch panels excluded)', async () => {
    const { service, where } = build();
    await service.findOptions(TENANT, { branchId: BRANCH });
    expect(where()).toEqual({
      tenantId: TENANT,
      deletedAt: null,
      isActive: true,
      branchId: BRANCH,
    });
  });

  it('Order Console: branchId + includeInactive = that branch, active and inactive', async () => {
    const { service, where } = build();
    await service.findOptions(TENANT, {
      branchId: BRANCH,
      includeInactive: true,
    });
    expect(where()).toEqual({
      tenantId: TENANT,
      deletedAt: null,
      branchId: BRANCH,
    });
  });

  it('search runs inside the branch + inactive scope (inactive panels stay searchable)', async () => {
    const { service, where } = build();
    await service.findOptions(TENANT, {
      search: '  beta ',
      branchId: BRANCH,
      includeInactive: true,
    });
    const w = where();
    expect(w.branchId).toBe(BRANCH);
    expect(w).not.toHaveProperty('isActive');
    expect(w.deletedAt).toBeNull();
    expect(w.OR).toEqual(
      expect.arrayContaining([
        { name: { contains: 'beta', mode: 'insensitive' } },
        { panelCode: { contains: 'beta', mode: 'insensitive' } },
      ]),
    );
  });

  it('returns the plain array when page is omitted', async () => {
    const { service, count } = build();
    const res = await service.findOptions(TENANT, { includeInactive: true });
    expect(res).toEqual([
      { id: 'p1', name: 'Alpha' },
      { id: 'p2', name: 'Beta' },
    ]);
    expect(count).not.toHaveBeenCalled();
  });

  it('returns a paginated envelope, counting with the same where, when page is given', async () => {
    const { service, count, args } = build();
    const res = await service.findOptions(TENANT, {
      branchId: BRANCH,
      includeInactive: true,
      page: 2,
      limit: 10,
    });
    expect(res).toEqual({
      data: [
        { id: 'p1', name: 'Alpha' },
        { id: 'p2', name: 'Beta' },
      ],
      total: 2,
      page: 2,
      limit: 10,
    });
    const call = args();
    expect(call.skip).toBe(10);
    expect(call.take).toBe(10);
    expect(count).toHaveBeenCalledWith({ where: call.where });
  });
});
