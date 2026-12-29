import {
  LabReportFreezeSource,
  LabReportStatus,
  LabReportVersionEndState,
} from '@prisma/client';
import { LabReportService } from './lab-report.service';
import {
  InvalidLabReportTransitionException,
  LabReportNotesRequiredException,
  LabReportVersionNotFoundException,
  ProvisionalReleaseConflictException,
  ProvisionalReportNotAllowedException,
} from './exceptions/lab-report.exceptions';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { tenantContext } from '../../prisma/tenant-context';
import { assertReportWritable } from './utils/sent-out-report.util';
import { buildVersionSnapshot } from './utils/provisional-version.util';

jest.mock('./utils/sent-out-report.util', () => ({
  ...jest.requireActual<typeof import('./utils/sent-out-report.util')>(
    './utils/sent-out-report.util',
  ),
  assertReportWritable: jest.fn(),
}));
beforeEach(() => {
  jest.mocked(assertReportWritable).mockReset().mockResolvedValue(undefined);
});

const SAVED_AT = new Date('2026-12-05T08:00:00Z');
const SUBMITTED_AT = new Date('2026-12-05T09:00:00Z');

type Internals = {
  requireReport: jest.Mock;
  assertProvisionalAllowed: jest.Mock;
  buildPrintContext: jest.Mock;
  missingResultParameters: jest.Mock;
  getTestReportTemplateId: jest.Mock;
  personDisplayName: jest.Mock;
  freezeNotePrintChoice: jest.Mock;
  freezeReport: jest.Mock;
  lockReportForWrite: jest.Mock;
  recordHistory: jest.Mock;
};

/** A service with every collaborator of `releaseProvisional` stubbed; the transaction is a recording fake. */
function makeService(
  opts: {
    status?: LabReportStatus;
    lockedStatus?: LabReportStatus;
    lockedSavedAt?: Date;
    lastReleasedVersionId?: string | null;
    provisionalCount?: number;
    firstProvisionalAt?: Date | null;
    allowed?: boolean;
    rows?: Array<Record<string, unknown>>;
    missing?: Array<{ name: string; group: string }>;
  } = {},
) {
  // CR-04 v4.0: a release starts from Result Done only.
  const status = opts.status ?? LabReportStatus.RESULT_DONE;
  const tx = {
    labReport: {
      findUnique: jest.fn().mockResolvedValue({
        status: opts.lockedStatus ?? status,
        savedAt: opts.lockedSavedAt ?? SAVED_AT,
        submittedAt: SUBMITTED_AT,
        lastReleasedVersionId: opts.lastReleasedVersionId ?? null,
        provisionalCount: opts.provisionalCount ?? 0,
        firstProvisionalAt: opts.firstProvisionalAt ?? null,
      }),
      update: jest.fn().mockResolvedValue({ id: 'r1' }),
    },
    labReportVersion: {
      create: jest.fn().mockResolvedValue({ id: 'v-new' }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  const internals: Internals = {
    requireReport: jest.fn().mockResolvedValue({
      id: 'r1',
      branchId: 'b1',
      status,
      labTestId: 'lt1',
      memberBranchLabTestId: null,
      savedAt: SAVED_AT,
      submittedAt: SUBMITTED_AT,
    }),
    assertProvisionalAllowed: jest.fn().mockImplementation(() => {
      if (opts.allowed === false) {
        throw new ProvisionalReportNotAllowedException('r1');
      }
      return Promise.resolve();
    }),
    buildPrintContext: jest.fn().mockResolvedValue({
      variables: { test_name: 'Culture', patient_name: 'Asha' },
      sections: {
        results: opts.rows ?? [
          { parameter_name: 'Hb', observed1: '12', observed1_raw: '12' },
          { parameter_name: 'Growth', observed1: '', observed1_raw: '' },
        ],
      },
    }),
    missingResultParameters: jest.fn().mockResolvedValue(opts.missing ?? []),
    getTestReportTemplateId: jest.fn().mockResolvedValue('tpl1'),
    personDisplayName: jest.fn().mockResolvedValue('Dr A Kumar'),
    freezeNotePrintChoice: jest.fn().mockResolvedValue(null),
    freezeReport: jest.fn().mockResolvedValue(undefined),
    lockReportForWrite: jest.fn().mockResolvedValue(undefined),
    recordHistory: jest.fn().mockResolvedValue(undefined),
  };
  Object.assign(svc, internals, {
    requireBranch: (b: string | null) => b,
    tatService: {
      resolveReportingDeferral: jest
        .fn()
        .mockResolvedValue({ deferredUntil: null }),
    },
    prisma: {
      withTenant: jest.fn(
        (_t: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      ),
      // Read-only tables the pre-transaction freeze digest reads (a Validation Pending release); empty here.
      labReportResultValue: { findMany: jest.fn().mockResolvedValue([]) },
      labTestResultParam: { findMany: jest.fn().mockResolvedValue([]) },
      labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
      labReport: { findFirst: jest.fn().mockResolvedValue(null) },
      labTest: { findFirst: jest.fn().mockResolvedValue(null) },
    },
  });
  return { svc, tx, internals };
}

const release = (
  svc: LabReportService,
  note = 'Culture growing',
  assertStatusAccess: (s: LabReportStatus) => Promise<void> = () =>
    Promise.resolve(),
) =>
  svc.releaseProvisional(
    'r1',
    't1',
    'b1',
    'p1',
    { note, nextUpdateText: 'In 48 hours' },
    assertStatusAccess,
  );

describe('LabReportService.releaseProvisional', () => {
  it('from Result Done: stores version 1 and sets PROVISIONAL, keeping what the Validate froze', async () => {
    const { svc, tx, internals } = makeService();
    await release(svc);

    // W2/W3: what the Validate froze is kept (never re-frozen from today's Master Data), marked as written by the release
    expect(internals.freezeReport).toHaveBeenCalledTimes(1);
    expect(internals.freezeReport).toHaveBeenCalledWith(
      tx,
      't1',
      'r1',
      LabReportFreezeSource.RELEASE_PROVISIONAL,
      'keep',
    );
    expect(tx.labReportVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: 't1',
        labReportId: 'r1',
        versionNo: 1,
        note: 'Culture growing',
        nextUpdateText: 'In 48 hours',
        releasedById: 'p1',
        releasedByName: 'Dr A Kumar',
        templateId: 'tpl1',
      }) as Record<string, unknown>,
    });
    expect(tx.labReport.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: expect.objectContaining({
        status: LabReportStatus.PROVISIONAL,
        lastReleasedVersionId: 'v-new',
        provisionalCount: 1,
      }) as Record<string, unknown>,
    });
    // history: only the release (the report was Validated before; the release never validates)
    const actions = internals.recordHistory.mock.calls.map(
      (c: unknown[]) => c[5],
    );
    expect(actions).toEqual(['release_provisional']);
  });

  it('the release never touches validatedAt / validatedBy (the Validate step is not repeated)', async () => {
    const { svc, tx } = makeService();
    await release(svc);
    const data = (
      tx.labReport.update.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(data).not.toHaveProperty('validatedAt');
    expect(data).not.toHaveProperty('validatedBy');
    expect(data).not.toHaveProperty('reportingDeferredUntil');
  });

  it('the refusal names the status the way the screen does ("Provisionally Approved", "Validation Pending")', async () => {
    // The readable sentence is in the response body (`error.message`), not in `Error.message`.
    const sentence = async (status: LabReportStatus): Promise<string> => {
      const { svc } = makeService({ status });
      const error = (await release(svc).then(
        () => null,
        (e: unknown) => e,
      )) as InvalidLabReportTransitionException;
      return (error.getResponse() as { error: { message: string } }).error
        .message;
    };
    await expect(sentence(LabReportStatus.PROVISIONAL)).resolves.toMatch(
      /^This report is now Provisionally Approved, so it cannot be released as provisional/,
    );
    await expect(sentence(LabReportStatus.VALIDATION_PENDING)).resolves.toMatch(
      /^This report is now Validation Pending, so it cannot be released as provisional/,
    );
  });

  it('from Validation Pending: refused with the transition error (CR-04 v4.0: Validate first), nothing frozen or written', async () => {
    const { svc, tx, internals } = makeService({
      status: LabReportStatus.VALIDATION_PENDING,
    });
    await expect(release(svc)).rejects.toBeInstanceOf(
      InvalidLabReportTransitionException,
    );
    expect(internals.freezeReport).not.toHaveBeenCalled();
    expect(internals.buildPrintContext).not.toHaveBeenCalled();
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
    expect(tx.labReport.update).not.toHaveBeenCalled();
  });

  it('stores "Result awaited" for blank and missing parameters inside the snapshot', async () => {
    // A parameter that is in no group is always awaited; one in a group that is not printing is not (see the next test).
    const { svc, tx } = makeService({
      missing: [{ name: 'Sensitivity', group: '' }],
    });
    await release(svc);
    const snapshot = (
      tx.labReportVersion.create.mock.calls[0] as [
        { data: { snapshot: ReturnType<typeof buildVersionSnapshot> } },
      ]
    )[0].data.snapshot;
    const names = snapshot.results.map((r) => [r.parameter_name, r.observed1]);
    expect(names).toEqual([
      ['Hb', '12'],
      ['Growth', 'Result awaited'],
      ['Sensitivity', 'Result awaited'],
    ]);
    expect(snapshot.variables.patient_name).toBe('Asha');
  });

  it('a missing parameter whose group is not printing (empty or unticked) is not listed as awaited (CR-04 v4.0, Figure 6)', async () => {
    const { svc, tx } = makeService({
      missing: [{ name: 'Sensitivity', group: 'Second 24H' }],
    });
    await release(svc);
    const snapshot = (
      tx.labReportVersion.create.mock.calls[0] as [
        { data: { snapshot: ReturnType<typeof buildVersionSnapshot> } },
      ]
    )[0].data.snapshot;
    expect(snapshot.results.map((r) => r.parameter_name)).toEqual([
      'Hb',
      'Growth',
    ]);
  });

  it('a new release replaces the earlier one: version number goes up and the old copy is marked REPLACED', async () => {
    const { svc, tx } = makeService({
      lastReleasedVersionId: 'v-old',
      provisionalCount: 1,
      firstProvisionalAt: new Date('2026-12-01T00:00:00Z'),
    });
    await release(svc);
    expect(tx.labReportVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ versionNo: 2 }) as Record<
        string,
        unknown
      >,
    });
    expect(tx.labReportVersion.update).toHaveBeenCalledWith({
      where: { id: 'v-old' },
      data: expect.objectContaining({
        endState: LabReportVersionEndState.REPLACED,
        endedById: 'p1',
      }) as Record<string, unknown>,
    });
    const data = (
      tx.labReport.update.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(data.firstProvisionalAt).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(data.provisionalCount).toBe(2);
  });

  it('refuses a blank note before anything is read or written', async () => {
    const { svc, tx, internals } = makeService();
    await expect(release(svc, '   ')).rejects.toBeInstanceOf(
      LabReportNotesRequiredException,
    );
    expect(internals.requireReport).not.toHaveBeenCalled();
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
  });

  it.each([
    LabReportStatus.PENDING,
    LabReportStatus.PARTIAL_PENDING,
    LabReportStatus.SAVED,
    LabReportStatus.VALIDATION_PENDING,
    LabReportStatus.PROVISIONAL,
    LabReportStatus.APPROVED,
    LabReportStatus.PUBLISHED,
    LabReportStatus.ERROR_REPORTED,
    LabReportStatus.RESULT_REJECTED,
  ])(
    '%s: refused with the transition error, nothing written',
    async (status) => {
      const { svc, tx } = makeService({ status });
      await expect(release(svc)).rejects.toBeInstanceOf(
        InvalidLabReportTransitionException,
      );
      expect(tx.labReportVersion.create).not.toHaveBeenCalled();
    },
  );

  it('asks for the access permission of the status the report is in (Result Done)', async () => {
    const { svc } = makeService({ status: LabReportStatus.RESULT_DONE });
    const check = jest.fn().mockResolvedValue(undefined);
    await release(svc, 'Culture growing', check);
    expect(check).toHaveBeenCalledWith(LabReportStatus.RESULT_DONE);
  });

  it('refused, nothing written, when the caller lacks the permission of the current status', async () => {
    const { svc, tx, internals } = makeService();
    const denied = new Error('PERMISSION_DENIED');
    await expect(
      release(svc, 'Culture growing', () => Promise.reject(denied)),
    ).rejects.toBe(denied);
    expect(internals.buildPrintContext).not.toHaveBeenCalled();
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
    expect(tx.labReport.update).not.toHaveBeenCalled();
  });

  it('refused when the test does not allow a provisional report', async () => {
    const { svc, tx } = makeService({ allowed: false });
    await expect(release(svc)).rejects.toBeInstanceOf(
      ProvisionalReportNotAllowedException,
    );
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
  });

  it('refused when the status changed while the copy was being built (the row lock re-checks it)', async () => {
    const { svc, tx } = makeService({
      lockedStatus: LabReportStatus.SAVED,
    });
    await expect(release(svc)).rejects.toBeInstanceOf(
      InvalidLabReportTransitionException,
    );
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
  });

  it('refused with a conflict when the report was saved again in the meantime', async () => {
    const { svc, tx } = makeService({
      lockedSavedAt: new Date('2026-12-05T09:30:00Z'),
    });
    await expect(release(svc)).rejects.toBeInstanceOf(
      ProvisionalReleaseConflictException,
    );
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
  });

  it('builds the copy from the working copy, ignoring any released version', async () => {
    const { svc, internals } = makeService();
    await release(svc);
    expect(internals.buildPrintContext).toHaveBeenCalledWith(
      'r1',
      't1',
      'b1',
      false,
      { workingCopy: true },
    );
  });
});

describe('ending the live version (approve / reject / re-run)', () => {
  function endService(pointer: string | null) {
    const tx = {
      labReport: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ lastReleasedVersionId: pointer }),
        update: jest.fn().mockResolvedValue({}),
      },
      labReportVersion: { update: jest.fn().mockResolvedValue({}) },
    };
    const svc = Object.create(LabReportService.prototype) as LabReportService;
    const end = (state: LabReportVersionEndState) =>
      (
        svc as unknown as {
          endLiveVersion: (
            tx: unknown,
            tenantId: string,
            reportId: string,
            state: LabReportVersionEndState,
            actorId: string | null,
            note?: string,
          ) => Promise<boolean>;
        }
      ).endLiveVersion(tx, 't1', 'r1', state, 'p1', 'why');
    return { tx, end };
  }

  it.each([
    LabReportVersionEndState.SUPERSEDED_BY_FINAL,
    LabReportVersionEndState.WITHDRAWN_RERUN,
    LabReportVersionEndState.REJECTED,
  ])('%s: stamps the version and clears the pointer', async (state) => {
    const { tx, end } = endService('v1');
    await expect(end(state)).resolves.toBe(true);
    expect(tx.labReportVersion.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: expect.objectContaining({
        endState: state,
        endedById: 'p1',
        endNote: 'why',
      }) as Record<string, unknown>,
    });
    expect(tx.labReport.update).toHaveBeenCalledWith({
      where: { id: 'r1' },
      data: { lastReleasedVersionId: null },
    });
  });

  it('does nothing for a report that has no live version', async () => {
    const { tx, end } = endService(null);
    await expect(end(LabReportVersionEndState.REJECTED)).resolves.toBe(false);
    expect(tx.labReportVersion.update).not.toHaveBeenCalled();
    expect(tx.labReport.update).not.toHaveBeenCalled();
  });
});

describe('print context around provisional versions', () => {
  const LOCALE = {
    timezone: 'Asia/Kolkata',
    dateFormat: 'DD MMM YYYY',
    timeFormat: 'HH:mm',
  };
  const LIVE = {
    variables: { test_name: 'Culture', patient_name: 'Asha (live)' },
    sections: { results: [{ parameter_name: 'Hb', observed1: '99' }] },
  };

  function printService(versions: {
    findFirst?: unknown;
    findMany?: unknown[];
  }) {
    const svc = Object.create(LabReportService.prototype) as LabReportService;
    Object.assign(svc, {
      logger: { warn: jest.fn() },
      prisma: {
        labReportVersion: {
          findFirst: jest.fn().mockResolvedValue(versions.findFirst ?? null),
          findMany: jest.fn().mockResolvedValue(versions.findMany ?? []),
        },
      },
    });
    const apply = (
      report: Record<string, unknown>,
      opts: { workingCopy?: boolean; versionNo?: number } = {},
    ) =>
      (
        svc as unknown as {
          applyProvisionalToContext: (
            c: unknown,
            r: unknown,
            t: string,
            o: unknown,
            l: unknown,
          ) => Promise<{
            variables: Record<string, string>;
            sections: { results: Array<Record<string, unknown>> };
          }>;
        }
      ).applyProvisionalToContext(LIVE, report, 't1', opts, LOCALE);
    return { svc, apply };
  }

  const VERSION = {
    id: 'v1',
    versionNo: 2,
    note: 'Culture growing',
    nextUpdateText: null,
    releasedByName: 'Dr A Kumar',
    releasedAt: new Date('2026-12-05T05:00:00Z'),
    snapshot: buildVersionSnapshot(
      {
        test_name: 'Culture',
        patient_name: 'Asha (released)',
        patient_age: '34 Years',
      },
      [{ parameter_name: 'Hb', observed1: '12' }],
    ),
  };
  const REPORT = {
    id: 'r1',
    status: LabReportStatus.SAVED,
    lastReleasedVersionId: 'v1',
    provisionalCount: 2,
  };

  it('prints the last released version, never the working copy', async () => {
    const { apply } = printService({ findFirst: VERSION });
    const ctx = await apply(REPORT);
    expect(ctx.variables.patient_name).toBe('Asha (released)');
    // `{report_status}` is the raw key (a template can compare it); `{report_status_label}` is the screen wording.
    expect(ctx.variables.report_status).toBe('PROVISIONAL');
    expect(ctx.variables.report_status_label).toBe('Provisionally Approved');
    expect(ctx.variables.is_provisional).toBe('Yes');
    const rows = ctx.sections.results;
    expect(rows.map((r) => r.observed1)).toContain('12');
    expect(rows.map((r) => r.observed1)).not.toContain('99');
  });

  it('adds no provisional mark of its own: the results are exactly the released rows, and the template shows the look from the tags', async () => {
    const { apply } = printService({ findFirst: VERSION });
    const ctx = await apply(REPORT);
    // No red box / note / next-update rows in front of the results (change of 2026-12-21).
    expect(ctx.sections.results).toHaveLength(1);
    expect(ctx.sections.results[0]?.parameter_name).toBe('Hb');
    // The page-wide banner flag is gone; the tags a template can use are there.
    expect(ctx.variables.provisional_banner).toBeUndefined();
    expect(ctx.variables.provisional_update_no).toBe('2');
    expect(ctx.variables.provisional_note).toBe('Culture growing');
    expect(String(ctx.variables.provisional_status_line)).toContain(
      'Update #2',
    );
  });

  it('{provisional_released_at} is the release time of the printed version, in the branch format', async () => {
    const { apply } = printService({ findFirst: VERSION });
    const ctx = await apply(REPORT);
    // 2026-12-05 05:00 UTC; the formatted text is the same one the status line carries.
    expect(String(ctx.variables.provisional_released_at)).not.toBe('');
    expect(String(ctx.variables.provisional_status_line)).toContain(
      `Released ${String(ctx.variables.provisional_released_at)} by`,
    );
  });

  it('{provisional_released_at} is empty on a report that is not printed as a provisional copy', async () => {
    const { apply } = printService({ findFirst: null });
    const ctx = await apply({
      id: 'r1',
      status: LabReportStatus.APPROVED,
      lastReleasedVersionId: null,
      provisionalCount: 0,
    });
    expect(ctx.variables.provisional_released_at ?? '').toBe('');
    expect(ctx.variables.is_provisional ?? '').toBe('');
  });

  it('leaves out files attached to the working copy', async () => {
    const { apply } = printService({ findFirst: VERSION });
    const ctx = await apply(REPORT);
    expect(ctx.variables.test_file_attachment).toBe('');
  });

  it('a history reprint asks for that exact version number', async () => {
    const { svc, apply } = printService({ findFirst: VERSION });
    await apply({ ...REPORT, lastReleasedVersionId: null }, { versionNo: 2 });
    const where = (
      jest.mocked(
        (
          svc as unknown as {
            prisma: { labReportVersion: { findFirst: jest.Mock } };
          }
        ).prisma.labReportVersion.findFirst,
      ).mock.calls[0] as [{ where: Record<string, unknown> }]
    )[0].where;
    expect(where).toMatchObject({ labReportId: 'r1', versionNo: 2 });
  });

  it('an unknown version number is a 404', async () => {
    const { apply } = printService({ findFirst: null });
    await expect(apply(REPORT, { versionNo: 9 })).rejects.toBeInstanceOf(
      LabReportVersionNotFoundException,
    );
  });

  it('version number 0 is looked up like any other number (and so is "not found"), never read as "the current one"', async () => {
    const { apply } = printService({ findFirst: null });
    await expect(apply(REPORT, { versionNo: 0 })).rejects.toBeInstanceOf(
      LabReportVersionNotFoundException,
    );
  });

  it('a version with an unreadable snapshot prints as pending, not as the working copy', async () => {
    const { apply } = printService({
      findFirst: { ...VERSION, snapshot: { broken: true } },
    });
    const ctx = await apply(REPORT);
    expect(ctx.sections.results).toHaveLength(1);
    expect(ctx.sections.results[0]?.observed1).toBe('Result pending');
  });

  it('a version with an unreadable snapshot still says "Provisionally Approved" / is_provisional, not the live status', async () => {
    const { apply } = printService({
      findFirst: { ...VERSION, snapshot: { broken: true } },
    });
    const ctx = await apply({ ...REPORT, status: LabReportStatus.APPROVED });
    expect(ctx.variables.report_status).toBe('PROVISIONAL');
    expect(ctx.variables.report_status_label).toBe('Provisionally Approved');
    expect(ctx.variables.is_provisional).toBe('Yes');
    // The release time is still there for the template, even though the rows are the "pending" paper.
    expect(String(ctx.variables.provisional_released_at)).not.toBe('');
    expect(ctx.variables.provisional_banner).toBeUndefined();
  });

  it('the working copy (used to build a new version) ignores the released one', async () => {
    const { svc, apply } = printService({ findFirst: VERSION });
    const ctx = await apply(REPORT, { workingCopy: true });
    expect(ctx.variables.patient_name).toBe('Asha (live)');
    expect(
      (
        svc as unknown as {
          prisma: { labReportVersion: { findFirst: jest.Mock } };
        }
      ).prisma.labReportVersion.findFirst,
    ).not.toHaveBeenCalled();
  });

  it('a final report that replaced provisional copies offers the sentence as a tag and adds no row to the results', async () => {
    const { apply } = printService({
      findMany: [{ releasedAt: new Date('2026-12-05T05:00:00Z') }],
    });
    const ctx = await apply({
      ...REPORT,
      status: LabReportStatus.APPROVED,
      lastReleasedVersionId: null,
    });
    expect(ctx.variables.supersedes_provisional_text).toContain(
      'This final report supersedes provisional report(s) issued on',
    );
    // The backend adds nothing to the printed results (2026-12-23): the template decides whether to show the sentence.
    expect(JSON.stringify(ctx.sections.results)).not.toContain(
      'supersedes provisional report(s)',
    );
    expect(ctx.sections.results).toEqual(LIVE.sections.results);
  });

  it('a final report whose provisional copies were never superseded gets no sentence and no row', async () => {
    const { apply } = printService({ findMany: [] });
    const ctx = await apply({
      ...REPORT,
      status: LabReportStatus.APPROVED,
      lastReleasedVersionId: null,
    });
    expect(ctx.variables.supersedes_provisional_text).toBeUndefined();
    expect(ctx.sections.results).toEqual(LIVE.sections.results);
  });

  it('a normal report that never had a provisional copy is untouched', async () => {
    const { svc, apply } = printService({});
    const ctx = await apply({
      ...REPORT,
      status: LabReportStatus.APPROVED,
      lastReleasedVersionId: null,
      provisionalCount: 0,
    });
    expect(ctx).toBe(LIVE);
    expect(
      (
        svc as unknown as {
          prisma: { labReportVersion: { findMany: jest.Mock } };
        }
      ).prisma.labReportVersion.findMany,
    ).not.toHaveBeenCalled();
  });
});

describe('staff-only actions (B2B Referring Panel sessions are refused)', () => {
  const inPanel = <T>(fn: () => Promise<T>) =>
    tenantContext.run({ tenantId: 't1', referralPanelId: 'panel-A' }, fn);

  it('release, version list and version reprint are refused for a B2B session, before anything is read', async () => {
    const { svc, internals, tx } = makeService();
    const findMany = jest.fn();
    Object.assign(svc, {
      prisma: { labReportVersion: { findMany, findFirst: jest.fn() } },
    });
    await expect(inPanel(() => release(svc))).rejects.toBeInstanceOf(
      ReferralPanelAccessDeniedException,
    );
    await expect(
      inPanel(() => svc.listVersions('r1', 't1', 'b1')),
    ).rejects.toBeInstanceOf(ReferralPanelAccessDeniedException);
    await expect(
      inPanel(() => svc.printVersion('r1', 1, 't1', 'b1')),
    ).rejects.toBeInstanceOf(ReferralPanelAccessDeniedException);
    expect(internals.requireReport).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
    expect(tx.labReportVersion.create).not.toHaveBeenCalled();
  });
});

describe('template tags for status and provisional (single-test Latte context)', () => {
  const latte = (variables: Record<string, string>) =>
    (
      Object.create(LabReportService.prototype) as unknown as {
        buildTestLatteContext: (c: unknown) => {
          tests: Array<{
            report_status: string;
            report_status_label: string;
            is_provisional: boolean;
            provisional_released_at: string;
            supersedes_provisional_text: string;
          }>;
          report_status: string;
          report_status_label: string;
          is_provisional: string;
          provisional_released_at: string;
          supersedes_provisional_text: string;
        };
      }
    ).buildTestLatteContext({ variables, sections: { results: [] } });

  it('a provisional copy: $test->is_provisional is true, the status is the raw key and the label reads like the screen', () => {
    const ctx = latte({
      report_status: 'PROVISIONAL',
      report_status_label: 'Provisionally Approved',
      is_provisional: 'Yes',
      provisional_released_at: '05 Dec 2026 10:30',
    });
    expect(ctx.tests[0]?.is_provisional).toBe(true);
    // the release time, as `$test->provisional_released_at` and as the flat `{provisional_released_at}`
    expect(ctx.tests[0]?.provisional_released_at).toBe('05 Dec 2026 10:30');
    expect(ctx.provisional_released_at).toBe('05 Dec 2026 10:30');
    expect(ctx.tests[0]?.report_status).toBe('PROVISIONAL');
    expect(ctx.tests[0]?.report_status_label).toBe('Provisionally Approved');
    // the flat tokens are there too
    expect(ctx.is_provisional).toBe('Yes');
    expect(ctx.report_status).toBe('PROVISIONAL');
    expect(ctx.report_status_label).toBe('Provisionally Approved');
  });

  it('a final report: $test->is_provisional is false, the flat tag is present and empty', () => {
    const ctx = latte({
      report_status: 'APPROVED',
      report_status_label: 'Approved',
      is_provisional: '',
    });
    expect(ctx.tests[0]?.provisional_released_at).toBe('');
    expect(ctx.tests[0]?.is_provisional).toBe(false);
    expect(ctx.tests[0]?.report_status).toBe('APPROVED');
    expect(ctx.tests[0]?.report_status_label).toBe('Approved');
    expect(ctx.is_provisional).toBe('');
  });
});

describe('{supersedes_provisional_text}: the sentence is a tag the template places itself', () => {
  const latte = (variables: Record<string, string>) =>
    (
      Object.create(LabReportService.prototype) as unknown as {
        buildTestLatteContext: (c: unknown) => {
          tests: Array<{ supersedes_provisional_text: string }>;
          supersedes_provisional_text: string;
        };
      }
    ).buildTestLatteContext({ variables, sections: { results: [] } });

  it('a final report that replaced provisional copies: the sentence is available per test and as the flat tag', () => {
    const sentence =
      'This final report supersedes provisional report(s) issued on 05 Dec 2026 10:30.';
    const ctx = latte({
      report_status: 'APPROVED',
      report_status_label: 'Approved',
      is_provisional: '',
      supersedes_provisional_text: sentence,
    });
    expect(ctx.tests[0]?.supersedes_provisional_text).toBe(sentence);
    expect(ctx.supersedes_provisional_text).toBe(sentence);
  });

  it('any other report: the tag is present and empty, so the plain tag never prints as literal text', () => {
    const ctx = latte({
      report_status: 'APPROVED',
      report_status_label: 'Approved',
      is_provisional: '',
    });
    expect(ctx.tests[0]?.supersedes_provisional_text).toBe('');
    expect(ctx.supersedes_provisional_text ?? '').toBe('');
  });
});

describe('viewing one version (getVersion)', () => {
  const stored = (over: Record<string, unknown> = {}) => ({
    id: 'v2',
    versionNo: 2,
    note: 'Culture growing',
    nextUpdateText: 'In 48 hours',
    releasedById: 'p1',
    releasedByName: 'Dr A Kumar',
    releasedAt: new Date('2026-12-07T11:43:00Z'),
    endState: null,
    endedAt: null,
    endNote: null,
    snapshot: buildVersionSnapshot({ patient_name: 'Asha', test_name: 'LFT' }, [
      {
        parameter_name: 'Bilirubin',
        group_name: 'Liver',
        observed1: '<b>2.1</b>',
        observed1_raw: '2.1',
        unit: 'mg/dL',
        reference_display: '0.1 - 1.2',
        is_observed_1_abnormal: true,
        secret_internal_field: 'must not leak',
      },
    ]),
    ...over,
  });

  function viewService(row: Record<string, unknown> | null) {
    const svc = Object.create(LabReportService.prototype) as LabReportService;
    const findFirst = jest.fn().mockResolvedValue(row);
    const requireReport = jest
      .fn()
      .mockResolvedValue({ id: 'r1', lastReleasedVersionId: 'v2' });
    Object.assign(svc, {
      requireBranch: (b: string | null) => b,
      requireReport,
      logger: { warn: jest.fn() },
      prisma: { labReportVersion: { findFirst } },
    });
    return { svc, findFirst, requireReport };
  }

  it('returns the version facts and the frozen result rows, and flags the current copy', async () => {
    const { svc, findFirst } = viewService(stored());
    const v = await svc.getVersion('r1', 2, 't1', 'b1');
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        labReportId: 'r1',
        tenantId: 't1',
        versionNo: 2,
        deletedAt: null,
      },
    });
    expect(v).toMatchObject({
      versionNo: 2,
      note: 'Culture growing',
      nextUpdateText: 'In 48 hours',
      releasedByName: 'Dr A Kumar',
      endState: null,
      isCurrent: true,
    });
    expect(v.view?.variables.patient_name).toBe('Asha');
    expect(v.view?.results).toEqual([
      {
        parameterName: 'Bilirubin',
        groupName: 'Liver',
        observed1: '<b>2.1</b>',
        observed2: '',
        unit: 'mg/dL',
        methodology: '',
        referenceDisplay: '0.1 - 1.2',
        resultNote: '',
        overallResult: '',
        isObserved1Abnormal: true,
        isObserved2Abnormal: false,
      },
    ]);
    expect(JSON.stringify(v)).not.toContain('must not leak');
  });

  it('an older version is not flagged current and keeps how it ended', async () => {
    const { svc } = viewService(
      stored({
        id: 'v1',
        versionNo: 1,
        endState: LabReportVersionEndState.REPLACED,
      }),
    );
    const v = await svc.getVersion('r1', 1, 't1', 'b1');
    expect(v.isCurrent).toBe(false);
    expect(v.endState).toBe(LabReportVersionEndState.REPLACED);
  });

  it('a snapshot that cannot be read gives view null, never the live values', async () => {
    const { svc } = viewService(stored({ snapshot: { nonsense: true } }));
    const v = await svc.getVersion('r1', 2, 't1', 'b1');
    expect(v.view).toBeNull();
    expect(v.note).toBe('Culture growing');
  });

  it('an unknown version is "not found"', async () => {
    const { svc } = viewService(null);
    await expect(svc.getVersion('r1', 9, 't1', 'b1')).rejects.toBeInstanceOf(
      LabReportVersionNotFoundException,
    );
  });

  it.each([0, -1, 1.5, Number.NaN, 2147483648])(
    'version number %s is "not found" before anything is read',
    async (n) => {
      const { svc, findFirst, requireReport } = viewService(stored());
      await expect(svc.getVersion('r1', n, 't1', 'b1')).rejects.toBeInstanceOf(
        LabReportVersionNotFoundException,
      );
      expect(requireReport).not.toHaveBeenCalled();
      expect(findFirst).not.toHaveBeenCalled();
    },
  );

  it('is refused for a B2B Referring Panel session', async () => {
    const { svc, requireReport } = viewService(stored());
    await expect(
      tenantContext.run({ tenantId: 't1', referralPanelId: 'panel-A' }, () =>
        svc.getVersion('r1', 2, 't1', 'b1'),
      ),
    ).rejects.toBeInstanceOf(ReferralPanelAccessDeniedException);
    expect(requireReport).not.toHaveBeenCalled();
  });
});

describe('reprinting a version', () => {
  function reprintService(
    stored: { templateId: string | null } | null,
    active = true,
  ) {
    const svc = Object.create(LabReportService.prototype) as LabReportService;
    const print = jest.fn().mockResolvedValue(Buffer.from('pdf'));
    const findFirst = jest.fn().mockResolvedValue(stored);
    Object.assign(svc, {
      print,
      isActiveTemplate: jest.fn().mockResolvedValue(active),
      prisma: { labReportVersion: { findFirst } },
    });
    return { svc, print, findFirst };
  }

  it.each([0, -1, 1.5, Number.NaN, 2147483648, 99999999999])(
    'version number %s is "not found": nothing is looked up or printed',
    async (n) => {
      const { svc, print, findFirst } = reprintService({ templateId: null });
      await expect(
        svc.printVersion('r1', n, 't1', 'b1'),
      ).rejects.toBeInstanceOf(LabReportVersionNotFoundException);
      expect(findFirst).not.toHaveBeenCalled();
      expect(print).not.toHaveBeenCalled();
    },
  );

  it('the largest valid number is accepted', async () => {
    const { svc, print } = reprintService({ templateId: null });
    await svc.printVersion('r1', 2147483647, 't1', 'b1');
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('uses the layout the copy was released with, when it is still active', async () => {
    const { svc, print } = reprintService({ templateId: 'tpl-old' });
    await svc.printVersion('r1', 1, 't1', 'b1');
    expect((print.mock.calls[0] as unknown[])[3]).toBe('tpl-old');
  });

  it('an explicitly chosen layout wins over the stored one', async () => {
    const { svc, print, findFirst } = reprintService({ templateId: 'tpl-old' });
    await svc.printVersion('r1', 1, 't1', 'b1', 'tpl-chosen');
    expect((print.mock.calls[0] as unknown[])[3]).toBe('tpl-chosen');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('a stored layout that is no longer active falls back to the normal template choice', async () => {
    const { svc, print } = reprintService({ templateId: 'tpl-old' }, false);
    await svc.printVersion('r1', 1, 't1', 'b1');
    expect((print.mock.calls[0] as unknown[])[3]).toBeUndefined();
  });

  it('a copy released without a stored layout uses the normal template choice', async () => {
    const { svc, print } = reprintService({ templateId: null });
    await svc.printVersion('r1', 1, 't1', 'b1');
    expect((print.mock.calls[0] as unknown[])[3]).toBeUndefined();
  });
});

/**
 * CR-04 v4.0 (decision of 2026-12-16): the release from Validation Pending was removed, so the freeze is never
 * re-read from Master Data inside the release any more and the old "Master Data changed between the copy and the
 * freeze" refusal no longer exists. A report is Validated first; the release keeps what the Validate froze.
 */
describe('releaseProvisional never re-freezes from Master Data', () => {
  it('the freeze is always the "keep" mode, with no digest check, for a release from Result Done', async () => {
    const { svc, internals } = makeService();
    await expect(release(svc)).resolves.toBeDefined();
    expect(internals.freezeReport).toHaveBeenCalledTimes(1);
    expect(internals.freezeReport).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      'r1',
      LabReportFreezeSource.RELEASE_PROVISIONAL,
      'keep',
    );
  });
});
