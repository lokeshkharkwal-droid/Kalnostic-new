import { LabReportStatus, OrderStatus, SampleStatus } from '@prisma/client';
import { KaltrosException } from '../../common/exceptions/kaltros.exception';
import { PrismaService } from '../../prisma/prisma.service';
import { LabReportService } from '../lab-report/lab-report.service';
import { OrderSampleService } from './accession-sample.service';
import { BarcodeService } from './barcode.service';
import { SampleAssignmentService } from './sample-assignment.service';
import * as itemRemoved from './utils/item-removed.util';
import * as repeatBarcode from './utils/repeat-barcode.util';
import * as sampleMatch from './utils/sample-match.util';

/** Assign New Sample: what it refuses, and what it does to the tube, its barcode and its reports. */
describe('SampleAssignmentService', () => {
  const SAMPLE = {
    id: 's1',
    status: SampleStatus.ACCEPTED as SampleStatus,
    barcode: '10001' as string | null,
    branchId: 'b1' as string | null,
    accessionNo: 'ACC-1',
    sampleName: 'Serum-Gel',
    sourceTransferId: null as string | null,
    order: { status: OrderStatus.ORDER as OrderStatus },
    tests: [{ orderItemId: 'i1', labTestId: 't1' }],
  };
  const MISMATCH = {
    sampleId: 's1',
    accessionNo: 'ACC-1',
    testName: 'Glucose',
    oldName: 'Serum-Gel',
    barcode: '10001',
    required: {
      sampleName: 'WB-EDTA',
      sampleType: 'Whole Blood',
      containerType: 'Lavender',
      sampleNameId: 'n2',
      sampleTypeId: 'y2',
    },
  };

  function setup(
    sample: Partial<typeof SAMPLE> | null = {},
    reports: { id: string; status: LabReportStatus; isLocked?: boolean }[] = [],
    opts: { claimed?: number; mismatch?: boolean; removed?: boolean } = {},
  ) {
    const order: string[] = [];
    const step =
      <T>(name: string, value: T) =>
      (): Promise<T> => {
        order.push(name);
        return Promise.resolve(value);
      };
    const tx = {
      orderSample: {
        findFirst: jest
          .fn()
          .mockResolvedValue(sample && { ...SAMPLE, ...sample }),
        findMany: jest.fn().mockResolvedValue([{ ...SAMPLE, ...sample }]),
        updateMany: jest
          .fn()
          .mockImplementation(step('claim', { count: opts.claimed ?? 1 })),
        update: jest.fn().mockImplementation(step('update', {})),
      },
      labReport: {
        findMany: jest
          .fn()
          .mockResolvedValue(reports.map((r) => ({ isLocked: false, ...r }))),
      },
      orderSampleStatusHistory: { create: jest.fn().mockResolvedValue({}) },
    };
    const labReports = {
      findReportIdsForSampleTests: jest
        .fn()
        .mockResolvedValue(reports.map((r) => r.id)),
      lockReports: jest.fn().mockImplementation(step('lock-reports', null)),
      resetReportsForReturn: jest.fn().mockResolvedValue(undefined),
      requireRerunInTx: jest.fn().mockResolvedValue(undefined),
    };
    const samples = {
      assertSamplesInDepartmentScope: jest.fn().mockResolvedValue(undefined),
      findSamplesOutsideDepartmentScope: jest.fn().mockResolvedValue([]),
      ensureLabReportsForAcceptedSample: jest.fn().mockResolvedValue(undefined),
    };
    const barcodes = {
      allocateNumberInTx: jest
        .fn()
        .mockImplementation(step('new-barcode', '10002')),
      generateAndUpload: jest.fn().mockResolvedValue('img-key'),
    };
    jest
      .spyOn(sampleMatch, 'findSampleMismatches')
      .mockResolvedValue(
        opts.mismatch === false ? new Map() : new Map([['s1', MISMATCH]]),
      );
    jest
      .spyOn(itemRemoved, 'isSampleItemRemoved')
      .mockResolvedValue(opts.removed ?? false);
    const clear = jest
      .spyOn(repeatBarcode, 'clearBarcodeForRepeatInTx')
      .mockImplementation(step('clear-barcode', undefined as never));
    const service = new SampleAssignmentService(
      {
        withTenant: (_: string, work: (t: unknown) => unknown) => work(tx),
      } as unknown as PrismaService,
      samples as unknown as OrderSampleService,
      labReports as unknown as LabReportService,
      barcodes as unknown as BarcodeService,
    );
    const assign = () => service.assignNewSample('t', 'b1', 'p1', 's1', 'note');
    return { service, assign, tx, labReports, samples, barcodes, clear, order };
  }

  const refusal = async (p: Promise<unknown>): Promise<string> => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(KaltrosException);
    const body = (e as KaltrosException).getResponse() as {
      error: { message: string };
    };
    return body.error.message;
  };

  afterEach(() => jest.restoreAllMocks());

  it('replaces the tube: new name and barcode, collected and accepted now, the old barcode off first', async () => {
    const t = setup();
    await expect(t.assign()).resolves.toMatchObject({
      oldBarcode: '10001',
      newBarcode: '10002',
      oldName: 'Serum-Gel',
      newName: 'WB-EDTA',
      rerunRequired: false,
    });
    expect(t.order).toEqual([
      'lock-reports',
      'claim',
      'clear-barcode',
      'new-barcode',
      'update',
    ]);
    const { data } = (
      t.tx.orderSample.update.mock.calls as [{ data: object }][]
    )[0]![0];
    expect(data).toMatchObject({
      sampleName: 'WB-EDTA',
      sampleNameId: 'n2',
      barcode: '10002',
      status: SampleStatus.ACCEPTED,
      collectedBy: 'p1',
      sampleCondition: null,
      storeLocation: null,
    });
    expect((t.clear.mock.calls[0]![1] as { via: string }).via).toBe(
      'new-sample',
    );
    const history = (
      t.tx.orderSampleStatusHistory.create.mock.calls as [
        { data: { action: string; notes?: string } },
      ][]
    ).map((c) => c[0].data);
    expect(history.map((h) => h.action)).toEqual([
      'assign-new-sample',
      'accept',
    ]);
    expect(history[0]!.notes).toContain('10002, replacing 10001');
    expect(history[0]!.notes).toContain('note');
  });

  it('a result measured on the old tube must be re-run; a report without one starts over', async () => {
    const t = setup({}, [
      { id: 'done', status: LabReportStatus.RESULT_DONE },
      { id: 'error', status: LabReportStatus.ERROR_REPORTED },
      { id: 'saved', status: LabReportStatus.SAVED },
    ]);
    await expect(t.assign()).resolves.toMatchObject({ rerunRequired: true });
    const ids = (f: jest.Mock) => (f.mock.calls as unknown[][])[0]![2];
    expect(ids(t.labReports.requireRerunInTx)).toEqual(['done', 'error']);
    expect(ids(t.labReports.resetReportsForReturn)).toEqual(['saved']);
  });

  it('works when the barcode picture cannot be stored (it is made when the label is printed)', async () => {
    const t = setup();
    t.barcodes.generateAndUpload.mockRejectedValue(new Error('storage down'));
    await expect(t.assign()).resolves.toMatchObject({ newBarcode: '10002' });
  });

  it.each([
    [
      'the order is cancelled',
      { order: { status: OrderStatus.CANCELLED } },
      'order is cancelled',
    ],
    [
      'the sample is cancelled',
      { status: SampleStatus.CANCELLED },
      'sample is cancelled',
    ],
    [
      'the tube is still to be collected',
      { status: SampleStatus.REPEAT },
      'waiting to be collected',
    ],
    ['the sample has no branch', { branchId: null }, 'belongs to no branch'],
  ])('refuses when %s', async (_, sample, message) => {
    const t = setup(sample);
    expect(await refusal(t.assign())).toContain(message);
    expect(t.barcodes.allocateNumberInTx).not.toHaveBeenCalled();
  });

  it.each([
    [LabReportStatus.APPROVED, false, 'Report an error on it first'],
    [LabReportStatus.PUBLISHED, false, 'Report an error on it first'],
    [LabReportStatus.PROVISIONAL, false, 'Reject it first'],
    [LabReportStatus.SAVED, true, 'Unlock it first'],
  ])(
    'refuses on a report that is %s (locked: %s)',
    async (status, isLocked, message) => {
      const t = setup({}, [{ id: 'r', status, isLocked }]);
      expect(await refusal(t.assign())).toContain(message);
      expect(t.clear).not.toHaveBeenCalled();
      expect(t.tx.orderSample.update).not.toHaveBeenCalled();
    },
  );

  it('refuses when the test was removed, nothing changed, or another click was first', async () => {
    expect(await refusal(setup({}, [], { removed: true }).assign())).toContain(
      'removed from the order',
    );
    expect(
      await refusal(setup({}, [], { mismatch: false }).assign()),
    ).toContain('already matches');
    expect(await refusal(setup({}, [], { claimed: 0 }).assign())).toContain(
      'just changed',
    );
  });

  it('refuses a tube at another branch or lab, and one of another branch', async () => {
    const away = setup({ status: SampleStatus.SENT_INTERNAL });
    await expect(away.assign()).rejects.toBeInstanceOf(KaltrosException);
    expect(away.clear).not.toHaveBeenCalled();
    await expect(setup(null).assign()).rejects.toMatchObject({
      errorCode: 'ACCESSION_SAMPLE_NOT_FOUND',
    });
  });

  it('lists what needs a new sample, without the tubes of other departments', async () => {
    const t = setup();
    const list = () => t.service.needed('t', 'b1', 'p1', { sampleId: 's1' });
    await expect(list()).resolves.toMatchObject([
      { sampleId: 's1', newName: 'WB-EDTA', canAssign: true },
    ]);
    t.samples.findSamplesOutsideDepartmentScope.mockResolvedValue(['s1']);
    await expect(list()).resolves.toEqual([]);
    await expect(t.service.needed('t', 'b1', 'p1', {})).rejects.toBeInstanceOf(
      KaltrosException,
    );
  });
});
