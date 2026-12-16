import {
  AbnormalFlag,
  LabReportFreezeSource,
  LabReportStatus,
  ParameterType,
  Prisma,
  ResultType,
} from '@prisma/client';
import { LabReportService } from './lab-report.service';
import { InvalidLabReportTransitionException } from './exceptions/lab-report.exceptions';

/**
 * `validate()` is the only route into a printable status, so it is where a report's print is frozen:
 * in the SAME transaction as the status change, after a status re-check under the row lock. Reopening
 * the report (Edit Report, Error Reported) drops the freeze again.
 */
jest.setTimeout(30_000);

const T = 't1';
const NOW_UPDATED = new Date('2026-11-01T10:00:00.000Z');

function build(opts: {
  /** Return this many readings of parameter p1 instead of the default two. */
  many?: number;
  status?: LabReportStatus;
  lockedStatus?: LabReportStatus;
  params?: Array<Record<string, unknown>>;
  /** W3: the report's own texts and its order line (test / panel / direct name). */
  report?: Record<string, unknown>;
  /** W3: the linked master test's texts; null = no live master test (deleted or none). */
  master?: Record<string, unknown> | null;
}) {
  const order: string[] = [];
  const status = opts.status ?? LabReportStatus.VALIDATION_PENDING;
  const tx = {
    labReport: {
      findUnique: jest.fn(() =>
        Promise.resolve({ status: opts.lockedStatus ?? status }),
      ),
      // W3: what the content freeze reads from the report itself
      findFirst: jest.fn().mockResolvedValue({
        labTestId: 'lt1',
        usefulFor: null,
        interpretationOfResults: null,
        limitations: null,
        remarks: null,
        references: null,
        orderItem: {
          direct: null,
          branchLabTest: { testName: 'Glucose Fasting' },
          branchLabPanel: null,
        },
        ...opts.report,
      }),
      update: jest.fn((a: unknown) => {
        order.push('status');
        return Promise.resolve(a);
      }),
    },
    labReportNote: { create: jest.fn() },
    labReportResultValue: {
      findMany: jest.fn().mockResolvedValue(
        opts.many
          ? Array.from({ length: opts.many }, (_x, i) => ({
              id: `m${i}`,
              resultParamId: 'p1',
              observed1: '150',
              observed2: null,
              flagOption: 'DEFAULT',
              highlightLogic: null,
              referenceRangeId: 'rr1',
            }))
          : [
              {
                id: 'v1',
                resultParamId: 'p1',
                observed1: '150',
                observed2: null,
                flagOption: 'DEFAULT',
                highlightLogic: null,
                referenceRangeId: 'rr1',
                updatedAt: NOW_UPDATED,
              },
              {
                id: 'v2',
                resultParamId: 'gone',
                observed1: '5',
                observed2: null,
                flagOption: 'DEFAULT',
                highlightLogic: null,
                referenceRangeId: null,
                updatedAt: NOW_UPDATED,
              },
            ],
      ),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    labTest: {
      findFirst: jest.fn().mockResolvedValue(
        opts.master === undefined
          ? {
              usefulFor: 'master useful',
              interpretationOfResults: 'master interpretation',
              limitations: null,
              remarks: 'master remarks',
              references: 'master references',
            }
          : opts.master,
      ),
    },
    labReportFrozenContent: {
      upsert: jest.fn((_a: unknown) => {
        order.push('content');
        return Promise.resolve({});
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    // the freeze is ONE batched statement: $executeRaw`UPDATE ... unnest(${ids}, ${snapshots}) ...`
    $executeRaw: jest.fn((..._args: unknown[]) => {
      order.push('freeze');
      return Promise.resolve(1);
    }),
    labTestResultParam: {
      findMany: jest.fn().mockResolvedValue(
        opts.params ?? [
          {
            id: 'p1',
            parameterName: 'Glucose',
            groupName: 'Chem',
            sortOrder: 2,
            resultType: ResultType.QUANTITATIVE,
            abnormalFlagLogic: AbnormalFlag.ITALIC,
            notes: 'n',
            parameterCode: 'GLU',
            parameterType: ParameterType.MEASURED,
          },
        ],
      ),
    },
    labTestReferenceRange: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'rr1', lowerLimit: 70, upperLimit: 110 }]),
    },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  const warn = jest.fn();
  Object.assign(svc, {
    logger: { warn, log: jest.fn() },
    requireBranch: (b: string) => b,
    requireReport: jest.fn().mockResolvedValue({ id: 'r1', status }),
    tatService: {
      resolveReportingDeferral: jest
        .fn()
        .mockResolvedValue({ deferredUntil: null }),
    },
    lockReportForWrite: jest.fn().mockResolvedValue(undefined),
    recordHistory: jest.fn().mockResolvedValue(undefined),
    endLiveVersion: jest.fn().mockResolvedValue(undefined),
    prisma: {
      withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    },
  });
  return { svc, tx, order, warn };
}

/** What the batched freeze statement was given: the reading ids and their snapshots (parsed). */
const frozenBy = (tx: { $executeRaw: jest.Mock }) => {
  const call = tx.$executeRaw.mock.calls[0] as unknown as [
    TemplateStringsArray,
    string[],
    string[],
    string,
  ];
  return {
    sql: call[0].join('?'),
    ids: call[1],
    snapshots: call[2].map((x) => JSON.parse(x) as Record<string, unknown>),
    tenantId: call[3],
  };
};

describe('validate() freezes the print', () => {
  it('freezes every reading BEFORE the status becomes Result Done, inside the one transaction', async () => {
    const { svc, tx, order } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    // the readings, then the test name and texts, then the status: all in the one transaction
    expect(order).toEqual(['freeze', 'content', 'status']);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const f = frozenBy(tx);
    expect(f.ids).toEqual(['v1']);
    expect(f.tenantId).toBe(T);
    expect(f.snapshots[0]).toMatchObject({
      v: 1,
      name: 'Glucose',
      group: 'Chem',
      order: 2,
      o1: { style: AbnormalFlag.ITALIC, abnormal: true },
    });
  });

  it('W2: each snapshot carries where it came from, when, and the parameter code and type, and stays version 1', async () => {
    const { svc, tx } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    const snap = frozenBy(tx).snapshots[0]!;
    expect(snap).toMatchObject({
      v: 1,
      src: LabReportFreezeSource.VALIDATE,
      code: 'GLU',
      ptype: ParameterType.MEASURED,
    });
    expect(Number.isNaN(Date.parse(snap.at as string))).toBe(false);
  });

  it('is ONE statement however many readings there are (no round trip per reading)', async () => {
    const { svc, tx } = build({ many: 400 });
    await svc.validate('r1', T, 'b1', 'actor');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(frozenBy(tx).ids.length).toBe(400);
  });

  it('does not touch updated_at (freezing is not an edit of the reading) and is scoped to the tenant', async () => {
    const { svc, tx } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    const f = frozenBy(tx);
    expect(f.sql).not.toMatch(/updated_at/i);
    expect(f.sql).toMatch(/tenant_id/);
  });

  it('a reading whose parameter no longer exists is left unfrozen, with a warning, and the validate still succeeds', async () => {
    const { svc, tx, warn } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    expect(frozenBy(tx).ids).toEqual(['v1']); // v1 only, not v2
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gone'));
  });

  it('a status that changed under the lock (another validate or an Edit Report won) is refused and NOTHING is written', async () => {
    const { svc, tx } = build({ lockedStatus: LabReportStatus.RESULT_DONE });
    await expect(svc.validate('r1', T, 'b1', 'actor')).rejects.toBeInstanceOf(
      InvalidLabReportTransitionException,
    );
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.labReport.update).not.toHaveBeenCalled();
  });

  it('a validate from a status that does not allow it is refused before any transaction', async () => {
    const { svc, tx } = build({ status: LabReportStatus.PENDING });
    await expect(svc.validate('r1', T, 'b1', 'actor')).rejects.toBeInstanceOf(
      InvalidLabReportTransitionException,
    );
    expect(tx.labReportResultValue.findMany).not.toHaveBeenCalled();
  });

  it('a report with no readings validates without freezing any reading, but still freezes its content', async () => {
    const { svc, tx } = build({});
    tx.labReportResultValue.findMany.mockResolvedValueOnce([]);
    await svc.validate('r1', T, 'b1', 'actor');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.upsert).toHaveBeenCalledTimes(1);
    expect(tx.labReport.update).toHaveBeenCalledTimes(1);
  });
});

/** What the content freeze wrote (the `create` payload of the upsert). */
const frozenContentOf = (tx: {
  labReportFrozenContent: { upsert: jest.Mock };
}) =>
  (
    tx.labReportFrozenContent.upsert.mock.calls[0] as [
      {
        where: unknown;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      },
    ]
  )[0];

describe('validate() freezes the test name and the five texts (W3)', () => {
  it('stores the printed test name and the five master texts, once per report, as written by Validate', async () => {
    const { svc, tx } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    const call = frozenContentOf(tx);
    expect(call.where).toEqual({ labReportId: 'r1' });
    expect(call.create).toMatchObject({
      tenantId: T,
      labReportId: 'r1',
      testName: 'Glucose Fasting',
      usefulFor: 'master useful',
      interpretationOfResults: 'master interpretation',
      remarks: 'master remarks',
      references: 'master references',
      src: LabReportFreezeSource.VALIDATE,
      deletedAt: null,
    });
    expect(call.create.frozenAt).toBeInstanceOf(Date);
  });

  it('a text that was EMPTY at validation is frozen as null (never filled from anywhere else)', async () => {
    const { svc, tx } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    expect(frozenContentOf(tx).create.limitations).toBeNull();
  });

  it("the technician's own text beats the master text, per field; the other fields keep the master text", async () => {
    const { svc, tx } = build({
      report: { usefulFor: 'my useful', remarks: 'my remarks' },
    });
    await svc.validate('r1', T, 'b1', 'actor');
    expect(frozenContentOf(tx).create).toMatchObject({
      usefulFor: 'my useful',
      remarks: 'my remarks',
      interpretationOfResults: 'master interpretation',
      references: 'master references',
    });
  });

  it('a deleted or missing master test freezes the texts as empty and the validate still succeeds', async () => {
    const { svc, tx } = build({ master: null });
    await svc.validate('r1', T, 'b1', 'actor');
    expect(frozenContentOf(tx).create).toMatchObject({
      usefulFor: null,
      interpretationOfResults: null,
      limitations: null,
      remarks: null,
      references: null,
    });
    expect(tx.labReport.update).toHaveBeenCalledTimes(1);
  });

  it('the master is looked up the way the screen does: the linked test by id, not deleted', async () => {
    const { svc, tx } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    expect(tx.labTest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'lt1', deletedAt: null } }),
    );
  });

  it.each([
    [
      'a panel line prints the panel name',
      {
        orderItem: {
          direct: null,
          branchLabTest: null,
          branchLabPanel: { panelName: 'Lipid Panel' },
        },
      },
      'Lipid Panel',
    ],
    [
      'a direct entry prints its own name',
      {
        orderItem: {
          direct: 'Free text test',
          branchLabTest: null,
          branchLabPanel: null,
        },
      },
      'Free text test',
    ],
    [
      'no name at all freezes an empty name (what the print shows)',
      {
        orderItem: { direct: null, branchLabTest: null, branchLabPanel: null },
      },
      '',
    ],
  ])('%s', async (_n, report, expected) => {
    const { svc, tx } = build({ report });
    await svc.validate('r1', T, 'b1', 'actor');
    expect(frozenContentOf(tx).create.testName).toBe(expected);
  });

  it('a validate that loses the status race writes no content either', async () => {
    const { svc, tx } = build({ lockedStatus: LabReportStatus.RESULT_DONE });
    await svc.validate('r1', T, 'b1', 'actor').catch(() => undefined);
    expect(tx.labReportFrozenContent.upsert).not.toHaveBeenCalled();
  });

  it('the upsert revives a row an earlier clear soft-deleted (update clears deletedAt)', async () => {
    const { svc, tx } = build({});
    await svc.validate('r1', T, 'b1', 'actor');
    expect(frozenContentOf(tx).update.deletedAt).toBeNull();
  });
});

describe('Reject and Re-Run paths (W3 lifecycle)', () => {
  it('Reject from PROVISIONAL (it was frozen when released) clears the snapshots and the frozen content', async () => {
    const { svc, tx } = build({ status: LabReportStatus.PROVISIONAL });
    await svc.reject('r1', T, 'b1', 'actor', 'wrong sample');
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { printSnapshot: Prisma.DbNull } }),
    );
    expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledTimes(1);
  });

  it('Reject from VALIDATION_PENDING (nothing is frozen yet) clears nothing', async () => {
    const { svc, tx } = build({ status: LabReportStatus.VALIDATION_PENDING });
    await svc.reject('r1', T, 'b1', 'actor', 'wrong sample');
    expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.updateMany).not.toHaveBeenCalled();
  });

  it('Validate -> Edit Report -> Validate: the second validate writes the record again from that day (upsert, deletedAt cleared)', async () => {
    const first = build({});
    await first.svc.validate('r1', T, 'b1', 'actor');
    const again = build({
      master: {
        usefulFor: 'master changed meanwhile',
        interpretationOfResults: null,
        limitations: null,
        remarks: null,
        references: null,
      },
    });
    await again.svc.validate('r1', T, 'b1', 'actor');
    const call = again.tx.labReportFrozenContent.upsert.mock.calls[0] as [
      { create: Record<string, unknown>; update: Record<string, unknown> },
    ];
    expect(call[0].update).toMatchObject({
      usefulFor: 'master changed meanwhile',
      deletedAt: null,
    });
  });
});

describe('reopening a report drops the freeze', () => {
  it('Edit Report clears the frozen decision of its readings AND its frozen content, then sets the status', async () => {
    const { svc, tx, order } = build({ status: LabReportStatus.RESULT_DONE });
    await svc.editReport('r1', T, 'b1', 'actor');
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith({
      where: {
        labReportId: { in: ['r1'] },
        tenantId: T,
        printSnapshot: { not: Prisma.DbNull },
      },
      data: { printSnapshot: Prisma.DbNull },
    });
    expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledWith({
      where: { labReportId: { in: ['r1'] }, tenantId: T, deletedAt: null },
      data: { deletedAt: expect.any(Date) as unknown },
    });
    expect(order).toEqual(['status']);
  });

  it('Error Reported clears both too', async () => {
    const { svc, tx } = build({ status: LabReportStatus.PUBLISHED });
    await svc.errorReported('r1', T, 'b1', 'actor', 'wrong patient');
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { printSnapshot: Prisma.DbNull } }),
    );
    expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledTimes(1);
  });

  it("Edit Report keeps the technician's own texts: only the frozen record is cleared, no override column is written", async () => {
    const { svc, tx } = build({ status: LabReportStatus.RESULT_DONE });
    await svc.editReport('r1', T, 'b1', 'actor');
    expect(tx.labReport.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { status: LabReportStatus.SAVED },
    });
  });
});
