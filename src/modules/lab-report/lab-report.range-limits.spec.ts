import { AgeType, AgeUnit } from '@prisma/client';
import { LabReportService } from './lab-report.service';
import type { RangeLimits } from './utils/reference-range.util';

/** A Prisma decimal as the client returns it (only `toString` is read). */
const dec = (v: string) => ({ toString: () => v });

/** A reference range row as `labTestReferenceRange.findMany` returns it. */
const rangeRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  labAdapterId: null,
  method: null,
  unit: 'mg/dL',
  isDefault: true,
  gender: 'ALL',
  ageFrom: 0,
  ageFromUnit: AgeUnit.YEARS,
  ageTo: 999,
  ageToUnit: AgeUnit.YEARS,
  lowerLimit: dec('70'),
  upperLimit: dec('110'),
  criticalMin: dec('40'),
  criticalMax: dec('400.5'),
  displayOfReferenceRange: null,
  ...extra,
});

type Svc = {
  prisma: unknown;
  listReferenceRangeCandidates: (...a: unknown[]) => Promise<{
    candidates: Array<RangeLimits & { id: string }>;
  }>;
  findTrend: (
    ...a: unknown[]
  ) => Promise<Array<{ flag: string | null; rangeLimits: RangeLimits | null }>>;
  attachRangeLimits: <T extends { referenceRangeId: string | null }>(
    values: T[],
  ) => Promise<Array<T & { rangeLimits: RangeLimits | null }>>;
};

const serviceWith = (prisma: unknown): Svc => {
  const svc = Object.create(LabReportService.prototype) as unknown as Svc;
  svc.prisma = prisma;
  return svc;
};

describe('LabReportService — range candidates carry Critical Min / Critical Max', () => {
  const build = (rows: unknown[]) =>
    serviceWith({
      labReport: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'rep',
          labTestId: 'lt',
          orderItem: {
            order: {
              patient: { age: 30, ageType: AgeType.YEARS, gender: 'MALE' },
            },
          },
        }),
      },
      labTestResultParam: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'p1', resultType: 'QUANTITATIVE' }),
      },
      labTestReferenceRange: { findMany: jest.fn().mockResolvedValue(rows) },
      labAdapter: { findMany: jest.fn().mockResolvedValue([]) },
    });

  it('returns every bound as the stored decimal text', async () => {
    const { candidates } = await build([
      rangeRow('r1'),
    ]).listReferenceRangeCandidates('rep', 't1', 'b1', {
      resultParamId: 'p1',
    });
    expect(candidates[0]).toMatchObject({
      id: 'r1',
      lowerLimit: '70',
      upperLimit: '110',
      criticalMin: '40',
      criticalMax: '400.5',
    });
  });

  it('a bound that is not set is null (never 0)', async () => {
    const { candidates } = await build([
      rangeRow('r1', { criticalMin: null, criticalMax: null }),
    ]).listReferenceRangeCandidates('rep', 't1', 'b1', {
      resultParamId: 'p1',
    });
    expect(candidates[0]).toMatchObject({
      criticalMin: null,
      criticalMax: null,
    });
  });
});

describe('LabReportService.attachRangeLimits (GET /lab-reports/:id values)', () => {
  it('adds each value its saved range limits, looked up once', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'r1',
        lowerLimit: dec('70'),
        upperLimit: dec('110'),
        criticalMin: dec('40'),
        criticalMax: null,
      },
    ]);
    const svc = serviceWith({ labTestReferenceRange: { findMany } });
    const out = await svc.attachRangeLimits([
      { id: 'v1', referenceRangeId: 'r1' },
      { id: 'v2', referenceRangeId: 'r1' },
      { id: 'v3', referenceRangeId: null },
      // A Semi-Quantitative / Qualitative value points at a reference VALUE: no numeric range.
      { id: 'v4', referenceRangeId: 'reference-value-id' },
    ]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['r1', 'reference-value-id'] } },
      }),
    );
    expect(out.map((v) => [v.id, v.rangeLimits])).toEqual([
      [
        'v1',
        {
          lowerLimit: '70',
          upperLimit: '110',
          criticalMin: '40',
          criticalMax: null,
        },
      ],
      [
        'v2',
        {
          lowerLimit: '70',
          upperLimit: '110',
          criticalMin: '40',
          criticalMax: null,
        },
      ],
      ['v3', null],
      ['v4', null],
    ]);
  });

  it('makes no query when no value has a range', async () => {
    const findMany = jest.fn();
    const svc = serviceWith({ labTestReferenceRange: { findMany } });
    const out = await svc.attachRangeLimits([
      { id: 'v1', referenceRangeId: null },
    ]);
    expect(findMany).not.toHaveBeenCalled();
    expect(out[0]!.rangeLimits).toBeNull();
  });
});

describe('LabReportService.findTrend — points carry rangeLimits, flag words unchanged', () => {
  const build = (values: unknown[], ranges: unknown[]) =>
    serviceWith({
      labReport: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'rep',
          orderItem: { order: { patientId: 'pat' } },
        }),
      },
      labReportResultValue: { findMany: jest.fn().mockResolvedValue(values) },
      labTestReferenceRange: { findMany: jest.fn().mockResolvedValue(ranges) },
    });
  const value = (
    id: string,
    observed1: string,
    referenceRangeId: string | null,
  ) => ({
    labReportId: id,
    enteredAt: new Date('2026-12-01T00:00:00Z'),
    observed1,
    observed2: null,
    unit: 'mg/dL',
    referenceDisplay: '70 - 110',
    referenceRangeId,
  });

  it('a critical reading keeps the word High; its limits carry the critical bounds', async () => {
    const points = await build(
      [value('a', '450', 'r1'), value('b', '90', null)],
      [rangeRow('r1')],
    ).findTrend('rep', 't1', 'b1', { resultParamId: 'p1' });
    expect(points[0]).toMatchObject({
      flag: 'High',
      rangeLimits: {
        lowerLimit: '70',
        upperLimit: '110',
        criticalMin: '40',
        criticalMax: '400.5',
      },
    });
    expect(points[1]).toMatchObject({ flag: null, rangeLimits: null });
  });
});
