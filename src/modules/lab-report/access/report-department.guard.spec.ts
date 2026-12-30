import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { LabReportNotFoundException } from '../exceptions/lab-report.exceptions';
import {
  ALLOW_SENDER_LINK_READ_KEY,
  REPORT_BRANCH_SCOPE_KEY,
} from './report-branch-scope.guard';
import { ReportDepartmentGuard } from './report-department.guard';
import { reportDepartmentWhere } from './report-department.util';

type Where = { id: string; AND?: unknown[] };

function setup(opts: {
  departments: string[];
  inScope: boolean;
  exists?: boolean;
  entity?: string;
  readRoute?: boolean;
  method?: string;
}) {
  const findReport = jest.fn(({ where }: { where: Where }) =>
    Promise.resolve(
      (where.AND ? opts.inScope : (opts.exists ?? true))
        ? { id: where.id }
        : null,
    ),
  );
  const findFlag = jest.fn().mockResolvedValue({ labReportId: 'r-of-flag' });
  const prisma = {
    labReport: { findFirst: findReport },
    deltaCheck: { findFirst: findFlag },
    runWithTenant: (_t: string, fn: () => unknown) => fn(),
  };
  const reflector = {
    getAllAndOverride: (key: string) =>
      key === REPORT_BRANCH_SCOPE_KEY
        ? { entity: opts.entity ?? 'report' }
        : key === ALLOW_SENDER_LINK_READ_KEY
          ? opts.readRoute
          : undefined,
  } as unknown as Reflector;
  const departments = {
    resolveDepartmentIds: jest.fn().mockResolvedValue(opts.departments),
  };
  const guard = new ReportDepartmentGuard(
    reflector,
    prisma as never,
    departments as never,
  );
  const context = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({
      getRequest: () => ({
        method: opts.method ?? 'POST',
        params: { id: 'x1' },
        user: { tenant_id: 't1', person_id: 'u1' },
      }),
    }),
  } as unknown as ExecutionContext;
  return { run: () => guard.canActivate(context), findReport, findFlag };
}

describe('ReportDepartmentGuard (D-10)', () => {
  it('refuses an action on a report outside the caller departments as not found', async () => {
    await expect(
      setup({ departments: ['d1'], inScope: false }).run(),
    ).rejects.toBeInstanceOf(LabReportNotFoundException);
  });

  it('allows an action on a report inside them', async () => {
    await expect(
      setup({ departments: ['d1'], inScope: true }).run(),
    ).resolves.toBe(true);
  });

  it('does not restrict a user mapped to no department', async () => {
    const t = setup({ departments: [], inScope: false });
    await expect(t.run()).resolves.toBe(true);
    expect(t.findReport).not.toHaveBeenCalled();
  });

  it('refuses a read too', async () => {
    await expect(
      setup({ departments: ['d1'], inScope: false, method: 'GET' }).run(),
    ).rejects.toBeInstanceOf(LabReportNotFoundException);
  });

  it('refuses a print, although it is a read for the branch rule', async () => {
    await expect(
      setup({ departments: ['d1'], inScope: false, readRoute: true }).run(),
    ).rejects.toBeInstanceOf(LabReportNotFoundException);
  });

  it('follows a worklist entry to its report', async () => {
    const t = setup({
      departments: ['d1'],
      inScope: false,
      entity: 'deltaCheck',
    });
    await expect(t.run()).rejects.toBeInstanceOf(LabReportNotFoundException);
    expect(t.findFlag).toHaveBeenCalled();
    expect(t.findReport.mock.calls[0]![0].where.id).toBe('r-of-flag');
  });

  it('leaves an unknown report id to the handler', async () => {
    await expect(
      setup({ departments: ['d1'], inScope: false, exists: false }).run(),
    ).resolves.toBe(true);
  });

  it('the rule: unassigned or own department; a performed report uses the performing entry', () => {
    expect(reportDepartmentWhere([])).toEqual({});
    const where = JSON.stringify(reportDepartmentWhere(['d1']));
    expect(where).toContain('"departmentId":null');
    expect(where).toContain('"in":["d1"]');
    expect(where).toContain('performingEntry');
  });
});
