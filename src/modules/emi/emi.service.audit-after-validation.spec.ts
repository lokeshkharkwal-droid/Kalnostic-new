import { LabAdapter } from '@prisma/client';
import { EmiService } from './emi.service';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import { AdapterLogsService } from '../adapter-logs/adapter-logs.service';
import { TenantTimeZoneService } from '../tenant/tenant-timezone.service';
import { SubmitResultBody } from './dto/submit-result.dto';

/**
 * The Audit Trail for a result an ANALYZER changes on a report that was already validated (reopened with Edit Report).
 *
 * The fake transaction keeps the report's readings in a small in-memory table that the analyzer's upsert really changes, so the
 * "before" and "after" snapshots behave like the database: a value the analyzer re-sends with the same text is NOT a change, a
 * calculated value that moves because its input moved IS one, and a report that was never validated writes nothing.
 */
describe('EmiService.submitResult: analyzer changes after validation are audited', () => {
  const adapter = {
    id: 'ad1',
    tenantId: 't1',
    name: 'Sysmex XN-1000',
    token: 'TOK',
    equipmentId: 'eq1',
    isActive: true,
  } as unknown as LabAdapter;

  const BODY: SubmitResultBody = {
    tube_no: '10001',
    // The machine sends the result time as epoch milliseconds: 15 Dec 2026, 10:30 UTC.
    result_date: String(Date.UTC(2026, 11, 15, 10, 30)),
    test_results: [{ universal_test_id: 'GLU', test_result: '95' }],
  };

  interface Row {
    resultParamId: string;
    observed1: string | null;
    observed2: string | null;
    unit: string | null;
    methodology: string | null;
    referenceDisplay: string | null;
    source: string;
  }

  const row = (over: Partial<Row> & { resultParamId: string }): Row => ({
    observed1: null,
    observed2: null,
    unit: null,
    methodology: null,
    referenceDisplay: null,
    source: 'ADAPTER',
    ...over,
  });

  /**
   * A fake transaction around a report whose readings are `rows`. `validatedAt` is what the report row says under the lock.
   * `params` are the test's parameters; `GLU2` is calculated as GLU * 2 (to prove a calculated value that moves is audited).
   */
  function makeTx(opts: {
    rows: Row[];
    validatedAt: Date | null;
    withCalculated?: boolean;
    failOnUpsert?: boolean;
  }) {
    const store = new Map(opts.rows.map((r) => [r.resultParamId, { ...r }]));
    const params: Array<Record<string, unknown>> = [
      {
        id: 'prm-glu',
        parameterName: 'Glucose',
        parameterCode: 'GLU',
        parameterType: 'MEASURED',
        resultType: 'QUANTITATIVE',
        calculationFormula: null,
        decimalPlaces: null,
        reportingUnit: 'mg/dL',
      },
    ];
    if (opts.withCalculated) {
      params.push({
        id: 'prm-glu2',
        parameterName: 'Glucose x2',
        parameterCode: 'GLU2',
        parameterType: 'CALCULATED',
        resultType: 'QUANTITATIVE',
        calculationFormula: 'GLU * 2',
        decimalPlaces: 0,
        reportingUnit: 'mg/dL',
      });
    }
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
                  status: 'SAVED',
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
        findMany: jest.fn(
          (args?: { where?: { id?: { in: string[] } } }): Promise<unknown> => {
            const ids = args?.where?.id?.in;
            return Promise.resolve(
              ids ? params.filter((p) => ids.includes(p.id as string)) : params,
            );
          },
        ),
      },
      branchLabPanelTest: { findMany: jest.fn().mockResolvedValue([]) },
      labTest: { findMany: jest.fn().mockResolvedValue([]) },
      orderSampleTest: { findFirst: jest.fn().mockResolvedValue(null) },
      adapterResult: { create: jest.fn().mockResolvedValue({}) },
      labReportResultValue: {
        upsert: jest.fn(
          (args: {
            where: { labReportId_resultParamId: { resultParamId: string } };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }): Promise<unknown> => {
            if (opts.failOnUpsert) return Promise.reject(new Error('boom'));
            const id = args.where.labReportId_resultParamId.resultParamId;
            const current = store.get(id);
            const merged = current
              ? { ...current, ...args.update }
              : { ...row({ resultParamId: id }), ...args.create };
            store.set(id, merged);
            return Promise.resolve({});
          },
        ),
        findMany: jest.fn(
          (args: {
            where?: { source?: string; resultParamId?: { in: string[] } };
          }): Promise<unknown> => {
            let out = [...store.values()];
            if (args.where?.source)
              out = out.filter((r) => r.source === args.where?.source);
            const ids = args.where?.resultParamId?.in;
            if (ids) out = out.filter((r) => ids.includes(r.resultParamId));
            return Promise.resolve(out.map((r) => ({ ...r })));
          },
        ),
      },
      labReport: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'rep1',
            status: 'SAVED',
            isLocked: false,
            validatedAt: opts.validatedAt,
          },
        ]),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      labReportHistory: { create: jest.fn().mockResolvedValue({}) },
    };
    return { tx, store };
  }

  const makeService = (tx: unknown, labTimezone = 'Asia/Kolkata') => {
    const prisma = {
      withTenant: jest.fn((_t: string, cb: (t: unknown) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    return new EmiService(
      prisma,
      {} as unknown as UploadsService,
      { record: jest.fn() } as unknown as AdapterLogsService,
      {
        getTimeZone: jest.fn().mockResolvedValue(labTimezone),
      } as unknown as TenantTimeZoneService,
    );
  };

  /** The history rows written with the new analyzer action. */
  const auditRows = (tx: { labReportHistory: { create: jest.Mock } }) =>
    (
      tx.labReportHistory.create.mock.calls as unknown as Array<
        [{ data: Record<string, string> }]
      >
    )
      .map((c) => c[0].data)
      .filter((d) => d.action === 'ANALYZER_RESULT_CHANGED_AFTER_VALIDATION');

  const VALIDATED = new Date('2026-12-10T08:00:00Z');

  it('an analyzer value that REPLACES an earlier analyzer value: one entry, old -> new, naming the analyzer, parameter and time', async () => {
    const m = makeTx({
      rows: [row({ resultParamId: 'prm-glu', observed1: '88', unit: 'mg/dL' })],
      validatedAt: VALIDATED,
    });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    const rows = auditRows(m.tx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: 't1',
      labReportId: 'rep1',
      actorId: 'ad1',
      fromStatus: 'SAVED',
      toStatus: 'SAVED',
    });
    const notes = rows[0]!.notes!;
    expect(notes).toContain('Result changed by analyzer after validation');
    expect(notes).toContain('Glucose: 88 mg/dL → 95 mg/dL');
    expect(notes).toContain('Sysmex XN-1000');
    // The sent time is written in the LAB's time zone (10:30 UTC = 04:00 pm in Asia/Kolkata), not as UTC.
    expect(notes).toContain('15 Dec 2026, 04:00 pm');
    expect(notes).not.toContain('UTC');
    // Clearly the analyzer's change, never a technician's edit.
    expect(notes).not.toContain('Result edited after validation');
    const actions = (
      m.tx.labReportHistory.create.mock.calls as unknown as Array<
        [{ data: Record<string, string> }]
      >
    ).map((c) => c[0].data.action);
    expect(actions).not.toContain('RESULT_EDITED_AFTER_VALIDATION');
  });

  it("the sent time follows the lab's own time zone setting", async () => {
    const m = makeTx({
      rows: [row({ resultParamId: 'prm-glu', observed1: '88', unit: 'mg/dL' })],
      validatedAt: VALIDATED,
    });
    await makeService(m.tx, 'America/New_York').submitResult(
      adapter,
      BODY,
      null,
    );
    // 10:30 UTC is 05:30 am in New York in December.
    expect(auditRows(m.tx)[0]!.notes).toContain('15 Dec 2026, 05:30 am');
  });

  it('the analyzer sends the SAME value again: nothing is written', async () => {
    const m = makeTx({
      rows: [row({ resultParamId: 'prm-glu', observed1: '95', unit: 'mg/dL' })],
      validatedAt: VALIDATED,
    });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(auditRows(m.tx)).toHaveLength(0);
    expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('a value with extra spaces counts as the same value: nothing is written', async () => {
    const m = makeTx({
      rows: [
        row({ resultParamId: 'prm-glu', observed1: ' 95 ', unit: 'mg/dL ' }),
      ],
      validatedAt: VALIDATED,
    });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(auditRows(m.tx)).toHaveLength(0);
  });

  it('a parameter that had no value yet and gets its first one from the analyzer: one "added" entry', async () => {
    const m = makeTx({ rows: [], validatedAt: VALIDATED });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    const rows = auditRows(m.tx);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.notes).toContain(
      'Result added by analyzer after validation',
    );
    expect(rows[0]!.notes).toContain('Glucose: 95 mg/dL');
    expect(rows[0]!.notes).toContain('Sysmex XN-1000');
  });

  it('a report that was NEVER validated: nothing is written (the normal Save/fill path is unchanged)', async () => {
    const m = makeTx({
      rows: [row({ resultParamId: 'prm-glu', observed1: '88' })],
      validatedAt: null,
    });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
    // The before/after snapshots are not even read for it.
    const snapshotReads = (
      m.tx.labReportResultValue.findMany.mock.calls as unknown as Array<
        [{ select?: Record<string, boolean> }]
      >
    ).filter((c) => c[0].select?.methodology);
    expect(snapshotReads).toHaveLength(0);
  });

  describe('a CALCULATED value that moves because an analyzer input changed', () => {
    it('is written as its own entry, marked calculated, old calculated value -> new calculated value', async () => {
      const m = makeTx({
        withCalculated: true,
        rows: [
          row({ resultParamId: 'prm-glu', observed1: '88', unit: 'mg/dL' }),
          row({
            resultParamId: 'prm-glu2',
            observed1: '176',
            source: 'CALCULATED',
          }),
        ],
        validatedAt: VALIDATED,
      });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      const rows = auditRows(m.tx);
      expect(rows).toHaveLength(2);
      const calc = rows.find((r) => r.notes!.includes('Glucose x2'))!;
      expect(calc.notes).toContain(
        'Calculated result changed after validation',
      );
      expect(calc.notes).toContain('176 → 190');
      expect(calc.notes).toContain('recalculated after analyzer input');
      expect(calc.notes).toContain('Sysmex XN-1000');
      const measured = rows.find((r) => r.notes!.includes('Glucose: '))!;
      expect(measured.notes).toContain('88 mg/dL → 95 mg/dL');
      expect(measured.notes).toContain('Result changed by analyzer');
    });

    it('the input did not change, so the calculated value does not change: nothing is written', async () => {
      const m = makeTx({
        withCalculated: true,
        rows: [
          row({ resultParamId: 'prm-glu', observed1: '95', unit: 'mg/dL' }),
          row({
            resultParamId: 'prm-glu2',
            observed1: '190',
            source: 'CALCULATED',
          }),
        ],
        validatedAt: VALIDATED,
      });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      expect(auditRows(m.tx)).toHaveLength(0);
    });

    it('a calculated value the technician took over by hand is left alone by the analyzer: no calculated entry', async () => {
      const m = makeTx({
        withCalculated: true,
        rows: [
          row({ resultParamId: 'prm-glu', observed1: '88', unit: 'mg/dL' }),
          row({
            resultParamId: 'prm-glu2',
            observed1: '999',
            source: 'MANUAL',
          }),
        ],
        validatedAt: VALIDATED,
      });
      await makeService(m.tx).submitResult(adapter, BODY, null);
      const rows = auditRows(m.tx);
      expect(rows.some((r) => r.notes!.includes('Glucose x2'))).toBe(false);
      expect(m.store.get('prm-glu2')!.observed1).toBe('999');
    });
  });

  it('a typed value the analyzer replaced keeps its existing entry and is NOT written a second time', async () => {
    const m = makeTx({
      rows: [
        row({
          resultParamId: 'prm-glu',
          observed1: '120',
          unit: 'mg/dL',
          source: 'MANUAL',
        }),
      ],
      validatedAt: VALIDATED,
    });
    await makeService(m.tx).submitResult(adapter, BODY, null);
    const all = (
      m.tx.labReportHistory.create.mock.calls as unknown as Array<
        [{ data: Record<string, string> }]
      >
    ).map((c) => c[0].data.action);
    expect(all).toEqual(['ANALYZER_REPLACED_MANUAL_VALUE']);
  });

  it('a failed write: the request fails and no audit entry is written (the whole transaction is one unit)', async () => {
    const m = makeTx({
      rows: [row({ resultParamId: 'prm-glu', observed1: '88' })],
      validatedAt: VALIDATED,
      failOnUpsert: true,
    });
    await expect(
      makeService(m.tx).submitResult(adapter, BODY, null),
    ).rejects.toThrow();
    // The entry is only written AFTER the values and the recalculation succeeded, inside the same transaction.
    expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('a report that moved on while the analyzer waited (not fillable): nothing is written', async () => {
    const m = makeTx({
      rows: [row({ resultParamId: 'prm-glu', observed1: '88' })],
      validatedAt: VALIDATED,
    });
    m.tx.labReport.findMany.mockResolvedValue([
      {
        id: 'rep1',
        status: 'VALIDATION_PENDING',
        isLocked: false,
        validatedAt: VALIDATED,
      },
    ]);
    await makeService(m.tx).submitResult(adapter, BODY, null);
    expect(m.tx.labReportResultValue.upsert).not.toHaveBeenCalled();
    expect(m.tx.labReportHistory.create).not.toHaveBeenCalled();
  });
});
