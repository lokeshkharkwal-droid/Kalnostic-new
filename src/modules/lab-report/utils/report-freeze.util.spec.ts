import {
  AbnormalFlag,
  LabReportFreezeSource,
  ParameterType,
  Prisma,
  ResultType,
} from '@prisma/client';
import {
  clearReportFreeze,
  freezeDigest,
  freezeReport,
  loadFrozenContent,
  planFreeze,
} from './report-freeze.util';
import { buildResultPrintSnapshot } from './print-snapshot.util';

/**
 * The one lifecycle for what a finished report freezes (W2 print snapshots + W3 frozen content). The transaction
 * is a recording fake that has ONLY the tables the helper may use: anything else it touched (technician notes,
 * overrides, values) would throw "undefined", so these tests also prove what is NOT written.
 */
const T = 't1';
const NOW = new Date('2026-12-15T06:30:00.000Z');

const param = {
  id: 'p1',
  parameterName: 'Glucose',
  parameterCode: 'GLU',
  parameterType: ParameterType.MEASURED,
  groupName: 'Chem',
  sortOrder: 1,
  resultType: ResultType.QUANTITATIVE,
  abnormalFlagLogic: AbnormalFlag.ITALIC,
  notes: 'n',
};
const reading = (id: string, printSnapshot: unknown = null) => ({
  id,
  resultParamId: 'p1',
  observed1: '150',
  observed2: null,
  flagOption: 'DEFAULT',
  highlightLogic: null,
  referenceRangeId: null,
  printSnapshot,
});
const validSnapshot = () =>
  JSON.parse(
    JSON.stringify(
      buildResultPrintSnapshot(
        param,
        {
          observed1: '1',
          observed2: null,
          flagOption: 'DEFAULT',
          highlightLogic: null,
        },
        undefined,
        {
          src: LabReportFreezeSource.VALIDATE,
          at: new Date('2026-01-01T00:00:00Z'),
        },
      ),
    ),
  ) as unknown;

function fakeTx(readings: unknown[]) {
  return {
    labReportResultValue: {
      findMany: jest.fn().mockResolvedValue(readings),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue([param]) },
    labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
    labReport: {
      findFirst: jest.fn().mockResolvedValue({
        labTestId: 'lt1',
        usefulFor: null,
        interpretationOfResults: null,
        limitations: null,
        remarks: null,
        references: null,
        orderItem: {
          direct: null,
          branchLabTest: { testName: 'Glucose' },
          branchLabPanel: null,
        },
      }),
    },
    labTest: {
      findFirst: jest.fn().mockResolvedValue({
        usefulFor: 'u',
        interpretationOfResults: null,
        limitations: null,
        remarks: null,
        references: null,
      }),
    },
    labReportFrozenContent: {
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
}
type Tx = ReturnType<typeof fakeTx>;
const asTx = (tx: Tx) => tx as unknown as Prisma.TransactionClient;
const snapshotsWritten = (tx: Tx) =>
  (
    tx.$executeRaw.mock.calls[0] as unknown as [unknown, string[], string[]]
  )[2].map((s) => JSON.parse(s) as Record<string, unknown>);

describe('freezeReport, mode refresh (Validate, Provisional release from Validation Pending)', () => {
  it('rewrites every reading, even one that already has a snapshot, with the source and time', async () => {
    const tx = fakeTx([reading('v1', validSnapshot()), reading('v2')]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.RELEASE_PROVISIONAL,
      mode: 'refresh',
      now: NOW,
    });
    const snaps = snapshotsWritten(tx);
    expect(snaps).toHaveLength(2);
    expect(snaps[0]).toMatchObject({
      v: 1,
      src: 'RELEASE_PROVISIONAL',
      at: NOW.toISOString(),
      code: 'GLU',
      ptype: 'MEASURED',
    });
  });

  it('writes the content record once, with the same source and time as the snapshots', async () => {
    const tx = fakeTx([reading('v1')]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.VALIDATE,
      mode: 'refresh',
      now: NOW,
    });
    expect(tx.labReportFrozenContent.upsert).toHaveBeenCalledTimes(1);
    const call = tx.labReportFrozenContent.upsert.mock.calls[0] as [
      { where: unknown; create: Record<string, unknown> },
    ];
    expect(call[0].where).toEqual({ labReportId: 'r1' });
    expect(call[0].create).toMatchObject({
      tenantId: T,
      testName: 'Glucose',
      usefulFor: 'u',
      interpretationOfResults: null,
      src: 'VALIDATE',
      frozenAt: NOW,
    });
  });

  it('a (re)validated report is not approved yet: create AND update both start with no frozen signatories', async () => {
    // The row may be a revived one from an earlier approval (Edit Report soft-deletes it, the next Validate revives it):
    // it must not carry the earlier approval's signatories.
    const tx = fakeTx([reading('v1')]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.VALIDATE,
      mode: 'refresh',
      now: NOW,
    });
    const call = tx.labReportFrozenContent.upsert.mock.calls[0] as [
      { create: Record<string, unknown>; update: Record<string, unknown> },
    ];
    for (const fields of [call[0].create, call[0].update]) {
      expect(fields).toMatchObject({
        signatories: Prisma.DbNull,
        approver: Prisma.DbNull,
        signatoriesFrozenAt: null,
        deletedAt: null,
      });
    }
  });

  it('a report with no readings still gets its content record', async () => {
    const tx = fakeTx([]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.VALIDATE,
      mode: 'refresh',
      now: NOW,
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.upsert).toHaveBeenCalledTimes(1);
  });

  it('a report that no longer resolves writes no content (and does not throw)', async () => {
    const tx = fakeTx([]);
    tx.labReport.findFirst.mockResolvedValue(null);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.VALIDATE,
      mode: 'refresh',
      now: NOW,
    });
    expect(tx.labReportFrozenContent.upsert).not.toHaveBeenCalled();
  });

  it('writes only snapshots and the content record: never a value, an override or a note', async () => {
    const tx = fakeTx([reading('v1')]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.VALIDATE,
      mode: 'refresh',
      now: NOW,
    });
    expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
    // the raw statement sets print_snapshot only
    const sql = (
      tx.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray]
    )[0].join('?');
    expect(sql).toMatch(/SET print_snapshot/);
    expect(sql).not.toMatch(/observed|updated_at/i);
  });
});

describe('freezeReport, mode keep (Provisional release from Result Done: D3b)', () => {
  it('readings that already have a valid snapshot are NOT rewritten', async () => {
    const tx = fakeTx([
      reading('v1', validSnapshot()),
      reading('v2', validSnapshot()),
    ]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.RELEASE_PROVISIONAL,
      mode: 'keep',
      now: NOW,
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('the content record is left exactly as it is: not created, not rewritten (absent stays absent)', async () => {
    const tx = fakeTx([reading('v1', validSnapshot())]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.RELEASE_PROVISIONAL,
      mode: 'keep',
      now: NOW,
    });
    expect(tx.labReportFrozenContent.upsert).not.toHaveBeenCalled();
    expect(tx.labReport.findFirst).not.toHaveBeenCalled();
    expect(tx.labTest.findFirst).not.toHaveBeenCalled();
  });

  it('only a reading with no usable snapshot (an old report, never back-filled) is frozen now', async () => {
    const tx = fakeTx([
      reading('keep-me', validSnapshot()),
      reading('no-snapshot'),
      reading('broken', { v: 7 }),
    ]);
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.RELEASE_PROVISIONAL,
      mode: 'keep',
      now: NOW,
    });
    const ids = (
      tx.$executeRaw.mock.calls[0] as unknown as [unknown, string[]]
    )[1];
    expect(ids).toEqual(['no-snapshot', 'broken']);
  });
});

describe('clearReportFreeze', () => {
  it('clears the snapshots and soft-deletes the content record of every named report, in this tenant', async () => {
    const tx = fakeTx([]);
    await clearReportFreeze(asTx(tx), T, ['r1', 'r2']);
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith({
      where: {
        labReportId: { in: ['r1', 'r2'] },
        tenantId: T,
        printSnapshot: { not: Prisma.DbNull },
      },
      data: { printSnapshot: Prisma.DbNull },
    });
    expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledWith({
      where: {
        labReportId: { in: ['r1', 'r2'] },
        tenantId: T,
        deletedAt: null,
      },
      data: { deletedAt: expect.any(Date) as unknown },
    });
  });

  it('soft-deletes (never a hard delete) and touches nothing else', async () => {
    const tx = fakeTx([]);
    await clearReportFreeze(asTx(tx), T, ['r1']);
    expect(tx.labReportFrozenContent).not.toHaveProperty('delete');
    expect(tx.labReport.findFirst).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('no report ids means no query at all', async () => {
    const tx = fakeTx([]);
    await clearReportFreeze(asTx(tx), T, []);
    expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.updateMany).not.toHaveBeenCalled();
  });
});

describe('loadFrozenContent', () => {
  it('asks for the live record of this report in this tenant only', async () => {
    const tx = fakeTx([]);
    await loadFrozenContent(tx as never, T, 'r1');
    expect(tx.labReportFrozenContent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { labReportId: 'r1', tenantId: T, deletedAt: null },
      }),
    );
  });
  it('returns null when there is none (a report finished before W3)', async () => {
    const tx = fakeTx([]);
    expect(await loadFrozenContent(tx as never, T, 'r1')).toBeNull();
  });
});

/**
 * Follow-up: the plan is the read-only half of a freeze, and its digest is what the Provisional release compares
 * before and inside its transaction to detect a Master Data edit in between.
 */
describe('planFreeze and freezeDigest', () => {
  const plan = (tx: Tx, at = NOW, mode: 'refresh' | 'keep' = 'refresh') =>
    planFreeze(tx as unknown as Prisma.TransactionClient, T, 'r1', {
      src: LabReportFreezeSource.VALIDATE,
      at,
      mode,
    });

  it('writes nothing: it only reads (the fake has no write for the snapshots to hide behind)', async () => {
    const tx = fakeTx([reading('v1')]);
    await plan(tx);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.upsert).not.toHaveBeenCalled();
  });

  it('two plans of the same data have the same digest even when taken at different times', async () => {
    const a = freezeDigest(await plan(fakeTx([reading('v1')]), NOW));
    const b = freezeDigest(
      await plan(fakeTx([reading('v1')]), new Date('2027-01-01T00:00:00Z')),
    );
    expect(a).toBe(b);
  });

  it('the digest does not depend on the order the readings come back in', async () => {
    const a = freezeDigest(await plan(fakeTx([reading('v1'), reading('v2')])));
    const b = freezeDigest(await plan(fakeTx([reading('v2'), reading('v1')])));
    expect(a).toBe(b);
  });

  it('the digest changes when a parameter name, a text or the test name changes', async () => {
    const base = freezeDigest(await plan(fakeTx([reading('v1')])));
    const renamedParam = fakeTx([reading('v1')]);
    renamedParam.labTestResultParam.findMany.mockResolvedValue([
      { ...param, parameterName: 'Glucose (new)' },
    ]);
    expect(freezeDigest(await plan(renamedParam))).not.toBe(base);
    const newText = fakeTx([reading('v1')]);
    newText.labTest.findFirst.mockResolvedValue({
      usefulFor: 'edited',
      interpretationOfResults: null,
      limitations: null,
      remarks: null,
      references: null,
    });
    expect(freezeDigest(await plan(newText))).not.toBe(base);
    const renamedTest = fakeTx([reading('v1')]);
    const row = (await renamedTest.labReport.findFirst()) as Record<
      string,
      unknown
    >;
    renamedTest.labReport.findFirst.mockResolvedValue({
      ...row,
      orderItem: {
        direct: null,
        branchLabTest: { testName: 'Glucose (renamed)' },
        branchLabPanel: null,
      },
    });
    expect(freezeDigest(await plan(renamedTest))).not.toBe(base);
  });

  it('keep mode plans no content and only the readings that have no valid snapshot', async () => {
    const p = await plan(
      fakeTx([reading('old', validSnapshot()), reading('fresh', null)]),
      NOW,
      'keep',
    );
    expect(p.content).toBeNull();
    expect(p.readings.map((r) => r.id)).toEqual(['fresh']);
  });

  it('the guard sees the digest BEFORE anything is written, and throwing from it writes nothing', async () => {
    const tx = fakeTx([reading('v1')]);
    const guard = jest.fn((): void => {
      throw new Error('stop');
    });
    await expect(
      freezeReport(asTx(tx), T, 'r1', {
        src: LabReportFreezeSource.RELEASE_PROVISIONAL,
        mode: 'refresh',
        now: NOW,
        guard,
      }),
    ).rejects.toThrow('stop');
    expect(guard).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/));
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.labReportFrozenContent.upsert).not.toHaveBeenCalled();
  });

  it('the digest the guard receives equals the digest of a plain plan of the same data', async () => {
    const tx = fakeTx([reading('v1')]);
    let seen = '';
    await freezeReport(asTx(tx), T, 'r1', {
      src: LabReportFreezeSource.RELEASE_PROVISIONAL,
      mode: 'refresh',
      now: NOW,
      guard: (d) => {
        seen = d;
      },
    });
    expect(seen).toBe(freezeDigest(await plan(fakeTx([reading('v1')]))));
  });
});
