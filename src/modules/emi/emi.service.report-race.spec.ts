import { LabAdapter } from '@prisma/client';
import { EmiService } from './emi.service';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import { AdapterLogsService } from '../adapter-logs/adapter-logs.service';
import { TenantTimeZoneService } from '../tenant/tenant-timezone.service';
import { SubmitResultBody } from './dto/submit-result.dto';
import { withReportLockFakes } from './report-lock.spec-support';

/**
 * W7 — the analyzer fill against a Submit / Validate that lands at the same moment.
 *
 * The analyzer loads the order, then (before this fix) wrote values with no lock and moved the report to Saved with an
 * unconditional update. A technician's Submit that committed in between was therefore overwritten: the value changed after
 * Submit and a Submitted / Validated report went back to Saved. Now the fill locks the order's reports first and re-reads
 * each one's status AFTER the lock; a report that is no longer fillable is skipped, exactly like one that was already
 * submitted when the order was loaded.
 *
 * "Stale" below = what the order load saw (Pending); "fresh" = what the re-read after the lock sees.
 */
describe('EmiService.submitResult — analyzer versus Submit / Validate (W7)', () => {
  const adapter = {
    id: 'ad1',
    tenantId: 't1',
    token: 'TOK',
    equipmentId: 'eq1',
    isActive: true,
  } as unknown as LabAdapter;

  const BODY: SubmitResultBody = {
    tube_no: '10001',
    test_results: [{ universal_test_id: 'GLU', test_result: '95' }],
  };

  type Fresh = { status: string; isLocked: boolean };

  /** A fake transaction: the order load shows the report as Pending; `fresh` is what the locked re-read returns. */
  function makeTx(opts: {
    fresh: Fresh | null;
    manual?: Array<{ resultParamId: string; observed1: string | null }>;
    /** How many rows the guarded status write matches (1 normally; 0 = the report moved on at the last moment). */
    statusWriteCount?: number;
  }) {
    const order: string[] = [];
    const tx = {
      labAdapterBranch: {
        findMany: jest.fn().mockResolvedValue([{ branchId: 'br1' }]),
      },
      labAdapterTest: {
        findMany: jest.fn().mockResolvedValue([{ branchLabTestId: 'blt-glu' }]),
      },
      equipment: { findFirst: jest.fn().mockResolvedValue({ code: 'EQ' }) },
      branchLabTest: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'blt-glu', testName: 'Glucose' }]),
      },
      orderSample: {
        findMany: jest.fn().mockResolvedValue([
          {
            orderId: 'ord1',
            branchId: 'br1',
            status: 'ACCEPTED',
            tests: [{ orderItemId: 'oi1', labTestId: 'lt-glu' }],
          },
        ]),
      },
      order: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'ord1',
          orderCode: 'ORD-1',
          branchId: 'br1',
          status: 'REGISTERED',
          orderDate: new Date('2026-01-01T00:00:00Z'),
          patient: {
            id: 'p1',
            umId: 'UM1',
            firstName: 'Jane',
            lastName: 'Roe',
            gender: 'FEMALE',
            dateOfBirth: new Date('1990-01-01T00:00:00Z'),
          },
          referredByDoctor: null,
          items: [
            {
              id: 'oi1',
              branchLabTestId: 'blt-glu',
              branchLabPanelId: null,
              branchLabTest: {
                id: 'blt-glu',
                testName: 'Glucose',
                testCode: 'GLU',
                sourceLabTestId: 'lt-glu',
              },
              branchLabPanel: null,
              labReports: [
                {
                  id: 'rep1',
                  status: 'PENDING', // stale: what the order load saw
                  isLocked: false,
                  branchId: 'br1',
                  labTestId: 'lt-glu',
                  memberBranchLabTestId: null,
                },
              ],
            },
          ],
        }),
      },
      tenant: { findUnique: jest.fn().mockResolvedValue({ name: 'Acme Lab' }) },
      labTestResultParam: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'prm-glu',
            parameterName: 'Glucose',
            parameterCode: 'GLU',
            reportingUnit: 'mg/dL',
          },
        ]),
      },
      branchLabPanelTest: { findMany: jest.fn().mockResolvedValue([]) },
      labTest: { findMany: jest.fn().mockResolvedValue([]) },
      orderSampleTest: { findFirst: jest.fn().mockResolvedValue(null) },
      adapterResult: { create: jest.fn().mockResolvedValue({}) },
      labReportResultValue: {
        upsert: jest.fn((): Promise<unknown> => {
          order.push('upsert');
          return Promise.resolve({});
        }),
        findMany: jest.fn().mockResolvedValue(opts.manual ?? []),
      },
      labReport: {
        updateMany: jest.fn((): Promise<unknown> => {
          order.push('status-write');
          return Promise.resolve({ count: opts.statusWriteCount ?? 1 });
        }),
        findMany: jest.fn((): Promise<unknown> => {
          order.push('re-read');
          return Promise.resolve(
            opts.fresh ? [{ id: 'rep1', ...opts.fresh }] : [],
          );
        }),
      },
      $queryRaw: jest.fn((): Promise<unknown> => {
        order.push('lock');
        return Promise.resolve([]);
      }),
      labReportHistory: { create: jest.fn().mockResolvedValue({}) },
    };
    withReportLockFakes(tx);
    return { tx, order };
  }

  const makeService = (tx: unknown) => {
    const prisma = {
      withTenant: jest.fn((_t: string, cb: (t: unknown) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    return new EmiService(
      prisma,
      {} as unknown as UploadsService,
      { record: jest.fn() } as unknown as AdapterLogsService,
      {
        getTimeZone: jest.fn().mockResolvedValue('Asia/Kolkata'),
      } as unknown as TenantTimeZoneService,
    );
  };

  it('locks the reports BEFORE it re-reads their status, and both before any value is written', async () => {
    const m = makeTx({ fresh: { status: 'PENDING', isLocked: false } });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    const lock = m.order.indexOf('lock');
    const read = m.order.indexOf('re-read');
    const write = m.order.indexOf('upsert');
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThan(lock);
    expect(write).toBeGreaterThan(read);
  });

  it('locks the order row first and the report rows second, in id order (the same order as an order Cancel)', async () => {
    const m = makeTx({ fresh: { status: 'PENDING', isLocked: false } });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    const sql = (m.tx.$queryRaw.mock.calls as unknown as Array<[string[]]>).map(
      (c) => c[0].join('?'),
    );
    expect(sql).toHaveLength(2);
    expect(sql[0]).toMatch(/FROM orders .*ORDER BY o\.id FOR NO KEY UPDATE/);
    expect(sql[1]).toMatch(/FROM lab_reports .*ORDER BY id FOR UPDATE/);
  });

  it.each([
    'VALIDATION_PENDING',
    'RESULT_DONE',
    'PROVISIONAL',
    'APPROVED',
    'PUBLISHED',
    'ERROR_REPORTED',
    'RESULT_REJECTED',
  ])(
    'a report submitted/finished while the analyzer waited (%s): no value written, status NOT reset to Saved',
    async (status) => {
      const m = makeTx({ fresh: { status, isLocked: false } });
      const res = await makeService(m.tx).submitResult(adapter, BODY, null);
      expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
      expect(m.tx.labReport.updateMany).not.toHaveBeenCalled();
      expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
      expect(res.test_status).not.toMatch(/updated/);
      expect(JSON.stringify(res.report_log)).toContain(
        'Not filled due to report status is not pending.',
      );
      // The log shows the status the report really has now, not the stale Pending.
      expect(JSON.stringify(res.report_log)).toContain(status);
    },
  );

  it('a report the technician locked while the analyzer waited is not filled', async () => {
    const m = makeTx({ fresh: { status: 'PENDING', isLocked: true } });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
    expect(m.tx.labReport.updateMany).not.toHaveBeenCalled();
  });

  it('the guarded status write matching nothing skips the report BEFORE any value is written (never half-filled)', async () => {
    const m = makeTx({
      fresh: { status: 'PENDING', isLocked: false },
      statusWriteCount: 0,
    });
    const res = await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
    expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
    expect(res.test_status).not.toMatch(/updated/);
    expect(JSON.stringify(res.report_log)).toContain(
      'Not filled due to report status is not pending.',
    );
  });

  it('a report that disappeared while the analyzer waited is not filled', async () => {
    const m = makeTx({ fresh: null });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
    expect(m.tx.labReport.updateMany).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'PARTIAL_PENDING', 'SAVED'])(
    'a still-fillable report (%s) is filled as before and moved to Saved, with the status write guarded',
    async (status) => {
      const m = makeTx({ fresh: { status, isLocked: false } });
      const res = await makeService(m.tx).submitResult(adapter, BODY, null);
      expect(res.test_status).toBe('1 test updated');
      expect(m.tx.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
      const call = (
        m.tx.labReport.updateMany.mock.calls as unknown as Array<
          [{ where: Record<string, unknown>; data: { status: string } }]
        >
      )[0]![0];
      expect(call.data.status).toBe('SAVED');
      expect(call.where).toMatchObject({ id: 'rep1', isLocked: false });
      expect(call.where.status).toEqual({
        in: ['PENDING', 'PARTIAL_PENDING', 'SAVED'],
      });
    },
  );

  describe('a technician-typed value that the analyzer replaces (kept behaviour) is written to the history', () => {
    it('different value: the value is replaced AND one history line names the parameter, the old and the new value', async () => {
      const m = makeTx({
        fresh: { status: 'SAVED', isLocked: false },
        manual: [{ resultParamId: 'prm-glu', observed1: '120' }],
      });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      expect(m.tx.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
      expect(m.tx.labReportHistory.create).toHaveBeenCalledTimes(1);
      const data = (
        m.tx.labReportHistory.create.mock.calls as unknown as Array<
          [{ data: Record<string, string> }]
        >
      )[0]![0].data;
      expect(data).toMatchObject({
        tenantId: 't1',
        labReportId: 'rep1',
        action: 'ANALYZER_REPLACED_MANUAL_VALUE',
        actorId: 'ad1',
        fromStatus: 'SAVED',
        toStatus: 'SAVED',
      });
      expect(data.notes).toContain('Glucose');
      expect(data.notes).toContain('120');
      expect(data.notes).toContain('95');
    });

    it('same value as the technician typed: nothing to record', async () => {
      const m = makeTx({
        fresh: { status: 'SAVED', isLocked: false },
        manual: [{ resultParamId: 'prm-glu', observed1: ' 95 ' }],
      });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
    });

    it('a blank typed value: nothing to record', async () => {
      const m = makeTx({
        fresh: { status: 'SAVED', isLocked: false },
        manual: [{ resultParamId: 'prm-glu', observed1: '  ' }],
      });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
    });

    it('only values stored as MANUAL are looked up (an earlier analyzer value being replaced is not recorded)', async () => {
      const m = makeTx({ fresh: { status: 'SAVED', isLocked: false } });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      const where = (
        m.tx.labReportResultValue.findMany.mock.calls as unknown as Array<
          [{ where: Record<string, unknown> }]
        >
      )[0]![0].where;
      expect(where).toMatchObject({
        tenantId: 't1',
        labReportId: 'rep1',
        source: 'MANUAL',
        deletedAt: null,
      });
      expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
    });
  });
});
