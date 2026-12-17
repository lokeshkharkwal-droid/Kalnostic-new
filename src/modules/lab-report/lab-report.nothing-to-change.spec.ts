import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LabReportService } from './lab-report.service';
import {
  LabReportDefinitionChangedException,
  LabReportNothingToChangeException,
} from './exceptions/lab-report.exceptions';
import { definitionFingerprint } from './utils/definition-fingerprint.util';
import { UpsertResultValuesDto } from './dto/upsert-result-values.dto';
import { UpdateProvisionalResultsDto } from './dto/update-provisional-results.dto';
import { carriesGroupTicks } from './utils/group-selection.util';

/**
 * A screen sends only the rows it CHANGED (an older screen must not put back a colleague's newer value), so `values` may be
 * empty when something else changed (a group tick, or for Update Results a note or an Overall Result). A request with nothing
 * at all to change is refused with 422 LAB_REPORT_NOTHING_TO_CHANGE.
 */
const T = 't1';
const B = 'b1';
const ACTOR = 'person-1';
const ID = '11111111-1111-4111-8111-111111111111';

function build(status: string) {
  const reportRow = {
    id: 'r1',
    orderItemId: 'oi1',
    labTestId: 'lt1',
    isLocked: false,
    status,
  };
  const labReportFindFirst = jest.fn(
    ({ where }: { where?: { orderItem?: unknown } }) =>
      Promise.resolve(where?.orderItem ? null : reportRow),
  );
  const prisma = {
    labReport: { findFirst: labReportFindFirst },
    orderSampleTest: { findFirst: jest.fn().mockResolvedValue({ id: 's' }) },
    orderItem: {
      findUnique: jest.fn().mockResolvedValue({ branchLabPanelId: null }),
    },
    withTenant: jest.fn(),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = prisma;
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  (service as unknown as Record<string, jest.Mock>).getResultParams = jest
    .fn()
    .mockResolvedValue([]);
  (service as unknown as Record<string, jest.Mock>).findByIdForApi = jest
    .fn()
    .mockResolvedValue({ id: 'r1' });
  return { service, prisma };
}

describe('Save with nothing to change', () => {
  it('an empty request (no rows, no tick) is refused and nothing is written', async () => {
    const { service, prisma } = build('SAVED');
    await expect(
      service.upsertResultValues('r1', T, B, { values: [] }, ACTOR),
    ).rejects.toBeInstanceOf(LabReportNothingToChangeException);
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('empty tick deltas count as nothing', async () => {
    const { service } = build('SAVED');
    await expect(
      service.upsertResultValues(
        'r1',
        T,
        B,
        { values: [], untickGroups: [], tickGroups: [] },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(LabReportNothingToChangeException);
  });

  it.each([
    ['an untick', { untickGroups: ['Second 24H'] }],
    ['a tick', { tickGroups: ['Second 24H'] }],
    ['the whole list (even an empty one)', { unprintedGroups: [] }],
  ])(
    '%s with no value rows is NOT refused as empty (it goes on to the save)',
    async (_n, ticks) => {
      const { service } = build('SAVED');
      let error: unknown;
      try {
        await service.upsertResultValues(
          'r1',
          T,
          B,
          { values: [], ...ticks },
          ACTOR,
        );
      } catch (e) {
        error = e;
      }
      expect(error).not.toBeInstanceOf(LabReportNothingToChangeException);
    },
  );
});

describe("Save with nothing to change but the screen's definition fingerprint (a check only)", () => {
  const fp = definitionFingerprint([]);

  it('a screen that is up to date: nothing is written and the report is returned', async () => {
    const { service, prisma } = build('SAVED');
    await expect(
      service.upsertResultValues(
        'r1',
        T,
        B,
        { values: [], definitionFingerprint: fp },
        ACTOR,
      ),
    ).resolves.toEqual({ id: 'r1' });
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('a screen loaded before the test definition changed is refused with the friendly conflict, nothing is written', async () => {
    const { service, prisma } = build('SAVED');
    await expect(
      service.upsertResultValues(
        'r1',
        T,
        B,
        { values: [], definitionFingerprint: 'an-old-fingerprint' },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(LabReportDefinitionChangedException);
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('without a fingerprint an empty request is still refused as nothing to change', async () => {
    const { service } = build('SAVED');
    await expect(
      service.upsertResultValues('r1', T, B, { values: [] }, ACTOR),
    ).rejects.toBeInstanceOf(LabReportNothingToChangeException);
  });
});

describe('carriesGroupTicks', () => {
  it('is true for the whole list and for a non-empty delta only', () => {
    expect(carriesGroupTicks({})).toBe(false);
    expect(carriesGroupTicks({ untickGroups: [], tickGroups: [] })).toBe(false);
    expect(carriesGroupTicks({ unprintedGroups: [] })).toBe(true);
    expect(carriesGroupTicks({ unprintedGroups: ['A'] })).toBe(true);
    expect(carriesGroupTicks({ untickGroups: ['A'] })).toBe(true);
    expect(carriesGroupTicks({ tickGroups: ['A'] })).toBe(true);
    expect(carriesGroupTicks({ untickGroups: 'A' })).toBe(false);
  });
});

describe('the value list in the request bodies', () => {
  const ok = async (cls: new () => object, body: object) =>
    (await validate(plainToInstance(cls, body))).length === 0;

  it('Save: an empty list is valid (a tick-only save), a missing list or a non-list is not', async () => {
    expect(await ok(UpsertResultValuesDto, { values: [] })).toBe(true);
    expect(await ok(UpsertResultValuesDto, {})).toBe(false);
    expect(await ok(UpsertResultValuesDto, { values: 'x' })).toBe(false);
  });

  it('Update Results: an empty list is valid too (a note-only correction), a missing list is not', async () => {
    expect(
      await ok(UpdateProvisionalResultsDto, {
        values: [],
        parameterNotes: [{ resultParamId: ID, content: 'x' }],
      }),
    ).toBe(true);
    expect(await ok(UpdateProvisionalResultsDto, {})).toBe(false);
  });
});
