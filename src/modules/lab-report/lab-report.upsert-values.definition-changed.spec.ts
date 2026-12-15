import { LabReportService } from './lab-report.service';
import {
  InvalidResultParamException,
  LabReportDefinitionChangedException,
} from './exceptions/lab-report.exceptions';
import { definitionFingerprint } from './utils/definition-fingerprint.util';

/**
 * W8 (stale technician screen) and the strict side of W1 (removed parameters), at the save.
 *
 * `PATCH /lab-reports/:id/results` carries the `definitionFingerprint` the screen was loaded with. The server recalculates
 * calculated values from the CURRENT definition, so a screen that was loaded before the definition changed would store numbers
 * its technician never saw. Reproduced before the fix: measured -> calculated (typed 10, stored 6.00), formula change (screen
 * 30.00, stored 300.00), result type change accepted, retired parameter = plain 422. Now each of these is a 409 with nothing
 * written. A removed parameter is still never accepted as a value (W1 keeps the backend strict).
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

const param = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  parameterName: `Name ${id.slice(0, 2)}`,
  parameterCode: `C${id.slice(0, 2)}`,
  parameterType: 'MEASURED',
  resultType: 'QUANTITATIVE',
  calculationFormula: null,
  decimalPlaces: 2,
  reportingUnit: 'g/dL',
  abnormalFlagLogic: null,
  ...over,
});

function build(opts: { liveAtLoad: unknown[]; liveUnderLock?: unknown[] }) {
  const labReportResultValue = {
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({}),
    upsert: jest.fn().mockResolvedValue({}),
  };
  const reportRow = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status: 'SAVED',
  };
  const labReportFindFirst = jest.fn(
    ({ where }: { where?: { orderItem?: unknown } }) =>
      Promise.resolve(where?.orderItem ? null : reportRow),
  );
  const tx = {
    labReportResultValue,
    labReportHistory: { create: jest.fn().mockResolvedValue({}) },
    labAdapter: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    labReport: { findFirst: labReportFindFirst },
  };
  const prisma = {
    labReport: { findFirst: labReportFindFirst },
    orderSampleTest: { findFirst: jest.fn().mockResolvedValue({ id: 's' }) },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const tenantService = {
    getLocale: jest.fn().mockResolvedValue({ timezone: 'UTC' }),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  deps[7] = tenantService;
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  // First read = before the lock (early check, id validation); a second read = under the lock.
  internals.getResultParams = jest
    .fn()
    .mockResolvedValueOnce(opts.liveAtLoad)
    .mockResolvedValue(opts.liveUnderLock ?? opts.liveAtLoad);
  internals.recomputeCalculatedValues = jest.fn().mockResolvedValue(undefined);
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  return { service, labReportResultValue, internals, tx };
}

const fp = (params: unknown[]) =>
  definitionFingerprint(params as Parameters<typeof definitionFingerprint>[0]);

type Built = ReturnType<typeof build>;
const save = (
  m: Built,
  body: { fingerprint?: string; resultParamId?: string } = {},
) =>
  m.service.upsertResultValues(
    'r1',
    T,
    B,
    {
      values: [{ resultParamId: body.resultParamId ?? P1, observed1: '10' }],
      ...(body.fingerprint !== undefined
        ? { definitionFingerprint: body.fingerprint }
        : {}),
    },
    ACTOR,
  );

const nothingWritten = (m: Built) => {
  expect(m.labReportResultValue.upsert).not.toHaveBeenCalled();
  expect(m.labReportResultValue.update).not.toHaveBeenCalled();
  expect(m.internals.recomputeCalculatedValues).not.toHaveBeenCalled();
};

describe('upsertResultValues — definition fingerprint (W8)', () => {
  const loaded = [param(P1), param(P2)];

  it('same definition as the screen loaded: saved as before', async () => {
    const m = build({ liveAtLoad: loaded });
    await save(m, { fingerprint: fp(loaded) });
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
    expect(m.internals.recomputeCalculatedValues).toHaveBeenCalledTimes(1);
  });

  it('an older client that sends no fingerprint is still accepted (check skipped)', async () => {
    const m = build({ liveAtLoad: loaded });
    await save(m);
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ['R1 measured became calculated', { parameterType: 'CALCULATED' }],
    ['R2 formula changed', { calculationFormula: 'C22 * 10' }],
    ['R3 decimal places changed', { decimalPlaces: 0 }],
    ['R6 result type changed', { resultType: 'QUALITATIVE' }],
    ['parameter code changed', { parameterCode: 'RENAMED' }],
  ])(
    '%s while the screen was open: 409 LAB_REPORT_DEFINITION_CHANGED, nothing written',
    async (_label, change) => {
      const screen = [param(P1), param(P2)];
      const m = build({ liveAtLoad: [param(P1, change), param(P2)] });
      const failure: unknown = await save(m, { fingerprint: fp(screen) }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(LabReportDefinitionChangedException);
      const err = failure as LabReportDefinitionChangedException;
      expect(err.getStatus()).toBe(409);
      expect(err.errorCode).toBe('LAB_REPORT_DEFINITION_CHANGED');
      nothingWritten(m);
    },
  );

  it('R7 a parameter retired while the screen was open and named in the save: the friendly 409, not the plain 422', async () => {
    const screen = [param(P1), param(P2)];
    const m = build({ liveAtLoad: [param(P1)] });
    const failure: unknown = await save(m, {
      fingerprint: fp(screen),
      resultParamId: P2,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(LabReportDefinitionChangedException);
    nothingWritten(m);
  });

  it('a parameter added while the screen was open: 409 too (the screen would not show it)', async () => {
    const screen = [param(P1)];
    const m = build({ liveAtLoad: [param(P1), param(P2)] });
    await expect(save(m, { fingerprint: fp(screen) })).rejects.toBeInstanceOf(
      LabReportDefinitionChangedException,
    );
    nothingWritten(m);
  });

  it('R4/R5 a change that does not touch the fingerprint fields (reporting unit, name, group, flag style) is still saved', async () => {
    const screen = [param(P1), param(P2)];
    const m = build({
      liveAtLoad: [
        param(P1, {
          reportingUnit: 'mmol/L',
          parameterName: 'Renamed',
          abnormalFlagLogic: 'BOLD',
        }),
        param(P2),
      ],
    });
    await save(m, { fingerprint: fp(screen) });
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
  });

  it('the definition changed AFTER the early check, while waiting for the lock: caught under the lock, nothing written', async () => {
    const screen = [param(P1), param(P2)];
    const m = build({
      liveAtLoad: screen,
      liveUnderLock: [param(P1, { calculationFormula: 'C22 + 1' }), param(P2)],
    });
    await expect(save(m, { fingerprint: fp(screen) })).rejects.toBeInstanceOf(
      LabReportDefinitionChangedException,
    );
    nothingWritten(m);
    // The lock was taken first (the check is "right after the status re-check under the lock").
    expect(m.internals.getResultParams).toHaveBeenCalledTimes(2);
  });

  it('the check under the lock reads the parameters through the TRANSACTION, not the app client (row-level security: the app client has no tenant inside it and would see no parameters)', async () => {
    const screen = [param(P1), param(P2)];
    const m = build({ liveAtLoad: screen });
    await save(m, { fingerprint: fp(screen) });
    const calls = m.internals.getResultParams!.mock.calls as unknown[][];
    expect(calls).toHaveLength(2);
    expect(calls[0]![2]).toBeUndefined(); // the early check, before the transaction
    expect(calls[1]![2]).toBe(m.tx); // under the lock
  });

  it('the exception tells the client nothing but the id (context is server-only)', () => {
    const e = new LabReportDefinitionChangedException('r1');
    expect(e.getStatus()).toBe(409);
    expect(e.errorCode).toBe('LAB_REPORT_DEFINITION_CHANGED');
    const body = e.getResponse() as {
      error: { code: string; message: string };
    };
    expect(body.error.message).toMatch(/changed while this screen was open/);
    expect(JSON.stringify(body)).not.toContain('r1'); // the id stays in the server-only context
  });
});

describe('upsertResultValues — a removed parameter is never accepted as a value (W1, backend stays strict)', () => {
  it('with a matching fingerprint, a value that names a parameter no longer in the live list is refused 422 and nothing is written', async () => {
    const live = [param(P1)];
    const m = build({ liveAtLoad: live });
    const failure: unknown = await save(m, {
      fingerprint: fp(live),
      resultParamId: P2, // removed parameter
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(InvalidResultParamException);
    nothingWritten(m);
  });
});
