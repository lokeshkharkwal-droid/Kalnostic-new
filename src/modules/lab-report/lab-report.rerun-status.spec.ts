import { LabReportStatus, Prisma, SampleStatus } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import { ReRunService } from './re-run.service';
import { LAB_REPORT_ALLOWED_FROM } from './entities/lab-report.entity';
import {
  LabReportLockedException,
  LabReportRerunNotAllowedException,
  LabReportRerunRequiredException,
} from './exceptions/lab-report.exceptions';
import { assertReportWritable } from './utils/sent-out-report.util';
import {
  findReportTubes,
  findSampleMismatches,
} from '../accession/utils/sample-match.util';

// The match rule has its own spec; here it says which tubes are out of date.
jest.mock('../accession/utils/sample-match.util', () => ({
  ...jest.requireActual<object>('../accession/utils/sample-match.util'),
  findSampleMismatches: jest.fn(),
  findReportTubes: jest.fn(),
}));
beforeEach(() => {
  jest.mocked(findReportTubes).mockReset().mockResolvedValue([]);
  jest.mocked(findSampleMismatches).mockReset().mockResolvedValue(new Map());
});

// The write locks (sent out / cancelled order / awaiting sample) have their own spec.
jest.mock('./utils/sent-out-report.util', () => ({
  ...jest.requireActual<typeof import('./utils/sent-out-report.util')>(
    './utils/sent-out-report.util',
  ),
  assertReportWritable: jest.fn(),
}));
beforeEach(() => {
  jest.mocked(assertReportWritable).mockReset().mockResolvedValue(undefined);
});

/**
 * Re-run is allowed only from Result Done, Result Rejected and Error Reported (the manager's rule):
 *  - from Validation Pending the result is rejected first;
 *  - from Approved or Published an error is reported first;
 *  - Pending, Partial Pending and Saved have nothing to re-run.
 * The server enforces it, not only the screen, and re-checks the status after taking the row lock.
 */
const ALLOWED: LabReportStatus[] = [
  LabReportStatus.RESULT_DONE,
  LabReportStatus.PROVISIONAL,
  LabReportStatus.RESULT_REJECTED,
  LabReportStatus.ERROR_REPORTED,
];
const REFUSED = Object.values(LabReportStatus).filter(
  (s) => !ALLOWED.includes(s),
);

function makeService(
  status: LabReportStatus,
  opts: { freshStatus?: LabReportStatus; locked?: boolean } = {},
) {
  const tx = {
    labReportResultValue: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({}),
    },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue([]) },
    labReportParameterNote: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportOverallResult: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportFrozenContent: { updateMany: jest.fn().mockResolvedValue({}) },
    labReport: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ status: opts.freshStatus ?? status }),
      update: jest.fn().mockResolvedValue({ id: 'r1' }),
    },
  };
  const recordHistory = jest.fn().mockResolvedValue(undefined);
  const withTenant = jest.fn(
    (_t: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  );
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  Object.assign(svc, {
    lockReportForWrite: jest.fn().mockResolvedValue(undefined),
    recordHistory,
    prisma: {
      labReport: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'r1',
          status,
          isLocked: opts.locked ?? false,
        }),
      },
      withTenant,
    },
  });
  return { svc, tx, recordHistory, withTenant };
}

describe('the allowed statuses for a Re-run', () => {
  it('are exactly Result Done, Provisional, Result Rejected and Error Reported', () => {
    expect([...LAB_REPORT_ALLOWED_FROM.reRun].sort()).toEqual(
      [...ALLOWED].sort(),
    );
  });
});

describe('LabReportService.resetForRerun — status rule', () => {
  it.each(ALLOWED)('%s: the report goes back to Pending', async (status) => {
    const { svc, tx, recordHistory } = makeService(status);
    await svc.resetForRerun('r1', 't1', 'b1', 'p1');
    expect(tx.labReport.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: LabReportStatus.PENDING,
        }) as Record<string, unknown>,
      }),
    );
    // the history names the status the report really had
    expect(recordHistory).toHaveBeenCalledWith(
      tx,
      't1',
      'r1',
      status,
      LabReportStatus.PENDING,
      're_run',
      'p1',
      undefined, // no note: this report had no value to keep
    );
  });

  it.each(ALLOWED)(
    'W3: %s: a Re-run clears the frozen content and the print snapshots of the report',
    async (status) => {
      const { svc, tx } = makeService(status);
      await svc.resetForRerun('r1', 't1', 'b1', 'p1');
      expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledWith({
        where: { labReportId: { in: ['r1'] }, tenantId: 't1', deletedAt: null },
        data: { deletedAt: expect.any(Date) as Date },
      });
      expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith({
        where: {
          labReportId: { in: ['r1'] },
          tenantId: 't1',
          printSnapshot: { not: Prisma.DbNull },
        },
        data: { printSnapshot: Prisma.DbNull },
      });
    },
  );

  describe('the Audit Trail keeps the values a Re-run clears', () => {
    const reading = (id: string, o1: string | null, extra = {}) => ({
      labReportId: 'r1',
      resultParamId: id,
      observed1: o1,
      observed2: null,
      unit: 'g/dL',
      methodology: null,
      referenceDisplay: null,
      source: 'MANUAL',
      printSnapshot: null,
      ...extra,
    });
    const noteOf = (recordHistory: jest.Mock) =>
      (recordHistory.mock.calls[0] as unknown[])[7];

    it('lists each value that had one, with its name and unit, in the re_run line', async () => {
      const { svc, tx, recordHistory } = makeService(
        LabReportStatus.RESULT_DONE,
      );
      tx.labReportResultValue.findMany.mockResolvedValue([
        reading('a', '9.5'),
        reading('b', '250', { unit: '10^3/uL' }),
        reading('c', null), // an empty row: nothing to keep
      ]);
      tx.labTestResultParam.findMany.mockResolvedValue([
        { id: 'a', parameterName: 'Hemoglobin' },
        { id: 'b', parameterName: 'Platelets' },
        { id: 'c', parameterName: 'Other' },
      ]);
      await svc.resetForRerun('r1', 't1', 'b1', 'p1');
      expect(noteOf(recordHistory)).toBe(
        'Results cleared by Re-run — Hemoglobin: 9.5 g/dL; Platelets: 250 10^3/uL',
      );
    });

    it('reads the values BEFORE it clears them, under the row lock', async () => {
      const { svc, tx } = makeService(LabReportStatus.RESULT_DONE);
      await svc.resetForRerun('r1', 't1', 'b1', 'p1');
      const read =
        tx.labReportResultValue.findMany.mock.invocationCallOrder[0]!;
      const clear =
        tx.labReportResultValue.updateMany.mock.invocationCallOrder[0]!;
      expect(read).toBeLessThan(clear);
      expect(
        (
          tx.labReportResultValue.findMany.mock.calls[0] as [{ where: object }]
        )[0].where,
      ).toEqual({
        labReportId: { in: ['r1'] },
        tenantId: 't1',
        deletedAt: null,
      });
    });

    it('prefers the name frozen with the reading (what the report showed) over the live one', async () => {
      const { svc, tx, recordHistory } = makeService(
        LabReportStatus.RESULT_DONE,
      );
      const snapshot = {
        v: 1,
        o1: { style: null, label: null, abnormal: false },
        o2: { style: null, label: null, abnormal: false },
        name: 'Hemoglobin',
        group: '',
        order: 1,
        type: 'QUANTITATIVE',
        note: null,
      };
      tx.labReportResultValue.findMany.mockResolvedValue([
        reading('a', '9.5', { printSnapshot: snapshot }),
      ]);
      tx.labTestResultParam.findMany.mockResolvedValue([
        { id: 'a', parameterName: 'Hemoglobin RENAMED' },
      ]);
      await svc.resetForRerun('r1', 't1', 'b1', 'p1');
      expect(noteOf(recordHistory)).toBe(
        'Results cleared by Re-run — Hemoglobin: 9.5 g/dL',
      );
    });

    it('writes no note when no reading had a value (the line stays as it was)', async () => {
      const { svc, tx, recordHistory } = makeService(
        LabReportStatus.RESULT_REJECTED,
      );
      tx.labReportResultValue.findMany.mockResolvedValue([reading('a', null)]);
      await svc.resetForRerun('r1', 't1', 'b1', 'p1');
      expect(noteOf(recordHistory)).toBeUndefined();
    });

    it('still lists the value of a parameter that no longer exists (by its id)', async () => {
      const { svc, tx, recordHistory } = makeService(
        LabReportStatus.ERROR_REPORTED,
      );
      tx.labReportResultValue.findMany.mockResolvedValue([
        reading('gone', '7'),
      ]);
      await svc.resetForRerun('r1', 't1', 'b1', 'p1');
      expect(noteOf(recordHistory)).toBe(
        'Results cleared by Re-run — gone: 7 g/dL',
      );
    });
  });

  it('a Re-run starts the Default / Highlight / Not Highlight choice over, so an old Not Highlight cannot hide the next abnormal value', async () => {
    const { svc, tx } = makeService(LabReportStatus.RESULT_DONE);
    await svc.resetForRerun('r1', 't1', 'b1', 'p1');
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith({
      where: { labReportId: 'r1', deletedAt: null },
      data: {
        deletedAt: expect.any(Date) as Date,
        flagOption: 'DEFAULT',
        highlightLogic: null,
        printSnapshot: Prisma.DbNull,
      },
    });
  });

  it('a Re-run also clears the Overall Result (the old comment must not print next to the new values)', async () => {
    const { svc, tx } = makeService(LabReportStatus.RESULT_DONE);
    await svc.resetForRerun('r1', 't1', 'b1', 'p1');
    expect(tx.labReportOverallResult.updateMany).toHaveBeenCalledWith({
      where: { labReportId: 'r1', deletedAt: null },
      data: { deletedAt: expect.any(Date) as Date },
    });
  });

  it.each(REFUSED)(
    '%s: refused with LAB_REPORT_RERUN_NOT_ALLOWED and nothing is written',
    async (status) => {
      const { svc, tx, withTenant } = makeService(status);
      const err: unknown = await svc
        .resetForRerun('r1', 't1', 'b1', 'p1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LabReportRerunNotAllowedException);
      expect(err).toMatchObject({
        errorCode: 'LAB_REPORT_RERUN_NOT_ALLOWED',
      });
      expect(withTenant).not.toHaveBeenCalled();
      expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
      expect(tx.labReport.update).not.toHaveBeenCalled();
    },
  );

  it('tells the technician what to do first, by status', async () => {
    const message = async (status: LabReportStatus): Promise<string> => {
      const err = (await makeService(status)
        .svc.resetForRerun('r1', 't1', 'b1', 'p1')
        .catch((e: unknown) => e)) as LabReportRerunNotAllowedException;
      // the text the screen shows is the one in the response body
      return (err.getResponse() as { error: { message: string } }).error
        .message;
    };
    expect(await message(LabReportStatus.VALIDATION_PENDING)).toContain(
      'Reject the result first',
    );
    expect(await message(LabReportStatus.APPROVED)).toContain('Error Reported');
    expect(await message(LabReportStatus.PUBLISHED)).toContain(
      'Error Reported',
    );
    expect(await message(LabReportStatus.SAVED)).toContain('Result Done');
  });

  it('a report approved a moment ago (after the first read) is not wiped', async () => {
    const { svc, tx } = makeService(LabReportStatus.RESULT_DONE, {
      freshStatus: LabReportStatus.APPROVED,
    });
    await expect(
      svc.resetForRerun('r1', 't1', 'b1', 'p1'),
    ).rejects.toBeInstanceOf(LabReportRerunNotAllowedException);
    expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
    expect(tx.labReport.update).not.toHaveBeenCalled();
  });

  it('a locked report is still refused as locked (the lock reason comes first)', async () => {
    const { svc } = makeService(LabReportStatus.SAVED, { locked: true });
    await expect(
      svc.resetForRerun('r1', 't1', 'b1', 'p1'),
    ).rejects.toBeInstanceOf(LabReportLockedException);
  });
});

describe('ReRunService.raise — nothing is recorded for a refused Re-run', () => {
  function makeRaise(resetRejects: boolean) {
    const create = jest.fn().mockResolvedValue({ id: 'rr1' });
    const resetForRerun = resetRejects
      ? jest
          .fn()
          .mockRejectedValue(
            new LabReportRerunNotAllowedException('r1', 'APPROVED', ALLOWED),
          )
      : // The real reset runs the request's writes inside its own transaction.
        jest.fn(
          async (
            _id: string,
            _tenant: string,
            _branch: string,
            _actor: string,
            withinTx?: (tx: unknown) => Promise<void>,
          ) => withinTx?.({ reRunRequest: { create } }),
        );
    const recordWorklistHistory = jest.fn().mockResolvedValue(undefined);
    const svc = new ReRunService(
      {
        labReport: {
          findFirst: jest.fn().mockResolvedValue({ id: 'r1' }),
        },
      } as never,
      {
        resetForRerun,
        recordRerunRequestedInTx: recordWorklistHistory,
      } as never,
    );
    return { svc, create, resetForRerun, recordWorklistHistory };
  }

  it('a refused reset creates no Re-run request and no history line', async () => {
    const { svc, create, recordWorklistHistory } = makeRaise(true);
    await expect(
      svc.raise('r1', 't1', 'b1', 'p1', { notes: 'x' }),
    ).rejects.toBeInstanceOf(LabReportRerunNotAllowedException);
    expect(create).not.toHaveBeenCalled();
    expect(recordWorklistHistory).not.toHaveBeenCalled();
  });

  it('an allowed reset creates the request', async () => {
    const { svc, create } = makeRaise(false);
    await svc.raise('r1', 't1', 'b1', 'p1', { notes: 'x' });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('LabReportService.resetForRerun — the Sample Name of the test was changed after collection', () => {
  const tubeAt = (
    over: Partial<{ status: SampleStatus; sourceTransferId: string }> = {},
  ) => ({
    id: 's1',
    status: SampleStatus.ACCEPTED,
    sourceTransferId: null,
    ...over,
  });
  const names = {
    sampleId: 's1',
    accessionNo: 'ACC-1',
    barcode: '10001',
    testName: 'Glucose',
    oldName: 'Serum-Gel',
    required: {
      labTestSampleId: 'def-2',
      sampleNameId: 'n2',
      sampleName: 'WB-EDTA',
      sampleTypeId: null,
      sampleType: null,
      containerType: null,
    },
  };

  it('is refused with "No Sample Assigned" and wipes nothing', async () => {
    jest.mocked(findReportTubes).mockResolvedValue([tubeAt()]);
    jest
      .mocked(findSampleMismatches)
      .mockResolvedValue(new Map([['s1', names]]));
    const { svc, tx } = makeService(LabReportStatus.RESULT_DONE);
    await expect(
      svc.resetForRerun('r1', 't1', 'b1', 'p1'),
    ).rejects.toMatchObject({
      errorCode: 'NO_SAMPLE_ASSIGNED',
      response: {
        error: {
          message: expect.stringContaining('Assign a new sample') as string,
        },
      },
    });
    expect(tx.labReport.update).not.toHaveBeenCalled();
    expect(tx.labReportResultValue.updateMany).not.toHaveBeenCalled();
  });

  it('a tube received from another branch: the message says to use a fresh sample instead', async () => {
    jest
      .mocked(findReportTubes)
      .mockResolvedValue([tubeAt({ sourceTransferId: 'tr-1' })]);
    jest
      .mocked(findSampleMismatches)
      .mockResolvedValue(new Map([['s1', names]]));
    const { svc } = makeService(LabReportStatus.RESULT_DONE);
    await expect(
      svc.resetForRerun('r1', 't1', 'b1', 'p1'),
    ).rejects.toMatchObject({
      response: {
        error: { message: expect.stringContaining('fresh sample') as string },
      },
    });
  });

  it('a tube that is only waiting to be collected again is not compared', async () => {
    jest
      .mocked(findReportTubes)
      .mockResolvedValue([tubeAt({ status: SampleStatus.REPEAT })]);
    const { svc, tx } = makeService(LabReportStatus.RESULT_DONE);
    await svc.resetForRerun('r1', 't1', 'b1', 'p1');
    expect(findSampleMismatches).toHaveBeenCalledWith(tx, 't1', []);
  });

  it('a Re-run ends the "re-run first" lock of a newly assigned sample', async () => {
    const { svc, tx } = makeService(LabReportStatus.RESULT_DONE);
    await svc.resetForRerun('r1', 't1', 'b1', 'p1');
    const [args] = tx.labReport.update.mock.calls[0] as unknown as [
      { data: Record<string, unknown> },
    ];
    expect(args.data.rerunRequiredAt).toBeNull();
  });
});

describe('LabReportService — a new sample was assigned and the test was not re-run yet', () => {
  type Guard = {
    assertTransitionUnderLock: (
      tx: unknown,
      id: string,
      action: string,
    ) => Promise<unknown>;
  };
  const guard = (rerunRequiredAt: Date | null, status: LabReportStatus) => {
    const svc = Object.create(LabReportService.prototype) as unknown as Guard;
    const row = { status, rerunRequiredAt };
    const tx = {
      labReport: {
        findFirst: jest.fn().mockResolvedValue(row),
        findUnique: jest.fn().mockResolvedValue(row),
      },
    };
    return (action: string) => svc.assertTransitionUnderLock(tx, 'r1', action);
  };

  it.each([
    ['approve', LabReportStatus.RESULT_DONE],
    ['resubmit', LabReportStatus.RESULT_REJECTED],
  ])(
    '%s is refused: the values belong to the old tube',
    async (action, status) => {
      await expect(guard(new Date(), status)(action)).rejects.toBeInstanceOf(
        LabReportRerunRequiredException,
      );
      await expect(guard(null, status)(action)).resolves.toBe(status);
    },
  );
});
