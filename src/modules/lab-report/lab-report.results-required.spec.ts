import { LabReportService } from './lab-report.service';
import { LabReportResultsRequiredException } from './exceptions/lab-report.exceptions';

/**
 * Save and Submit need at least one REAL observed value, or at least one attached file.
 * A reading made only of spaces, tabs or line breaks (an analyzer can send one) is not a result:
 * the screen treats it as empty, so the server must too.
 */
function build(
  readings: Array<string | null>,
  attachments = 0,
  /** How many of the real readings sit on a parameter that is still in the test (default: all of them). */
  liveParams: boolean = true,
) {
  const labReportResultValue = {
    // The database filter drops null and '' already; the service looks at what is left.
    findMany: jest
      .fn()
      .mockResolvedValue(
        readings
          .filter((r) => r !== null && r !== '')
          .map((r, i) => ({ resultParamId: `p${i}`, observed1: r })),
      ),
  };
  const labTestResultParam = {
    // The live parameters among the ones that hold a real value; none in a group (so no group is unticked here).
    findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
      Promise.resolve(
        liveParams ? where.id.in.map((id) => ({ id, groupName: null })) : [],
      ),
    ),
  };
  const labReport = {
    findFirst: jest.fn().mockResolvedValue({ unprintedGroups: [] }),
  };
  const labReportAttachment = {
    findFirst: jest
      .fn()
      .mockResolvedValue(attachments > 0 ? { id: 'att1' } : null),
  };
  const deps = Array(11).fill(undefined) as unknown[];
  deps[0] = {
    labReportResultValue,
    labReportAttachment,
    labTestResultParam,
    labReport,
  };
  const service = new LabReportService(
    ...(deps as ConstructorParameters<typeof LabReportService>),
  );
  const check = () =>
    (
      service as unknown as {
        requireAtLeastOneResultValue: (
          id: string,
          tenantId: string,
        ) => Promise<void>;
      }
    ).requireAtLeastOneResultValue('r1', 't1');
  return { check, labReportAttachment, labTestResultParam };
}

describe('Save / Submit need a real result or a file', () => {
  it('one real value is enough; the attachments are not even looked at', async () => {
    const m = build(['13.5']);
    await expect(m.check()).resolves.toBeUndefined();
    expect(m.labReportAttachment.findFirst).not.toHaveBeenCalled();
  });

  it('a real value among empty ones is enough', async () => {
    await expect(
      build(['', null, '   ', '7.2']).check(),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['spaces only', '   '],
    ['a tab', '\t'],
    ['line breaks', '\n\r\n'],
    ['mixed whitespace', ' \t \n '],
  ])(
    '%s is not a result: refused when there is no file',
    async (_label, text) => {
      await expect(build([text]).check()).rejects.toBeInstanceOf(
        LabReportResultsRequiredException,
      );
    },
  );

  it('nothing at all (no values, no file) is refused', async () => {
    await expect(build([]).check()).rejects.toBeInstanceOf(
      LabReportResultsRequiredException,
    );
    await expect(build(['', null]).check()).rejects.toBeInstanceOf(
      LabReportResultsRequiredException,
    );
  });

  it('a file lets an empty or whitespace-only report through', async () => {
    await expect(build([], 1).check()).resolves.toBeUndefined();
    await expect(build(['   '], 1).check()).resolves.toBeUndefined();
  });

  it('a value with spaces around it counts (only the spaces are ignored)', async () => {
    await expect(build(['  Positive  ']).check()).resolves.toBeUndefined();
  });
});

/**
 * A value kept on a parameter that was REMOVED from the test since it was saved is still stored (and shown read-only), but it is
 * not a current result: it does not satisfy "at least one result" on its own. A value on a parameter still in the test, or a file,
 * does.
 */
describe('a value on a removed parameter does not count', () => {
  it('the only value is on a removed parameter, no file: refused', async () => {
    await expect(build(['95'], 0, false).check()).rejects.toBeInstanceOf(
      LabReportResultsRequiredException,
    );
  });

  it('the only value is on a removed parameter, but a file is attached: allowed', async () => {
    const m = build(['95'], 1, false);
    await expect(m.check()).resolves.toBeUndefined();
    expect(m.labReportAttachment.findFirst).toHaveBeenCalled();
  });

  it('a value on a parameter still in the test counts, whatever else was removed', async () => {
    const m = build(['95', '7.2'], 0, true);
    await expect(m.check()).resolves.toBeUndefined();
    expect(m.labReportAttachment.findFirst).not.toHaveBeenCalled();
  });

  it('asks only about the parameters that hold a real value, and only live (non-deleted) ones', async () => {
    const m = build(['', '95', '   ', '7.2'], 0, true);
    await m.check();
    expect(m.labTestResultParam.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['p0', 'p2'] }, deletedAt: null },
      select: { id: true, groupName: true },
    });
  });

  it('no real value at all never asks about parameters', async () => {
    const m = build(['', '   '], 1, false);
    await m.check();
    expect(m.labTestResultParam.findMany).not.toHaveBeenCalled();
  });
});
