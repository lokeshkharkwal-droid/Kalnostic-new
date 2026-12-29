import { SampleStatus } from '@prisma/client';
import { OrderSampleService } from './accession-sample.service';
import {
  InvalidSampleTransitionException,
  NoSampleAssignedForRepeatException,
  SampleRepeatBlockedException,
  refusalMessage,
} from './exceptions/accession.exceptions';
import {
  findSampleMismatches,
  type SampleMismatch,
} from './utils/sample-match.util';

// The match rule has its own spec; here it says which tubes are out of date.
jest.mock('./utils/sample-match.util', () => ({
  ...jest.requireActual<object>('./utils/sample-match.util'),
  findSampleMismatches: jest.fn(),
}));
beforeEach(() => {
  jest.mocked(findSampleMismatches).mockReset().mockResolvedValue(new Map());
});
const outdated = (sampleId: string): Map<string, SampleMismatch> =>
  new Map([
    [
      sampleId,
      {
        sampleId,
        accessionNo: 'ACC-1',
        barcode: '10001',
        testName: 'Glucose',
        oldName: 'Serum-Gel',
        required: {
          labTestSampleId: 'def-2',
          sampleNameId: 'n2',
          sampleName: 'WB-EDTA',
          sampleTypeId: null,
          sampleType: 'Whole Blood',
          containerType: null,
        },
      },
    ],
  ]);

/**
 * A user's Repeat of a sample at its own branch starts the report over, and is
 * refused once the result is validated (Result Done, Approved, Published).
 */
function build(
  opts: {
    canReturn?: boolean;
    reportIds?: string[];
    sample?: Record<string, unknown>;
  } = {},
) {
  const calls: string[] = [];
  const labReportService = {
    findReportIdsForSampleTests: jest.fn(() =>
      Promise.resolve(opts.reportIds ?? ['r1']),
    ),
    lockReports: jest.fn(() => {
      calls.push('lock');
      return Promise.resolve();
    }),
    canReturnToSender: jest.fn(() => {
      calls.push('check');
      return Promise.resolve(opts.canReturn ?? true);
    }),
    resetReportsForReturn: jest.fn(() => {
      calls.push('reset');
      return Promise.resolve();
    }),
  };
  const tx = {
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    orderSample: {
      findFirst: jest.fn().mockResolvedValue({
        id: 's1',
        orderId: 'o1',
        branchId: 'A',
        status: SampleStatus.ACCEPTED,
        sourceTransferId: null,
        ...opts.sample,
      }),
      updateMany: jest.fn(() => {
        calls.push('claim');
        return Promise.resolve({ count: 1 });
      }),
      update: jest.fn(() => {
        calls.push('update');
        return Promise.resolve({ id: 's1', status: SampleStatus.REPEAT });
      }),
    },
    orderSampleTest: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ orderItemId: 'i1', labTestId: 'lt1' }]),
    },
    orderSampleStatusHistory: { create: jest.fn().mockResolvedValue({}) },
  };
  const service = new OrderSampleService(
    {} as never,
    {} as never,
    labReportService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  // The Store / Return "all tests published" gate has its own spec; here it never blocks.
  jest.spyOn(service, 'storeReturnGate').mockResolvedValue({
    gated: true,
    unpublished: 0,
    unpublishedSampleIds: [],
  });
  const repeat = (note = {}) =>
    service.transitionInTx(
      tx as never,
      't1',
      'u1',
      's1',
      'repeat',
      () => ({ data: {}, reason: 'bad tube' }),
      note,
    );
  return { service, tx, labReportService, calls, repeat };
}

describe('OrderSampleService.transitionInTx - Repeat starts the report over', () => {
  it('locks and checks the reports first, changes the sample, then resets them', async () => {
    const { repeat, labReportService, calls } = build();
    await repeat();
    expect(calls).toEqual(['lock', 'check', 'claim', 'update', 'reset']);
    expect(labReportService.findReportIdsForSampleTests).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      'A',
      [{ orderItemId: 'i1', labTestId: 'lt1' }],
    );
    expect(labReportService.resetReportsForReturn).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      ['r1'],
      'u1',
    );
  });

  it('a validated result refuses the Repeat before anything changes', async () => {
    const { repeat, tx, labReportService, calls } = build({ canReturn: false });
    await expect(repeat()).rejects.toBeInstanceOf(SampleRepeatBlockedException);
    expect(calls).toEqual(['lock', 'check']);
    expect(tx.orderSample.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSample.update).not.toHaveBeenCalled();
    expect(labReportService.resetReportsForReturn).not.toHaveBeenCalled();
  });

  it('the refusal is skippable by group "skip invalid" actions', async () => {
    const { repeat } = build({ canReturn: false });
    await expect(repeat()).rejects.toBeInstanceOf(
      InvalidSampleTransitionException,
    );
  });

  it('a sample with no report yet (collected, never accepted) just repeats', async () => {
    const { repeat, labReportService, tx } = build({ reportIds: [] });
    await repeat();
    expect(tx.orderSample.update).toHaveBeenCalledTimes(1);
    expect(labReportService.resetReportsForReturn).not.toHaveBeenCalled();
  });

  it('the system-driven Repeat (a receiving branch returned it) does not reset again', async () => {
    const { repeat, labReportService, tx } = build();
    await repeat({ system: true, force: true });
    expect(tx.orderSampleTest.findMany).not.toHaveBeenCalled();
    expect(labReportService.lockReports).not.toHaveBeenCalled();
    expect(labReportService.resetReportsForReturn).not.toHaveBeenCalled();
  });

  it('other actions never look at the reports', async () => {
    const { service, tx, labReportService } = build();
    await service.transitionInTx(
      tx as never,
      't1',
      'u1',
      's1',
      'store',
      () => ({ data: {} }),
    );
    expect(tx.orderSampleTest.findMany).not.toHaveBeenCalled();
    expect(labReportService.resetReportsForReturn).not.toHaveBeenCalled();
  });
});

describe('OrderSampleService.transitionInTx - the Sample Name of the test was changed after collection', () => {
  it('refuses the Repeat with "No Sample Assigned", naming both, before anything changes', async () => {
    jest.mocked(findSampleMismatches).mockResolvedValue(outdated('s1'));
    const { repeat, tx, labReportService } = build();
    const error = await repeat().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoSampleAssignedForRepeatException);
    const message = refusalMessage(error as InvalidSampleTransitionException);
    // group actions skip it and say why
    expect(error).toBeInstanceOf(InvalidSampleTransitionException);
    expect(message).toContain('No Sample Assigned for Glucose');
    expect(message).toContain('"WB-EDTA"');
    expect(message).toContain('Serum-Gel, barcode 10001');
    expect(tx.orderSample.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSample.update).not.toHaveBeenCalled();
    expect(labReportService.resetReportsForReturn).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the system repeats it (its receiver returned it)',
      { system: true, force: true },
      {},
    ],
    ['it was received from another branch', {}, { sourceTransferId: 'tr-1' }],
  ])('does not look at the names when %s', async (_n, note, sample) => {
    jest.mocked(findSampleMismatches).mockResolvedValue(outdated('s1'));
    const { repeat } = build({ sample });
    await repeat(note).catch((e: unknown) => {
      expect(e).not.toBeInstanceOf(NoSampleAssignedForRepeatException);
    });
    expect(findSampleMismatches).not.toHaveBeenCalled();
  });

  const collect = (m: ReturnType<typeof build>) =>
    m.service.transitionInTx(
      m.tx as never,
      't1',
      'u1',
      's1',
      'collect',
      (s) => ({
        data: { tubeType: s.tubeType ?? s.containerType ?? s.sampleType },
      }),
    );

  it('a repeated tube that is collected again takes the new Sample Name, with a line in its trail', async () => {
    jest.mocked(findSampleMismatches).mockResolvedValue(outdated('s1'));
    const m = build({
      sample: {
        status: SampleStatus.REPEAT,
        repeatBatchId: 'batch-1',
        barcode: null,
        sampleName: 'Serum-Gel',
        tubeType: 'Serum',
      },
    });
    await collect(m);
    expect(m.tx.orderSample.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sampleName: 'WB-EDTA',
          sampleNameId: 'n2',
          sampleGroupLabel: 'WB-EDTA',
          tubeType: 'Whole Blood',
          sampleReassignedAt: expect.any(Date) as Date,
        }) as object,
      }),
    );
    expect(m.tx.orderSampleStatusHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'sample-name-updated',
        fromStatus: SampleStatus.COLLECTED,
        toStatus: SampleStatus.COLLECTED,
      }) as object,
    });
  });

  it('a first collection keeps the name it was ordered with', async () => {
    jest.mocked(findSampleMismatches).mockResolvedValue(outdated('s1'));
    const m = build({ sample: { status: SampleStatus.NEW, barcode: null } });
    await collect(m);
    expect(findSampleMismatches).not.toHaveBeenCalled();
  });
});
