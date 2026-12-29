import { LabTestService } from './lab-test.service';
import { sampleMasterStub } from '../sample-master/sample-master.stub';

/**
 * Regression: a Tenant→Branch "Import Master Data" overwrites Branch Master Data
 * tests in place (name/code included). The Lab Test List copies must follow, via
 * the registered refresher, with per-test failure isolation.
 */
describe('LabTestService.refreshBranchListCopies', () => {
  const make = () =>
    new LabTestService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      sampleMasterStub(),
    );
  const params = {
    tenantId: 't',
    branchId: 'b',
    branchMasterDataId: 'md',
    actorId: 'u',
  };
  const refreshes = [
    { branchTestId: 'a', prevCopy: { id: 'a' } as never },
    { branchTestId: 'b', prevCopy: { id: 'b' } as never },
  ];

  it('is a no-op without a registered refresher', async () => {
    expect(await make().refreshBranchListCopies(params, refreshes)).toBe(0);
  });

  it('refreshes every overwritten test and sums updated rows', async () => {
    const svc = make();
    const fn = jest.fn().mockResolvedValue(2);
    svc.registerBranchListRefresher(fn);
    expect(await svc.refreshBranchListCopies(params, refreshes)).toBe(4);
    expect(fn).toHaveBeenCalledWith(
      expect.objectContaining({ branchTestId: 'a', branchId: 'b' }),
    );
  });

  it('isolates a failing test so the rest still refresh', async () => {
    const svc = make();
    const fn = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(3);
    svc.registerBranchListRefresher(fn);
    expect(await svc.refreshBranchListCopies(params, refreshes)).toBe(3);
  });
});
