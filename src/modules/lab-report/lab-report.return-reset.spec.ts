import { LabReportStatus, Prisma } from '@prisma/client';
import { LabReportService } from './lab-report.service';

/** The first argument of a mock's first call, typed (jest mocks are `any`). */
function firstArg<T>(mock: jest.Mock): T {
  return (mock.mock.calls as unknown[][])[0]?.[0] as T;
}
type WithWhere = {
  where: {
    OR: Array<{
      status?: { in: LabReportStatus[] };
      lastReleasedVersionId?: { not: null };
    }>;
  };
};
type WithData = { data: Record<string, unknown> };

/**
 * A transferred test sent back for a repeat: allowed below Result Done, and the
 * report is reset for the sending branch.
 */
function build() {
  const tx = {
    labReport: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    labReportResultValue: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({}),
    },
    labTestResultParam: { findMany: jest.fn().mockResolvedValue([]) },
    reRunRequest: { updateMany: jest.fn().mockResolvedValue({}) },
    criticalAlert: { updateMany: jest.fn().mockResolvedValue({}) },
    outOfRangeFlag: { updateMany: jest.fn().mockResolvedValue({}) },
    deltaCheck: { updateMany: jest.fn().mockResolvedValue({}) },
    scheduledTest: { updateMany: jest.fn().mockResolvedValue({}) },
    multiStepTestProcess: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportHistory: { create: jest.fn().mockResolvedValue({}) },
    labReportOverallResult: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportFrozenContent: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportParameterNote: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportNote: {
      updateMany: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn(),
    },
    labReportAttachment: {
      updateMany: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn(),
    },
    tatAdjustment: { updateMany: jest.fn().mockResolvedValue({}) },
    labReportInventoryUsage: { updateMany: jest.fn(), deleteMany: jest.fn() },
  };
  const service = Object.create(LabReportService.prototype) as LabReportService;
  return { service, tx };
}

describe('LabReportService.canReturnToSender', () => {
  it('is true when no report has a validated result', async () => {
    const { service, tx } = build();
    await expect(
      service.canReturnToSender(tx as never, 't1', ['r1', 'r2']),
    ).resolves.toBe(true);
  });

  it('asks about Result Done, Provisional, Approved and Published, and about a live released Provisional version (CR-04)', async () => {
    const { service, tx } = build();
    await service.canReturnToSender(tx as never, 't1', ['r1']);
    const { where } = firstArg<WithWhere>(tx.labReport.findFirst);
    expect(where.OR[0]?.status?.in).toEqual([
      LabReportStatus.RESULT_DONE,
      LabReportStatus.PROVISIONAL,
      LabReportStatus.APPROVED,
      LabReportStatus.PUBLISHED,
    ]);
    expect(where.OR[1]).toEqual({ lastReleasedVersionId: { not: null } });
  });

  it('is false when one report is validated', async () => {
    const { service, tx } = build();
    tx.labReport.findFirst.mockResolvedValue({ id: 'r2' });
    await expect(
      service.canReturnToSender(tx as never, 't1', ['r1', 'r2']),
    ).resolves.toBe(false);
  });

  it('is true for no reports and does not query', async () => {
    const { service, tx } = build();
    await expect(
      service.canReturnToSender(tx as never, 't1', []),
    ).resolves.toBe(true);
    expect(tx.labReport.findFirst).not.toHaveBeenCalled();
  });
});

describe('LabReportService.resetReportsForReturn', () => {
  it('W3: a return for repeat clears what the report froze (print snapshots and frozen content) BEFORE soft-deleting the readings', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
      { id: 'r2', status: LabReportStatus.PENDING },
    ]);
    const order: string[] = [];
    tx.labReportFrozenContent.updateMany.mockImplementation(() => {
      order.push('frozen-content');
      return Promise.resolve({ count: 1 });
    });
    tx.labReportResultValue.updateMany.mockImplementation(
      (a: { data: Record<string, unknown> }) => {
        order.push(
          'printSnapshot' in a.data && 'deletedAt' in a.data
            ? 'values-soft-deleted'
            : 'snapshots',
        );
        return Promise.resolve({ count: 1 });
      },
    );
    await service.resetReportsForReturn(tx as never, 't1', ['r1', 'r2'], 'u1');
    expect(tx.labReportFrozenContent.updateMany).toHaveBeenCalledWith({
      where: {
        labReportId: { in: ['r1', 'r2'] },
        tenantId: 't1',
        deletedAt: null,
      },
      data: { deletedAt: expect.any(Date) as Date },
    });
    expect(order.indexOf('frozen-content')).toBeLessThan(
      order.indexOf('values-soft-deleted'),
    );
  });

  it('clears values and worklist entries, resets the report and removes the lock', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');

    const soft = { deletedAt: expect.any(Date) as Date };
    const byReport = { labReportId: { in: ['r1'] }, deletedAt: null };
    // The result values go too, and the Default / Highlight / Not Highlight choice starts over with them
    // (the soft-deleted row is revived by the next save, so an old choice must not survive).
    expect(tx.labReportResultValue.updateMany).toHaveBeenCalledWith({
      where: byReport,
      data: {
        ...soft,
        flagOption: 'DEFAULT',
        highlightLogic: null,
        printSnapshot: Prisma.DbNull,
      },
    });
    for (const model of [
      tx.reRunRequest,
      tx.criticalAlert,
      tx.outOfRangeFlag,
      tx.deltaCheck,
      tx.scheduledTest,
      tx.multiStepTestProcess,
      tx.labReportOverallResult,
      // The technician's own parameter Notes go too: the configured Note shows again.
      tx.labReportParameterNote,
      tx.labReportAttachment,
      tx.tatAdjustment,
    ]) {
      expect(model.updateMany).toHaveBeenCalledWith({
        where: byReport,
        data: soft,
      });
    }
    const { data } = firstArg<WithData>(tx.labReport.updateMany);
    expect(data).toMatchObject({
      status: LabReportStatus.PENDING,
      savedAt: null,
      submittedAt: null,
      validatedAt: null,
      approvedAt: null,
      publishedAt: null,
      tatStartAt: null,
      tatBand: null,
      // the old attempt's stopwatch does not carry into the new one
      tatEndAt: null,
      tatIsRunning: false,
      tatLastTickAt: null,
      reportingDeferredUntil: null,
      isLocked: false,
      lockedAt: null,
      lockedBy: null,
      lockNotes: null,
    });
  });

  it('clears the five Notes-section texts', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(firstArg<WithData>(tx.labReport.updateMany).data).toMatchObject({
      usefulFor: null,
      interpretationOfResults: null,
      limitations: null,
      remarks: null,
      references: null,
    });
  });

  it('clears the saved choice of which Notes sections print (all five print again)', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(firstArg<WithData>(tx.labReport.updateMany).data).toMatchObject({
      excludedNoteSections: [],
    });
  });

  it('soft-deletes the technician and automatic notes but never ORDER or SAMPLE notes', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(tx.labReportNote.updateMany).toHaveBeenCalledTimes(1);
    const { where, data } = firstArg<{
      where: { category: { in: string[] }; deletedAt: null };
      data: { deletedAt: Date };
    }>(tx.labReportNote.updateMany);
    expect(data.deletedAt).toBeInstanceOf(Date);
    expect(where.deletedAt).toBeNull();
    expect(where.category.in).toEqual(
      expect.arrayContaining([
        'TECH',
        'LOCK',
        'DELTA',
        'CRITICAL_ALERT',
        'OUT_OF_RANGE',
        'RE_RUN',
        'SCHEDULE',
        'ERROR_REPORTED',
        'RESULT_REJECTED',
        'UPDATE_STATUS',
        'MULTI_STEP',
      ]),
    );
    expect(where.category.in).not.toContain('ORDER');
    expect(where.category.in).not.toContain('SAMPLE');
  });

  it('never touches reagent usage and never hard-deletes anything', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(tx.labReportInventoryUsage.updateMany).not.toHaveBeenCalled();
    expect(tx.labReportInventoryUsage.deleteMany).not.toHaveBeenCalled();
    expect(tx.labReportNote.deleteMany).not.toHaveBeenCalled();
    expect(tx.labReportAttachment.deleteMany).not.toHaveBeenCalled();
  });

  it('names the cleared Notes sections on the history line, never their text', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      {
        id: 'r1',
        status: LabReportStatus.VALIDATION_PENDING,
        usefulFor: '<p>screening <strong>only</strong></p>',
        interpretationOfResults: null,
        limitations: 'haemolysed',
        remarks: null,
        references: null,
      },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    const { data } = firstArg<{ data: { notes?: string } }>(
      tx.labReportHistory.create,
    );
    expect(data.notes).toBe(
      'Notes cleared for the repeat: Useful for, Limitations',
    );
    expect(data.notes).not.toContain('screening');
    expect(data.notes).not.toContain('haemolysed');
    expect(data.notes).not.toContain('<');
  });

  it('lists all five sections in their screen order when all held text', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      {
        id: 'r1',
        status: LabReportStatus.SAVED,
        usefulFor: 'a',
        interpretationOfResults: 'b',
        limitations: 'c',
        remarks: 'd',
        references: 'e',
      },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(
      firstArg<{ data: { notes?: string } }>(tx.labReportHistory.create).data
        .notes,
    ).toBe(
      'Notes cleared for the repeat: Useful for, Interpretation, Limitations, Remarks, References',
    );
  });

  it('leaves out a section that was only blank (an emptied editor)', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      {
        id: 'r1',
        status: LabReportStatus.SAVED,
        usefulFor: '   ',
        interpretationOfResults: '',
        limitations: null,
        remarks: 'kept out of the text, in the list',
        references: null,
      },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(
      firstArg<{ data: { notes?: string } }>(tx.labReportHistory.create).data
        .notes,
    ).toBe('Notes cleared for the repeat: Remarks');
  });

  describe('the Audit Trail keeps the values a return / repeat / fresh-sample re-run clears', () => {
    const reading = (reportId: string, id: string, o1: string | null) => ({
      labReportId: reportId,
      resultParamId: id,
      observed1: o1,
      observed2: null,
      unit: 'g/dL',
      methodology: null,
      referenceDisplay: null,
      source: 'MANUAL',
      printSnapshot: null,
    });
    const report = (id: string, extra = {}) => ({
      id,
      status: LabReportStatus.SAVED,
      usefulFor: null,
      interpretationOfResults: null,
      limitations: null,
      remarks: null,
      references: null,
      ...extra,
    });
    const noteOf = (tx: ReturnType<typeof build>['tx'], reportId: string) =>
      (
        tx.labReportHistory.create.mock.calls as Array<
          [{ data: { labReportId: string; notes?: string } }]
        >
      ).find(([a]) => a.data.labReportId === reportId)?.[0].data.notes;

    it('lists each value on the returned_for_repeat line, per report, in one read', async () => {
      const { service, tx } = build();
      tx.labReport.findMany.mockResolvedValue([report('r1'), report('r2')]);
      tx.labReportResultValue.findMany.mockResolvedValue([
        reading('r1', 'a', '9.5'),
        reading('r2', 'a', '12'),
        reading('r2', 'b', '250'),
        reading('r1', 'c', null),
      ]);
      tx.labTestResultParam.findMany.mockResolvedValue([
        { id: 'a', parameterName: 'Hemoglobin' },
        { id: 'b', parameterName: 'Platelets' },
        { id: 'c', parameterName: 'Other' },
      ]);
      await service.resetReportsForReturn(
        tx as never,
        't1',
        ['r1', 'r2'],
        'u1',
      );
      expect(tx.labReportResultValue.findMany).toHaveBeenCalledTimes(1);
      expect(noteOf(tx, 'r1')).toBe(
        'Results cleared for the repeat — Hemoglobin: 9.5 g/dL',
      );
      expect(noteOf(tx, 'r2')).toBe(
        'Results cleared for the repeat — Hemoglobin: 12 g/dL; Platelets: 250 g/dL',
      );
    });

    it('reads the values BEFORE it soft-deletes them', async () => {
      const { service, tx } = build();
      tx.labReport.findMany.mockResolvedValue([report('r1')]);
      await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
      const read =
        tx.labReportResultValue.findMany.mock.invocationCallOrder[0]!;
      const clear =
        tx.labReportResultValue.updateMany.mock.invocationCallOrder[0]!;
      expect(read).toBeLessThan(clear);
    });

    it('joins the cleared Notes sections and the cleared values in the one line', async () => {
      const { service, tx } = build();
      tx.labReport.findMany.mockResolvedValue([
        report('r1', { usefulFor: '<p>x</p>', remarks: 'y' }),
      ]);
      tx.labReportResultValue.findMany.mockResolvedValue([
        reading('r1', 'a', '9.5'),
      ]);
      tx.labTestResultParam.findMany.mockResolvedValue([
        { id: 'a', parameterName: 'Hemoglobin' },
      ]);
      await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
      expect(noteOf(tx, 'r1')).toBe(
        'Notes cleared for the repeat: Useful for, Remarks · Results cleared for the repeat — Hemoglobin: 9.5 g/dL',
      );
    });

    it('a report with no value keeps the line it had (no results part)', async () => {
      const { service, tx } = build();
      tx.labReport.findMany.mockResolvedValue([report('r1', { remarks: 'y' })]);
      tx.labReportResultValue.findMany.mockResolvedValue([
        reading('r1', 'a', null),
      ]);
      await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
      expect(noteOf(tx, 'r1')).toBe('Notes cleared for the repeat: Remarks');
    });
  });

  it('writes no history note when there was nothing to clear', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      {
        id: 'r1',
        status: LabReportStatus.SAVED,
        usefulFor: null,
        interpretationOfResults: null,
        limitations: null,
        remarks: null,
        references: null,
      },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    const { data } = firstArg<{ data: { notes?: string } }>(
      tx.labReportHistory.create,
    );
    expect(data.notes).toBeUndefined();
  });

  it.each([
    LabReportStatus.PENDING,
    LabReportStatus.SAVED,
    LabReportStatus.VALIDATION_PENDING,
    LabReportStatus.ERROR_REPORTED,
    LabReportStatus.RESULT_REJECTED,
  ])('writes one returned_for_repeat history row from %s', async (status) => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([{ id: 'r1', status }]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], 'u1');
    expect(tx.labReportHistory.create).toHaveBeenCalledTimes(1);
    expect(firstArg<WithData>(tx.labReportHistory.create).data).toMatchObject({
      tenantId: 't1',
      labReportId: 'r1',
      fromStatus: status,
      toStatus: LabReportStatus.PENDING,
      action: 'returned_for_repeat',
      actorId: 'u1',
    });
  });

  it('records the system as the actor when nobody is named', async () => {
    const { service, tx } = build();
    tx.labReport.findMany.mockResolvedValue([
      { id: 'r1', status: LabReportStatus.SAVED },
    ]);
    await service.resetReportsForReturn(tx as never, 't1', ['r1'], null);
    expect(firstArg<WithData>(tx.labReportHistory.create).data.actorId).toBe(
      'system',
    );
  });

  it('does nothing for no reports', async () => {
    const { service, tx } = build();
    await service.resetReportsForReturn(tx as never, 't1', [], 'u1');
    expect(tx.labReport.updateMany).not.toHaveBeenCalled();
    expect(tx.labReportHistory.create).not.toHaveBeenCalled();
  });
});
