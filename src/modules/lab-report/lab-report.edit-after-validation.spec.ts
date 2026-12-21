import { LabReportService } from './lab-report.service';
import {
  AUDITED_READING_SELECT,
  RESULT_EDITED_AFTER_VALIDATION_ACTION,
} from './utils/result-edit-after-validation.util';

/**
 * Problem A (a value changed after the report was validated and issued): the Save writes one Audit Trail entry
 * (`lab_report_history.notes`, no new table or column) with the value before and after, who and when. The Hemoglobin
 * 9.0 -> 12.0 example: before this change a typed value was overwritten and nothing recorded what had been issued.
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const P1 = '11111111-1111-4111-8111-111111111111';

const reading = (over: Record<string, unknown> = {}) => ({
  resultParamId: P1,
  observed1: '9.0',
  observed2: null,
  unit: 'g/dL',
  methodology: null,
  referenceDisplay: '12 - 16',
  source: 'MANUAL',
  ...over,
});

function build(opts: {
  validatedAt: Date | null;
  before: unknown[];
  after: unknown[];
}) {
  let auditedCalls = 0;
  const labReportResultValue = {
    findMany: jest.fn(({ select }: { select?: unknown }) => {
      if (select === AUDITED_READING_SELECT) {
        auditedCalls += 1;
        return Promise.resolve(auditedCalls === 1 ? opts.before : opts.after);
      }
      return Promise.resolve([]);
    }),
    update: jest.fn().mockResolvedValue({}),
    upsert: jest.fn().mockResolvedValue({}),
  };
  const reportRow = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status: 'SAVED',
    validatedAt: opts.validatedAt,
  };
  const labReportFindFirst = jest.fn(
    ({ where }: { where?: { orderItem?: unknown } }) =>
      Promise.resolve(where?.orderItem ? null : reportRow),
  );
  const labReportHistory = { create: jest.fn().mockResolvedValue({}) };
  const tx = {
    labReportResultValue,
    labReportHistory,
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
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  deps[7] = { getLocale: jest.fn().mockResolvedValue({ timezone: 'UTC' }) };
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const internals = service as unknown as Record<string, jest.Mock>;
  internals.getResultParams = jest.fn().mockResolvedValue([
    {
      id: P1,
      parameterName: 'Hemoglobin',
      parameterCode: 'HGB',
      parameterType: 'MEASURED',
      resultType: 'QUANTITATIVE',
      calculationFormula: null,
      decimalPlaces: 2,
      reportingUnit: 'g/dL',
      abnormalFlagLogic: null,
    },
  ]);
  internals.recomputeCalculatedValues = jest.fn().mockResolvedValue(undefined);
  internals.findByIdForApi = jest.fn().mockResolvedValue({ id: 'r1' });
  return { service, labReportHistory, labReportResultValue };
}

const save = (m: ReturnType<typeof build>, observed1 = '12.0') =>
  m.service.upsertResultValues(
    'r1',
    T,
    B,
    { values: [{ resultParamId: P1, observed1 }] },
    ACTOR,
  );

describe('upsertResultValues — Audit Trail entry for a report validated before', () => {
  it('Hemoglobin 9.0 -> 12.0 on a validated report: one history entry with old and new value, by the actor', async () => {
    const m = build({
      validatedAt: new Date('2026-12-14T09:00:00Z'),
      before: [reading()],
      after: [reading({ observed1: '12.0' })],
    });
    await save(m);
    expect(m.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(m.labReportHistory.create).toHaveBeenCalledWith({
      data: {
        tenantId: T,
        labReportId: 'r1',
        fromStatus: 'SAVED',
        toStatus: 'SAVED',
        action: RESULT_EDITED_AFTER_VALIDATION_ACTION,
        notes:
          'Result edited after validation — Hemoglobin: 9.0 g/dL → 12.0 g/dL',
        actorId: ACTOR,
      },
    });
  });

  it('a report never validated (first entry): no entry, and the before-readings are not even read', async () => {
    const m = build({
      validatedAt: null,
      before: [reading()],
      after: [reading({ observed1: '12.0' })],
    });
    await save(m);
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
    const audited = m.labReportResultValue.findMany.mock.calls.filter(
      ([a]) => a.select === AUDITED_READING_SELECT,
    );
    expect(audited).toHaveLength(0);
  });

  it('a validated report saved with the same value: no entry', async () => {
    const m = build({
      validatedAt: new Date('2026-12-14T09:00:00Z'),
      before: [reading()],
      after: [reading()],
    });
    await save(m, '9.0');
    expect(m.labReportHistory.create).not.toHaveBeenCalled();
  });

  it('the value is still saved as before (the audit entry is only added)', async () => {
    const m = build({
      validatedAt: new Date('2026-12-14T09:00:00Z'),
      before: [reading()],
      after: [reading({ observed1: '12.0' })],
    });
    await save(m);
    expect(m.labReportResultValue.upsert).toHaveBeenCalledTimes(1);
  });
});
