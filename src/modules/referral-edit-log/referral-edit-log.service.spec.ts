import { Prisma, ReferralType } from '@prisma/client';
import { ReferralEditLogService } from './referral-edit-log.service';

/** A tx / root client double exposing only what the service touches. */
function makeClient() {
  return {
    referralEditLog: {
      findFirst: jest.fn(),
      create: jest.fn((args: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'log-new', ...args.data }),
      ),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    person: { findMany: jest.fn() },
  };
}

type Client = ReturnType<typeof makeClient>;

const asTx = (c: Client) => c as unknown as Prisma.TransactionClient;

/** The first argument of a mock's first call. */
const firstArg = <T>(mock: jest.Mock): T => {
  const [call] = mock.mock.calls as unknown[][];
  if (!call) throw new Error('mock was not called');
  return call[0] as T;
};

const identity = {
  tenantId: 't1',
  branchId: 'b1',
  actorId: 'p1',
  referralId: 'ref-1',
};

describe('ReferralEditLogService', () => {
  let root: Client;
  let tx: Client;
  let service: ReferralEditLogService;

  beforeEach(() => {
    root = makeClient();
    tx = makeClient();
    service = new ReferralEditLogService(root as never);
  });

  describe('recordInTx', () => {
    it('writes nothing when no field changed', async () => {
      const res = await service.recordInTx(asTx(tx), {
        ...identity,
        referralType: ReferralType.PANEL,
        changedFields: [],
      });
      expect(res).toBeNull();
      expect(tx.referralEditLog.findFirst).not.toHaveBeenCalled();
      expect(tx.referralEditLog.create).not.toHaveBeenCalled();
    });

    it('starts at version 1 and links the entry through the panel junction', async () => {
      tx.referralEditLog.findFirst.mockResolvedValue(null);
      await service.recordInTx(asTx(tx), {
        ...identity,
        referralType: ReferralType.PANEL,
        changedFields: ['name', 'name', 'remarks'],
      });
      expect(tx.referralEditLog.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tenantId: 't1',
            referralType: ReferralType.PANEL,
            panelLink: { is: { referralPanelId: 'ref-1' } },
          },
          orderBy: { versionNo: 'desc' },
        }),
      );
      expect(tx.referralEditLog.create).toHaveBeenCalledWith({
        data: {
          tenantId: 't1',
          branchId: 'b1',
          referralType: ReferralType.PANEL,
          versionNo: 1,
          changedFields: ['name', 'remarks'],
          changedBy: 'p1',
          panelLink: { create: { tenantId: 't1', referralPanelId: 'ref-1' } },
        },
      });
      // the root client is never used for the write (same tx as the update)
      expect(root.referralEditLog.create).not.toHaveBeenCalled();
    });

    it.each([
      [
        ReferralType.DOCTOR,
        'doctorLink',
        { referralDoctorId: 'ref-1' },
        { tenantId: 't1', referralDoctorId: 'ref-1' },
      ],
      [
        ReferralType.EXTERNAL,
        'externalLink',
        { externalReferralId: 'ref-1' },
        { tenantId: 't1', externalReferralId: 'ref-1' },
      ],
      [
        ReferralType.INTERNAL,
        'internalLink',
        { internalReferralId: 'ref-1' },
        { tenantId: 't1', internalReferralId: 'ref-1' },
      ],
    ])(
      '%s: increments the latest version and uses its own junction',
      async (type, link, filter, create) => {
        tx.referralEditLog.findFirst.mockResolvedValue({ versionNo: 4 });
        await service.recordInTx(asTx(tx), {
          ...identity,
          referralType: type,
          changedFields: ['status'],
        });
        const findArgs = firstArg<{
          where: Record<string, unknown>;
        }>(tx.referralEditLog.findFirst);
        expect(findArgs.where[link]).toEqual({ is: filter });
        const createArgs = firstArg<{
          data: Record<string, unknown>;
        }>(tx.referralEditLog.create);
        expect(createArgs.data.versionNo).toBe(5);
        expect(createArgs.data[link]).toEqual({ create });
      },
    );
  });

  describe('recordChangesInTx', () => {
    it('diffs tracked fields, ignores untracked/branch columns and adds list changes', async () => {
      tx.referralEditLog.findFirst.mockResolvedValue({ versionNo: 1 });
      const before = {
        name: 'A',
        mobileNumber: '1',
        branchId: 'b0',
        updatedAt: new Date(1),
        fixedAmount: new Prisma.Decimal('5.00'),
      };
      const after = {
        ...before,
        mobileNumber: '2',
        branchId: 'b1',
        updatedAt: new Date(2),
        fixedAmount: new Prisma.Decimal(5),
      };
      await service.recordChangesInTx(asTx(tx), {
        ...identity,
        referralType: ReferralType.EXTERNAL,
        before,
        after,
        lists: { testListChanged: true, panelListChanged: false },
      });
      const createArgs = firstArg<{
        data: { changedFields: string[]; versionNo: number };
      }>(tx.referralEditLog.create);
      expect(createArgs.data.changedFields).toEqual([
        'mobileNumber',
        'labTestList',
      ]);
      expect(createArgs.data.versionNo).toBe(2);
    });

    it('records nothing for an identical save (incl. recreated doctor children)', async () => {
      const row = (qId: string) => ({
        firstName: 'Asha',
        dateOfBirth: new Date('1980-01-01T00:00:00Z'),
        qualifications: [
          { id: qId, degreeName: 'MBBS', yearOfCompletion: 2004 },
        ],
        experiences: [],
      });
      const res = await service.recordChangesInTx(asTx(tx), {
        ...identity,
        referralType: ReferralType.DOCTOR,
        before: row('q1'),
        after: row('q2'),
        lists: { testListChanged: false, panelListChanged: false },
      });
      expect(res).toBeNull();
      expect(tx.referralEditLog.create).not.toHaveBeenCalled();
    });

    it('flags edited doctor qualifications / experiences by content', async () => {
      tx.referralEditLog.findFirst.mockResolvedValue(null);
      await service.recordChangesInTx(asTx(tx), {
        ...identity,
        referralType: ReferralType.DOCTOR,
        before: {
          qualifications: [{ id: 'q1', degreeName: 'MBBS' }],
          experiences: [],
        },
        after: {
          qualifications: [{ id: 'q2', degreeName: 'MD' }],
          experiences: [{ id: 'e1', position: 'Consultant' }],
        },
      });
      const createArgs = firstArg<{
        data: { changedFields: string[] };
      }>(tx.referralEditLog.create);
      expect(createArgs.data.changedFields).toEqual([
        'qualifications',
        'experiences',
      ]);
    });
  });

  describe('list', () => {
    it('returns newest-first entries with resolved actor names and paging', async () => {
      const t1 = new Date('2026-11-30T10:00:00Z');
      const t2 = new Date('2026-11-30T11:00:00Z');
      root.referralEditLog.findMany.mockResolvedValue([
        {
          id: 'l2',
          versionNo: 2,
          createdAt: t2,
          changedBy: 'p1',
          changedFields: ['status'],
        },
        {
          id: 'l1',
          versionNo: 1,
          createdAt: t1,
          changedBy: 'gone',
          changedFields: ['name'],
        },
      ]);
      root.referralEditLog.count.mockResolvedValue(12);
      root.person.findMany.mockResolvedValue([
        { id: 'p1', firstName: 'Asha', middleName: null, lastName: 'Rao' },
      ]);

      const res = await service.list('t1', ReferralType.INTERNAL, 'ref-1', {
        page: 2,
        limit: 500,
      });

      const args = firstArg<{
        where: Record<string, unknown>;
        skip: number;
        take: number;
        orderBy: unknown;
      }>(root.referralEditLog.findMany);
      expect(args.where).toEqual({
        tenantId: 't1',
        referralType: ReferralType.INTERNAL,
        internalLink: { is: { internalReferralId: 'ref-1' } },
      });
      expect(args.orderBy).toEqual([
        { versionNo: 'desc' },
        { createdAt: 'desc' },
      ]);
      expect(args.take).toBe(50); // capped
      expect(args.skip).toBe(50);
      expect(res).toEqual({
        data: [
          {
            id: 'l2',
            versionNo: 2,
            changedAt: t2,
            changedBy: { id: 'p1', name: 'Asha Rao' },
            changedFields: ['status'],
          },
          {
            id: 'l1',
            versionNo: 1,
            changedAt: t1,
            changedBy: { id: 'gone', name: null },
            changedFields: ['name'],
          },
        ],
        total: 12,
        page: 2,
        limit: 50,
      });
    });

    it('defaults to page 1 / limit 10', async () => {
      root.referralEditLog.findMany.mockResolvedValue([]);
      root.referralEditLog.count.mockResolvedValue(0);
      const res = await service.list('t1', ReferralType.PANEL, 'ref-1', {});
      const args = firstArg<{
        skip: number;
        take: number;
      }>(root.referralEditLog.findMany);
      expect(args).toMatchObject({ skip: 0, take: 10 });
      expect(res).toEqual({ data: [], total: 0, page: 1, limit: 10 });
      expect(root.person.findMany).not.toHaveBeenCalled();
    });
  });
});
