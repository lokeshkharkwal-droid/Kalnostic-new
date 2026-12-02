import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import { PatientCannotBecomeDraftException } from './exceptions/patient.exceptions';

const TENANT = 't1';
const PATIENT = 'p1';
const PERSON = 'person-1';
const MOBILE = '9876543210';
const CTX = { branchId: 'b1', actorId: 'staff-1' };

/**
 * A DRAFT patient gets no portal login and no lab enrolment until she is completed (decided
 * 2026-12-02), by the Register Patient button (an edit that sets status CREATED) or by her first
 * real order. She keeps her account (identity); completion reuses it and never creates a second.
 */
describe('PatientService — draft patients and the portal login', () => {
  let emit: jest.Mock;
  let prisma: {
    patient: { findFirst: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    person: { findUnique: jest.Mock; findFirst: jest.Mock };
    personCredentials: { findFirst: jest.Mock };
    withTenant: jest.Mock;
  };
  let service: PatientService;

  /** The patient row as it is before the edit. */
  const stored = (over: Record<string, unknown> = {}) => ({
    id: PATIENT,
    tenantId: TENANT,
    branchId: 'b1',
    personId: PERSON,
    firstName: 'Priya',
    mobile: MOBILE,
    ptCategoryId: null,
    isFamilyMember: false,
    status: 'DRAFT',
    ...over,
  });

  beforeEach(() => {
    emit = jest.fn().mockResolvedValue([]);
    prisma = {
      patient: {
        findFirst: jest.fn().mockResolvedValue(stored()),
        update: jest.fn().mockResolvedValue({ id: PATIENT, status: 'CREATED' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      person: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ phone: MOBILE, isStaff: false }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      personCredentials: { findFirst: jest.fn().mockResolvedValue(null) },
      withTenant: jest.fn(),
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: emit } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  const events = () => emit.mock.calls.map((c: unknown[]) => c[0]);

  describe('completing a draft by an edit (the Register Patient button)', () => {
    it('raises patient.created once, so she now gets her login (on her existing account)', async () => {
      await service.update(
        PATIENT,
        TENANT,
        { status: 'CREATED' } as never,
        CTX,
      );

      expect(events().filter((e) => e === 'patient.created')).toHaveLength(1);
      expect(emit).toHaveBeenCalledWith('patient.created', {
        tenantId: TENANT,
        branchId: 'b1',
        patientId: PATIENT,
        actorId: 'staff-1',
      });
    });

    it('an ordinary edit of a draft that keeps it a draft raises no patient.created', async () => {
      await service.update(PATIENT, TENANT, { firstName: 'Priya R' }, CTX);
      await service.update(PATIENT, TENANT, { status: 'DRAFT' } as never, CTX);

      expect(events()).not.toContain('patient.created');
    });

    it('editing a patient who is already CREATED never raises it again', async () => {
      prisma.patient.findFirst.mockResolvedValue(stored({ status: 'CREATED' }));

      await service.update(
        PATIENT,
        TENANT,
        { status: 'CREATED' } as never,
        CTX,
      );

      expect(events()).not.toContain('patient.created');
    });

    it('tells staff when her mobile belongs to a staff member (her account has no phone, so no login on it)', async () => {
      prisma.person.findUnique.mockResolvedValue({
        phone: null,
        isStaff: false,
      });
      prisma.person.findFirst.mockResolvedValue({ id: 'staff-person' }); // a staff identity holds it

      const result = await service.update(
        PATIENT,
        TENANT,
        { status: 'CREATED' } as never,
        CTX,
      );

      expect(result.loginNumber).toEqual({
        status: 'blocked',
        reason: 'STAFF_ACCOUNT',
      });
    });

    it('says nothing when her own account holds her phone', async () => {
      const result = await service.update(
        PATIENT,
        TENANT,
        { status: 'CREATED' } as never,
        CTX,
      );

      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });

    it('says nothing when she has no phone on her account but no staff member holds the number either', async () => {
      prisma.person.findUnique.mockResolvedValue({
        phone: null,
        isStaff: false,
      });

      const result = await service.update(
        PATIENT,
        TENANT,
        { status: 'CREATED' } as never,
        CTX,
      );

      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
    });

    it('a failure of the staff-number check never blocks the completion (the edit is saved, the login is still requested)', async () => {
      prisma.person.findUnique.mockRejectedValue(new Error('connection lost'));

      const result = await service.update(
        PATIENT,
        TENANT,
        { status: 'CREATED' } as never,
        CTX,
      );

      expect(result.loginNumber).toEqual({ status: 'not_applicable' });
      expect(events()).toContain('patient.created');
    });

    it('an edit that does NOT complete her never runs the staff-number check', async () => {
      await service.update(PATIENT, TENANT, { firstName: 'Priya R' }, CTX);

      expect(prisma.person.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('completing a draft by her first real order (completeDraft)', () => {
    it('flips a DRAFT to CREATED and raises patient.created once', async () => {
      const done = await service.completeDraft(TENANT, PATIENT, CTX);

      expect(done).toBe(true);
      expect(prisma.patient.updateMany).toHaveBeenCalledWith({
        where: {
          id: PATIENT,
          tenantId: TENANT,
          deletedAt: null,
          status: 'DRAFT',
        },
        data: { status: 'CREATED', updatedBy: 'staff-1' },
      });
      expect(events()).toEqual(['patient.created']);
    });

    it('does nothing for a patient who is not a draft (and raises nothing)', async () => {
      prisma.patient.updateMany.mockResolvedValue({ count: 0 });

      expect(await service.completeDraft(TENANT, PATIENT, CTX)).toBe(false);
      expect(emit).not.toHaveBeenCalled();
    });

    it('two orders at the same moment raise the event only once (only the request that really flips the status does)', async () => {
      prisma.patient.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const [a, b] = await Promise.all([
        service.completeDraft(TENANT, PATIENT, CTX),
        service.completeDraft(TENANT, PATIENT, CTX),
      ]);

      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect(events().filter((e) => e === 'patient.created')).toHaveLength(1);
    });

    it('never throws: a failure is swallowed so the order is never blocked', async () => {
      prisma.patient.updateMany.mockRejectedValue(new Error('db down'));

      await expect(service.completeDraft(TENANT, PATIENT, CTX)).resolves.toBe(
        false,
      );
      expect(emit).not.toHaveBeenCalled();
    });

    it('works without an acting person (system call)', async () => {
      await service.completeDraft(TENANT, PATIENT, {
        branchId: null,
        actorId: null,
      });

      expect(prisma.patient.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: 'CREATED', updatedBy: null },
        }),
      );
    });
  });
});

/**
 * A registered patient never goes back to a draft (found by the round 2 test): a draft is hidden in
 * the portal, so "Save as Draft" on an already registered patient would lock her out of her login.
 */
describe('PatientService.update — a registered patient cannot be turned back into a draft', () => {
  const TENANT2 = 't1';
  const make = (status: 'DRAFT' | 'CREATED') => {
    const emit = jest.fn().mockResolvedValue([]);
    const prisma = {
      patient: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'p1',
          tenantId: TENANT2,
          branchId: 'b1',
          personId: 'person-1',
          firstName: 'Priya',
          mobile: '9876543210',
          ptCategoryId: null,
          isFamilyMember: false,
          status,
        }),
        update: jest.fn().mockResolvedValue({ id: 'p1', status }),
        updateMany: jest.fn(),
      },
      person: {
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      personCredentials: { findFirst: jest.fn().mockResolvedValue(null) },
      withTenant: jest.fn(),
    };
    const service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: emit } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
    return { service, prisma, emit };
  };

  it('refuses CREATED to DRAFT with 409 PATIENT_CANNOT_BECOME_DRAFT and writes nothing', async () => {
    const { service, prisma, emit } = make('CREATED');

    const error = await service
      .update('p1', TENANT2, { status: 'DRAFT' } as never, {
        branchId: 'b1',
        actorId: 's1',
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PatientCannotBecomeDraftException);
    const e = error as PatientCannotBecomeDraftException;
    expect(e.getStatus()).toBe(409);
    expect(e.errorCode).toBe('PATIENT_CANNOT_BECOME_DRAFT');
    expect(prisma.patient.update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('is refused before anything else is checked, even when the same edit changes the mobile', async () => {
    const { service, prisma } = make('CREATED');

    await expect(
      service.update(
        'p1',
        TENANT2,
        { status: 'DRAFT', mobile: '9123456789' } as never,
        { branchId: 'b1', actorId: 's1' },
      ),
    ).rejects.toBeInstanceOf(PatientCannotBecomeDraftException);

    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(prisma.person.findFirst).not.toHaveBeenCalled();
  });

  it('a patient who is still a DRAFT can be edited and saved as a draft again', async () => {
    const { service, prisma } = make('DRAFT');

    await service.update(
      'p1',
      TENANT2,
      { firstName: 'Priya R', status: 'DRAFT' } as never,
      { branchId: 'b1', actorId: 's1' },
    );

    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
  });

  it('a registered patient edited without a status (every ordinary edit) is unaffected', async () => {
    const { service, prisma } = make('CREATED');

    await service.update(
      'p1',
      TENANT2,
      { firstName: 'Priya R' },
      {
        branchId: 'b1',
        actorId: 's1',
      },
    );

    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
  });

  it('a registered patient sent CREATED again is unaffected', async () => {
    const { service, prisma } = make('CREATED');

    await service.update('p1', TENANT2, { status: 'CREATED' } as never, {
      branchId: 'b1',
      actorId: 's1',
    });

    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
  });
});
