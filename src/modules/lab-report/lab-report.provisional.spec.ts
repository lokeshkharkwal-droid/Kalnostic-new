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
  const status = opts.status ?? LabReportStatus.VALIDATION_PENDING;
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
  it('from Validation Pending: validates on the way, stores version 1 and sets PROVISIONAL', async () => {
    const { svc, tx, internals } = makeService();
    await release(svc);

    // W2/W3: frozen now, rewriting everything, and marked as written by the provisional release
    expect(internals.freezeReport).toHaveBeenCalledTimes(1);
    expect(internals.freezeReport).toHaveBeenCalledWith(
      tx,
      't1',
      'r1',
      LabReportFreezeSource.RELEASE_PROVISIONAL,
      'refresh',
      expect.any(Function),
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
        validatedBy: 'p1',
      }) as Record<string, unknown>,
    });
    // history: the validate step, then the release
    const actions = internals.recordHistory.mock.calls.map(
      (c: unknown[]) => c[5],
    );
    expect(actions).toEqual(['validate', 'release_provisional']);
  });

  it('from Result Done: no validate step, validatedAt is left alone', async () => {
    const { svc, tx, internals } = makeService({
      status: LabReportStatus.RESULT_DONE,
    });
    await release(svc);
    const data = (
      tx.labReport.update.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(data).not.toHaveProperty('validatedAt');
    expect(
      internals.recordHistory.mock.calls.map((c: unknown[]) => c[5]),
    ).toEqual(['release_provisional']);
  });

  it("from Result Done: what the earlier Validate froze is KEPT, not replaced by today's Master Data (D3b)", async () => {
    const { svc, tx, internals } = makeService({
      status: LabReportStatus.RESULT_DONE,
    });
    await release(svc);
    expect(internals.freezeReport).toHaveBeenCalledTimes(1);
    expect(internals.freezeReport).toHaveBeenCalledWith(
      tx,
      't1',
      'r1',
      LabReportFreezeSource.RELEASE_PROVISIONAL,
      'keep',
      undefined,
    );
  });

  it('stores "Result awaited" for blank and missing parameters inside the snapshot', async () => {
    const { svc, tx } = makeService({
      missing: [{ name: 'Sensitivity', group: 'Micro' }],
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

  it('a new release replaces the earlier one: version number goes up and the old copy is marked REPLACED', async () => {
    const { svc, tx } = makeService({
      status: LabReportStatus.RESULT_DONE,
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

  it.each([LabReportStatus.VALIDATION_PENDING, LabReportStatus.RESULT_DONE])(
    'asks for the access permission of the status the report is in (%s)',
    async (status) => {
      const { svc } = makeService({ status });
      const check = jest.fn().mockResolvedValue(undefined);
      await release(svc, 'Culture growing', check);
      expect(check).toHaveBeenCalledWith(status);
    },
  );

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

  it('refused with a conflict when the status changed while the copy was being built', async () => {
    const { svc, tx } = makeService({
      lockedStatus: LabReportStatus.RESULT_DONE,
    });
    await expect(release(svc)).rejects.toBeInstanceOf(
      ProvisionalReleaseConflictException,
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
    expect(ctx.variables.report_status).toBe('Provisional Result Done');
    expect(ctx.variables.is_provisional).toBe('Yes');
    expect(ctx.variables.provisional_banner).toBe('Yes');
    const rows = ctx.sections.results;
    expect(rows[0]?.parameter_name).toBe('PROVISIONAL, NOT FINAL');
    expect(rows.map((r) => r.observed1)).toContain('12');
    expect(rows.map((r) => r.observed1)).not.toContain('99');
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

  it('a version with an unreadable snapshot still says "Provisional Result Done" / is_provisional, not the live status', async () => {
    const { apply } = printService({
      findFirst: { ...VERSION, snapshot: { broken: true } },
    });
    const ctx = await apply({ ...REPORT, status: LabReportStatus.APPROVED });
    expect(ctx.variables.report_status).toBe('Provisional Result Done');
    expect(ctx.variables.is_provisional).toBe('Yes');
    // Still no page-wide banner or signatures: it is the same safe "pending" paper as before.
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

  it('a final report that replaced provisional copies says so, on its first row', async () => {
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
    expect(String(ctx.sections.results[0]?.observed1)).toContain(
      'supersedes provisional report(s)',
    );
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
          tests: Array<{ report_status: string; is_provisional: boolean }>;
          report_status: string;
          is_provisional: string;
        };
      }
    ).buildTestLatteContext({ variables, sections: { results: [] } });

  it('a provisional copy: $test->is_provisional is true and the status reads like the screen', () => {
    const ctx = latte({
      report_status: 'Provisional Result Done',
      is_provisional: 'Yes',
    });
    expect(ctx.tests[0]?.is_provisional).toBe(true);
    expect(ctx.tests[0]?.report_status).toBe('Provisional Result Done');
    // the flat tokens are there too
    expect(ctx.is_provisional).toBe('Yes');
    expect(ctx.report_status).toBe('Provisional Result Done');
  });

  it('a final report: $test->is_provisional is false, the flat tag is present and empty', () => {
    const ctx = latte({ report_status: 'Approved', is_provisional: '' });
    expect(ctx.tests[0]?.is_provisional).toBe(false);
    expect(ctx.tests[0]?.report_status).toBe('Approved');
    expect(ctx.is_provisional).toBe('');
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
 * Follow-up to Phase 2: the released copy is built from today's Master Data BEFORE the transaction, while the freeze
 * (releasing from Validation Pending validates the report on the way) re-reads Master Data INSIDE it. These tests run the
 * REAL freeze with a Master Data edit landing in between, and prove the release is refused instead of storing a copy
 * that disagrees with the frozen report.
 */
describe('releaseProvisional from Validation Pending: Master Data changes before the freeze', () => {
  const PARAM = (name: string, over: Record<string, unknown> = {}) => ({
    id: 'p1',
    parameterName: name,
    parameterCode: 'HB',
    parameterType: 'MEASURED',
    groupName: 'CBC',
    sortOrder: 1,
    resultType: 'QUANTITATIVE',
    abnormalFlagLogic: null,
    notes: null,
    ...over,
  });
  const READING = {
    id: 'v1',
    resultParamId: 'p1',
    observed1: '12',
    observed2: null,
    flagOption: 'DEFAULT',
    highlightLogic: null,
    referenceRangeId: null,
    printSnapshot: null,
  };
  const REPORT_ROW = (testName: string, useful: string | null) => ({
    labTestId: 'lt1',
    usefulFor: null,
    interpretationOfResults: null,
    limitations: null,
    remarks: null,
    references: null,
    orderItem: {
      direct: null,
      branchLabTest: { testName },
      branchLabPanel: null,
    },
    _useful: useful,
  });
  const MASTER = (useful: string | null) => ({
    usefulFor: useful,
    interpretationOfResults: null,
    limitations: null,
    remarks: null,
    references: null,
  });

  /** A reader (the outer client, or the transaction) that sees one definition of the test. */
  const reader = (
    paramName: string,
    testName: string,
    useful: string | null,
    over: Record<string, unknown> = {},
  ) => ({
    labReportResultValue: { findMany: jest.fn().mockResolvedValue([READING]) },
    labTestResultParam: {
      findMany: jest.fn().mockResolvedValue([PARAM(paramName, over)]),
    },
    labTestReferenceRange: { findMany: jest.fn().mockResolvedValue([]) },
    labReport: {
      findFirst: jest.fn().mockResolvedValue(REPORT_ROW(testName, useful)),
    },
    labTest: { findFirst: jest.fn().mockResolvedValue(MASTER(useful)) },
  });

  /** A service whose FREEZE is the real one; `outer` is what the pre-transaction digest sees, `inTx` what the freeze sees. */
  function wire(
    outer: ReturnType<typeof reader>,
    inTx: ReturnType<typeof reader>,
  ) {
    const made = makeService();
    const { svc, tx, internals } = made;
    const { labReport: inTxReport, ...inTxTables } = inTx;
    Object.assign(tx.labReport, inTxReport);
    const upsert = jest.fn().mockResolvedValue({});
    Object.assign(tx, inTxTables, {
      $executeRaw: jest.fn().mockResolvedValue(1),
      labReportFrozenContent: { upsert },
    });
    Object.assign(svc as unknown as { prisma: object }, {
      prisma: {
        withTenant: jest.fn(
          (_t: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
        ),
        ...outer,
      },
    });
    // use the service's REAL freeze wrapper instead of the mock
    const real = (
      LabReportService.prototype as unknown as {
        freezeReport: (...a: unknown[]) => Promise<void>;
      }
    ).freezeReport;
    internals.freezeReport.mockImplementation((...a: unknown[]) =>
      real.apply(svc, a),
    );
    Object.assign(svc, { logger: { warn: jest.fn() } });
    return {
      ...made,
      upsert,
      execRaw: (tx as unknown as { $executeRaw: jest.Mock }).$executeRaw,
    };
  }

  it('nothing changed: the release goes through and the freeze is written', async () => {
    const { svc, tx, upsert, execRaw } = wire(
      reader('Hb', 'CBC', 'u'),
      reader('Hb', 'CBC', 'u'),
    );
    await expect(release(svc)).resolves.toBeDefined();
    expect(execRaw).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(tx.labReportVersion.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a parameter is renamed', reader('Hb (renamed)', 'CBC', 'u')],
    [
      'a parameter moves to another group',
      reader('Hb', 'CBC', 'u', { groupName: 'Other' }),
    ],
    ['a parameter is re-ordered', reader('Hb', 'CBC', 'u', { sortOrder: 9 })],
    ['the test is renamed', reader('Hb', 'CBC (renamed)', 'u')],
    ['a master text is edited', reader('Hb', 'CBC', 'edited text')],
  ])(
    '%s between the copy and the freeze: refused with 409, nothing written',
    async (_name, changed) => {
      const { svc, tx, upsert, execRaw } = wire(
        reader('Hb', 'CBC', 'u'),
        changed,
      );
      await expect(release(svc)).rejects.toBeInstanceOf(
        ProvisionalReleaseConflictException,
      );
      expect(execRaw).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
      expect(tx.labReportVersion.create).not.toHaveBeenCalled();
      expect(tx.labReport.update).not.toHaveBeenCalled();
    },
  );

  it('the parameter code is frozen too (W2), so a changed code also refuses', async () => {
    const { svc } = wire(
      reader('Hb', 'CBC', 'u'),
      reader('Hb', 'CBC', 'u', { parameterCode: 'HB-2' }),
    );
    // the code IS part of the snapshot's identity metadata, so this one does refuse: it must, or the snapshot would disagree
    await expect(release(svc)).rejects.toBeInstanceOf(
      ProvisionalReleaseConflictException,
    );
  });

  it('an edit that changes nothing that is frozen (a print style no reading is out of range for) does not refuse', async () => {
    const { svc } = wire(
      reader('Hb', 'CBC', 'u'),
      reader('Hb', 'CBC', 'u', { abnormalFlagLogic: 'BOLD_ONLY' }),
    );
    await expect(release(svc)).resolves.toBeDefined();
  });

  it('from Result Done there is no digest and no refusal (the earlier freeze is kept, nothing is re-read from Master Data)', async () => {
    const made = makeService({ status: LabReportStatus.RESULT_DONE });
    const { svc, internals } = made;
    await expect(release(svc)).resolves.toBeDefined();
    expect(internals.freezeReport).toHaveBeenCalledWith(
      expect.anything(),
      't1',
      'r1',
      LabReportFreezeSource.RELEASE_PROVISIONAL,
      'keep',
      undefined,
    );
  });
});
