import { LabReportStatus } from '@prisma/client';
import { LabReportService } from './lab-report.service';

/**
 * The signatories of a report are frozen when it is APPROVED (the day of signing) into the report's frozen-content row,
 * and print uses that copy for a finished report. Before: print read the doctor's name, designation, registration
 * number, qualification, certifications and signature image live every time, so a later change (or deleting the
 * doctor) rewrote every old report.
 */
jest.setTimeout(30_000);

const AT = new Date('2026-12-15T10:00:00Z');
const frozenSignatory = {
  name: 'Dr A (as signed)',
  designation: 'MD Pathology',
  registrationNumber: 'REG-1',
  qualification: 'MBBS, MD',
  certifications: 'NABL Authorized',
  signatureImage: 'dev/t1/2026/12/15/sign-ab12cd.png',
};
const frozenApprover = {
  name: 'Dr A (as signed)',
  designation: 'MD Pathology',
  certifications: 'NABL Authorized',
  qualification: 'MBBS, MD',
  registrationNo: 'REG-1',
  signatureImage: 'dev/t1/2026/12/15/sign-ab12cd.png',
};
const liveSignatory = {
  name: 'Dr A (changed today)',
  designation: 'DNB',
  signatureImage: 'dev/t1/2027/05/01/new-sign-ff00aa.png',
};
const liveApprover = {
  name: 'Dr A (changed today)',
  designation: 'DNB',
  certifications: '',
  qualification: '',
  registrationNo: '',
  signatureImage: 'dev/t1/2027/05/01/new-sign-ff00aa.png',
};

// ── Approve ──────────────────────────────────────────────────────────────────────────────────────────────
function makeApprove(opts: { rowExists: boolean }) {
  const order: string[] = [];
  const updateMany = jest.fn(() => {
    order.push('write-frozen-signatories');
    return Promise.resolve({ count: opts.rowExists ? 1 : 0 });
  });
  const tx = {
    labReport: {
      update: jest.fn().mockResolvedValue({ id: 'r1' }),
      findFirst: jest.fn().mockResolvedValue({ lastReleasedVersionId: null }),
      // the under-lock status recheck of Approve (W7 follow-up) reads the report's status again
      findUnique: jest.fn().mockResolvedValue({ status: 'RESULT_DONE' }),
    },
    labReportNote: { create: jest.fn() },
    labReportFrozenContent: { updateMany },
  };
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  const columns = {
    signatoryAuthority1Id: 'doc1',
    signatoryAuthority1Type: 'CONSULTANT_DOCTOR',
  };
  const resolveStoredSignatories = jest.fn(() => {
    order.push('resolve-signatories');
    return Promise.resolve([frozenSignatory]);
  });
  const resolveApprovingDoctor = jest.fn(() => {
    order.push('resolve-approver');
    return Promise.resolve(frozenApprover);
  });
  Object.assign(svc, {
    requireBranch: (b: string) => b,
    requireReport: jest.fn().mockResolvedValue({
      id: 'r1',
      status: LabReportStatus.RESULT_DONE,
      branchId: 'A',
      orderItemId: 'item1',
      reportingDeferredUntil: null,
      isNablTat: false,
    }),
    resolveSignatoryColumns: jest.fn().mockResolvedValue(columns),
    resolveStoredSignatories,
    resolveApprovingDoctor,
    freezeNotePrintChoice: jest.fn().mockResolvedValue({}),
    tatService: {
      buildApprovalSnapshot: jest.fn().mockResolvedValue({
        tatStartAt: null,
        tatNetMinutes: null,
        tatMaxMinutes: null,
        tatBand: null,
      }),
    },
    lockReportForWrite: jest.fn().mockResolvedValue(undefined),
    endLiveVersion: jest.fn().mockResolvedValue(undefined),
    recordHistory: jest.fn().mockResolvedValue(undefined),
    prisma: {
      withTenant: jest.fn((_t: string, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    },
  });
  return {
    svc,
    updateMany,
    order,
    columns,
    resolveStoredSignatories,
    resolveApprovingDoctor,
    update: tx.labReport.update,
  };
}

describe('approve() freezes the signatories', () => {
  it('copies the signatories and the approver onto the existing frozen-content row, stamped with the approval instant', async () => {
    const m = makeApprove({ rowExists: true });
    await m.svc.approve('r1', 't1', 'A', 'actor', {});
    expect(m.updateMany).toHaveBeenCalledTimes(1);
    const arg = (m.updateMany.mock.calls as unknown[][])[0]![0] as {
      where: unknown;
      data: Record<string, unknown>;
    };
    expect(arg.where).toEqual({
      labReportId: 'r1',
      tenantId: 't1',
      deletedAt: null,
    });
    expect(arg.data.signatories).toEqual([frozenSignatory]);
    expect(arg.data.approver).toEqual(frozenApprover);
    const approvedAt = (m.update.mock.calls as unknown[][])[0]![0] as {
      data: { approvedAt: Date };
    };
    expect(arg.data.signatoriesFrozenAt).toBe(approvedAt.data.approvedAt);
  });

  it('resolves the signatories from the slots being stored now (not the report as loaded)', async () => {
    const m = makeApprove({ rowExists: true });
    await m.svc.approve('r1', 't1', 'A', 'actor', {});
    expect(m.resolveStoredSignatories).toHaveBeenCalledWith(m.columns, 't1');
    expect(m.resolveApprovingDoctor).toHaveBeenCalledWith(m.columns, 't1');
  });

  it('reads the doctors BEFORE the transaction (a read made inside it would not carry the tenant under RLS)', async () => {
    const m = makeApprove({ rowExists: true });
    await m.svc.approve('r1', 't1', 'A', 'actor', {});
    expect(m.order).toEqual([
      'resolve-signatories',
      'resolve-approver',
      'write-frozen-signatories',
    ]);
  });

  it('an old report with no frozen-content row: approves normally and nothing is created', async () => {
    const m = makeApprove({ rowExists: false });
    await expect(m.svc.approve('r1', 't1', 'A', 'actor', {})).resolves.toEqual({
      id: 'r1',
    });
    expect(m.updateMany).toHaveBeenCalledTimes(1);
  });
});

// ── Print ────────────────────────────────────────────────────────────────────────────────────────────────
function makePrint(opts: {
  status: LabReportStatus;
  frozenRow: Record<string, unknown> | null;
}) {
  const rep = {
    id: 'r1',
    status: opts.status,
    branchId: 'A',
    orderItemId: 'item1',
    memberBranchLabTestId: null,
    excludedNoteSections: [],
    orderItem: {
      direct: null,
      branchLabPanelId: null,
      branchLabTestId: 'test1',
      branchLabTest: { testName: 'TSH' },
      branchLabPanel: null,
      order: {
        id: 'o1',
        orderCode: 'ORD-1',
        orderDate: new Date('2026-10-01'),
        orderTime: null,
        createdAt: new Date('2026-10-01T05:00:00.000Z'),
        externalOrderId: null,
        orderIdBarcode: null,
        orderIdQrCode: null,
        referredByDoctor: null,
        referralPanel: null,
        patient: {
          firstName: 'Rahul',
          middleName: null,
          lastName: 'Kumar',
          salutation: null,
          dateOfBirth: null,
          age: 30,
          ageType: 'YEARS',
          gender: null,
          umId: null,
          mobile: null,
          addressLine1: null,
          photoUrl: null,
        },
      },
    },
    parameterNotes: [],
    contentSections: {
      usefulFor: null,
      interpretation: null,
      limitations: null,
      remarks: null,
      references: null,
    },
    attachments: [],
    resultValues: [],
  };
  const findFirst = jest.fn().mockResolvedValue(opts.frozenRow);
  const resolveStoredSignatories = jest.fn().mockResolvedValue([liveSignatory]);
  const resolveApprovingDoctor = jest.fn().mockResolvedValue(liveApprover);
  const svc = Object.create(LabReportService.prototype) as LabReportService;
  Object.assign(svc, {
    config: { get: jest.fn() },
    logger: { warn: jest.fn(), log: jest.fn() },
    loadReportDetail: jest.fn().mockResolvedValue(rep),
    findById: jest.fn().mockResolvedValue(rep),
    resolveStoredSignatories,
    resolveApprovingDoctor,
    siblingReportIds: jest.fn().mockResolvedValue(['r1']),
    requireBranch: (b: string) => b,
    technicianSettingsService: {
      getNotesPrintSwitches: jest
        .fn()
        .mockResolvedValue({ labTest: true, labPanel: true }),
    },
    tenantService: {
      getLocale: jest.fn().mockResolvedValue({
        timezone: 'Asia/Kolkata',
        dateFormat: 'DD/MM/YYYY',
        timeFormat: 'HH:mm',
      }),
    },
    prisma: {
      orderSampleTest: { findMany: jest.fn().mockResolvedValue([]) },
      orderDiagnostics: { findUnique: jest.fn().mockResolvedValue(null) },
      labReport: {
        aggregate: jest.fn().mockResolvedValue({ _max: { approvedAt: null } }),
      },
      labReportNote: { findFirst: jest.fn().mockResolvedValue(null) },
      labTestResultParam: { findMany: jest.fn().mockResolvedValue([]) },
      labReportOverallResult: { findMany: jest.fn().mockResolvedValue([]) },
      labReportFrozenContent: { findFirst },
    },
  });
  return { svc, findFirst, resolveStoredSignatories, resolveApprovingDoctor };
}

const printed = async (m: ReturnType<typeof makePrint>) =>
  (await m.svc.buildPrintContext('r1', 't1', 'A', false)) as unknown as {
    variables: Record<string, string>;
    signatories: unknown[];
  };

const frozenRow = {
  signatories: [frozenSignatory],
  approver: frozenApprover,
  signatoriesFrozenAt: AT,
};

describe('print uses the signatories frozen at approval', () => {
  it('finished report with a frozen copy: prints the day-of-signing signatories and approver tags, never the live doctor', async () => {
    const m = makePrint({
      status: LabReportStatus.APPROVED,
      frozenRow,
    });
    const ctx = await printed(m);
    expect(ctx.signatories).toEqual([frozenSignatory]);
    expect(ctx.variables.report_approved_by_name).toBe('Dr A (as signed)');
    expect(ctx.variables.report_approved_by_designation).toBe('MD Pathology');
    expect(ctx.variables.report_approved_by_registration_no).toBe('REG-1');
    expect(ctx.variables.report_approved_by_signature).toBe(
      'dev/t1/2026/12/15/sign-ab12cd.png',
    );
    expect(m.resolveStoredSignatories).not.toHaveBeenCalled();
    expect(m.resolveApprovingDoctor).not.toHaveBeenCalled();
  });

  it('the doctor changed or was deleted later: the old report still prints the signatory as signed', async () => {
    // Live resolution would now give "changed today" (or nothing for a deleted doctor); the frozen copy is unaffected.
    const m = makePrint({ status: LabReportStatus.PUBLISHED, frozenRow });
    const ctx = await printed(m);
    expect(ctx.variables.report_approved_by_name).not.toContain('today');
    expect(ctx.signatories).toHaveLength(1);
  });

  it('a frozen approval with no doctor prints no signatory (it does NOT fall back to live)', async () => {
    const m = makePrint({
      status: LabReportStatus.APPROVED,
      frozenRow: { signatories: [], approver: null, signatoriesFrozenAt: AT },
    });
    const ctx = await printed(m);
    expect(ctx.signatories).toEqual([]);
    expect(ctx.variables.report_approved_by_name).toBe('');
    expect(m.resolveStoredSignatories).not.toHaveBeenCalled();
  });

  it('an old finished report with no frozen-content row: live, exactly as before', async () => {
    const m = makePrint({ status: LabReportStatus.APPROVED, frozenRow: null });
    const ctx = await printed(m);
    expect(ctx.signatories).toEqual([liveSignatory]);
    expect(ctx.variables.report_approved_by_name).toBe('Dr A (changed today)');
  });

  it('a frozen-content row that is not signatory-frozen (wording frozen at Validate, not approved yet): live', async () => {
    const m = makePrint({
      status: LabReportStatus.APPROVED,
      frozenRow: {
        signatories: null,
        approver: null,
        signatoriesFrozenAt: null,
      },
    });
    const ctx = await printed(m);
    expect(ctx.signatories).toEqual([liveSignatory]);
  });

  it('damaged stored JSON: live, never a partial signature block', async () => {
    const m = makePrint({
      status: LabReportStatus.APPROVED,
      frozenRow: {
        signatories: [{ designation: 'no name' }],
        approver: null,
        signatoriesFrozenAt: AT,
      },
    });
    const ctx = await printed(m);
    expect(ctx.signatories).toEqual([liveSignatory]);
  });

  it('a report that is not finished never reads the frozen copy (it is read only while printable)', async () => {
    const m = makePrint({
      status: LabReportStatus.SAVED,
      frozenRow,
    });
    const ctx = await printed(m);
    expect(m.findFirst).not.toHaveBeenCalled();
    expect(ctx.signatories).toEqual([liveSignatory]);
  });
});
