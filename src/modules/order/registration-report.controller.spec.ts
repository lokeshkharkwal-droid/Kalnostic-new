import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { OrderStatus } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  RegistrationReportController,
  scopeRegistrationQuery,
} from './registration-report.controller';
import {
  REGISTRATION_REPORT_KINDS,
  RegistrationReportParamDto,
} from './dto/registration-report.dto';
import { ListOrdersDto } from './dto/list-orders.dto';
import { BillingQueryDto } from './dto/billing-query.dto';
import type { OrderService } from './order.service';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { BUSINESS_PERMISSIONS_KEY } from '../permissions/decorators/require-permission.decorator';
import {
  MODULE_PERMISSION_CATALOG,
  PERMISSION_KEYS,
  roleBaselinePermissions,
} from '../permissions/constants/module-permissions.constant';
import { ActiveBranchRequiredException } from '../branch-lab-test/exceptions/branch-lab-test.exceptions';

/**
 * Registration › Reports: every route serves the caller's OWN records at the
 * caller's ACTIVE branch. Whatever scope the client sends is overwritten from
 * the JWT before the shared Finance report methods run.
 */
describe('RegistrationReportController', () => {
  const service = {
    billingSummary: jest.fn().mockResolvedValue({ gross: 1 }),
    billingRecords: jest.fn().mockResolvedValue({ data: [], total: 0 }),
    billingSummaryByUser: jest.fn().mockResolvedValue([]),
    registrationReportScope: jest.fn().mockResolvedValue({ userId: 'me' }),
  };
  const controller = new RegistrationReportController(
    service as unknown as OrderService,
  );
  const profile = { branchId: 'branch-1' } as ActiveProfile;
  const noBranch = { branchId: null } as unknown as ActiveProfile;
  const ALL_BILLS = [
    OrderStatus.ORDER,
    OrderStatus.APPOINTMENT,
    OrderStatus.CANCELLED,
  ];

  /** A client query that tries to widen the scope every way it can. */
  const tampered = (): ListOrdersDto =>
    Object.assign(new ListOrdersDto(), {
      branchId: 'branch-OTHER',
      userId: 'person-OTHER',
      status: OrderStatus.QUOTE,
      statuses: [OrderStatus.DRAFT, OrderStatus.QUOTE],
      includeCheckedInAppointments: true,
      search: 'ravi',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-14',
      paymentMode: 'CASH',
      isUrgent: true,
      page: 3,
      limit: 20,
    });

  beforeEach(() => {
    for (const fn of Object.values(service)) fn.mockClear();
  });

  describe('scopeRegistrationQuery', () => {
    it('forces the branch, drops userId / status and keeps the real filters', () => {
      const q = scopeRegistrationQuery('billing', 'branch-1', tampered());
      expect(q).toBeInstanceOf(ListOrdersDto);
      expect(q.branchId).toBe('branch-1');
      expect(q.userId).toBeUndefined();
      expect(q.status).toBeUndefined();
      expect(q.includeCheckedInAppointments).toBeUndefined();
      expect(q.statuses).toEqual(ALL_BILLS);
      expect(q).toMatchObject({
        search: 'ravi',
        dateFrom: '2026-12-01',
        dateTo: '2026-12-14',
        paymentMode: 'CASH',
        isUrgent: true,
        page: 3,
        limit: 20,
      });
    });

    it('uses the statuses Finance sends for each report', () => {
      for (const report of [
        'billing',
        'collection',
        'outstanding',
        'refund',
      ] as const) {
        expect(
          scopeRegistrationQuery(report, 'b', new ListOrdersDto()).statuses,
        ).toEqual(ALL_BILLS);
      }
      expect(
        scopeRegistrationQuery('cancel', 'b', new ListOrdersDto()).statuses,
      ).toEqual([OrderStatus.CANCELLED]);
    });

    it('drops a Finance dimension (always Userwise)', () => {
      const q = Object.assign(new BillingQueryDto(), {
        dimension: 'b2b' as const,
      });
      expect('dimension' in scopeRegistrationQuery('billing', 'b', q)).toBe(
        false,
      );
    });

    it('does not mutate the incoming query', () => {
      const q = tampered();
      scopeRegistrationQuery('cancel', 'branch-1', q);
      expect(q.branchId).toBe('branch-OTHER');
      expect(q.userId).toBe('person-OTHER');
    });
  });

  it('summary: active branch, Userwise, the caller as actor', async () => {
    await controller.summary(
      'tenant-1',
      profile,
      'me',
      { report: 'refund' },
      tampered(),
    );
    expect(service.billingSummary).toHaveBeenCalledWith(
      'tenant-1',
      'branch-1',
      'refund',
      'userwise',
      expect.objectContaining({
        branchId: 'branch-1',
        userId: undefined,
        statuses: ALL_BILLS,
      }),
      { personId: 'me' },
    );
  });

  it('records: active branch, Userwise, the caller as actor', async () => {
    await controller.records(
      'tenant-1',
      profile,
      'me',
      { report: 'cancel' },
      tampered(),
    );
    expect(service.billingRecords).toHaveBeenCalledWith(
      'tenant-1',
      'branch-1',
      'cancel',
      'userwise',
      expect.objectContaining({
        branchId: 'branch-1',
        userId: undefined,
        statuses: [OrderStatus.CANCELLED],
        page: 3,
        limit: 20,
      }),
      { personId: 'me' },
    );
  });

  it('summary/by-user: active branch and the caller as actor', async () => {
    await controller.summaryByUser(
      'tenant-1',
      profile,
      'me',
      { report: 'collection' },
      tampered(),
    );
    expect(service.billingSummaryByUser).toHaveBeenCalledWith(
      'tenant-1',
      'branch-1',
      'collection',
      expect.objectContaining({ branchId: 'branch-1', userId: undefined }),
      { personId: 'me' },
    );
  });

  it('scope: the caller and their active branch', async () => {
    await controller.scope('tenant-1', profile, 'me');
    expect(service.registrationReportScope).toHaveBeenCalledWith(
      'tenant-1',
      'me',
      'branch-1',
    );
  });

  it('every route refuses a profile with no active branch (400)', () => {
    const p = { report: 'billing' } as RegistrationReportParamDto;
    const q = new ListOrdersDto();
    expect(() => controller.scope('t', noBranch, 'me')).toThrow(
      ActiveBranchRequiredException,
    );
    expect(() => controller.summary('t', noBranch, 'me', p, q)).toThrow(
      ActiveBranchRequiredException,
    );
    expect(() => controller.records('t', noBranch, 'me', p, q)).toThrow(
      ActiveBranchRequiredException,
    );
    expect(() => controller.summaryByUser('t', noBranch, 'me', p, q)).toThrow(
      ActiveBranchRequiredException,
    );
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it('is guarded by the Registration "View reports of users" key only', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, RegistrationReportController),
    ).toContain(PermissionGuard);
    expect(
      Reflect.getMetadata(
        BUSINESS_PERMISSIONS_KEY,
        RegistrationReportController,
      ),
    ).toEqual([PERMISSION_KEYS.REG_REPORTS_VIEW_USERS]);
    // No route overrides it with a Finance key.
    for (const m of ['scope', 'summary', 'records', 'summaryByUser'] as const) {
      expect(
        Reflect.getMetadata(
          BUSINESS_PERMISSIONS_KEY,
          RegistrationReportController.prototype[m],
        ),
      ).toBeUndefined();
    }
  });

  describe('RegistrationReportParamDto', () => {
    it('accepts the five reports', async () => {
      for (const report of REGISTRATION_REPORT_KINDS) {
        const errors = await validate(
          plainToInstance(RegistrationReportParamDto, { report }),
        );
        expect(errors).toHaveLength(0);
      }
    });

    it('rejects anything else', async () => {
      for (const report of ['all', 'payments', 'BILLING', '']) {
        const errors = await validate(
          plainToInstance(RegistrationReportParamDto, { report }),
        );
        expect(errors).not.toHaveLength(0);
      }
    });
  });

  describe('permission key', () => {
    it('matches the catalogue entry under registration › Reports', () => {
      expect(PERMISSION_KEYS.REG_REPORTS_VIEW_USERS).toBe(
        'registration:reports__view_reports_of_users',
      );
      const entry = MODULE_PERMISSION_CATALOG.find(
        (e) => e.permissionKey === PERMISSION_KEYS.REG_REPORTS_VIEW_USERS,
      );
      expect(entry).toMatchObject({
        moduleKey: 'registration',
        section: 'reports',
      });
    });

    it('is on by default for roles holding the registration module', () => {
      expect(
        roleBaselinePermissions('receptionist').has(
          PERMISSION_KEYS.REG_REPORTS_VIEW_USERS,
        ),
      ).toBe(true);
      expect(
        roleBaselinePermissions('lab_technician').has(
          PERMISSION_KEYS.REG_REPORTS_VIEW_USERS,
        ),
      ).toBe(false);
    });
  });
});
