import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import { PatientNotFoundException } from './exceptions/patient.exceptions';

const TENANT = 't1';
const PATIENT = 'p1';
const PERSON = 'person-1';

/**
 * GET /patients/:id also says how she signs in to the portal ("Portal Login" on the overview,
 * decided 2026-12-02): her login mobile, else email, else generated PTL- username; never the
 * password, and never a staff member's account.
 */
describe('PatientService.findDetail — the portal login shown to staff', () => {
  let prisma: {
    patient: { findFirst: jest.Mock };
    person: { findUnique: jest.Mock };
    personCredentials: { findFirst: jest.Mock };
  };
  let service: PatientService;

  const row = (over: Record<string, unknown> = {}) => ({
    id: PATIENT,
    tenantId: TENANT,
    personId: PERSON,
    firstName: 'Meera',
    mobile: '9800000010',
    medicalHistories: [],
    ...over,
  });

  beforeEach(() => {
    prisma = {
      patient: { findFirst: jest.fn().mockResolvedValue(row()) },
      person: { findUnique: jest.fn().mockResolvedValue({ isStaff: false }) },
      personCredentials: {
        findFirst: jest.fn().mockResolvedValue({
          phone: null,
          email: null,
          systemUsername: 'PTL-K7H4M2',
        }),
      },
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  it('shows the generated PTL- username when that is her login (Meera on a staff number, no email)', async () => {
    const result = await service.findDetail(PATIENT, TENANT);

    expect(result.portalLogin).toEqual({
      identifier: 'PTL-K7H4M2',
      type: 'USERNAME',
    });
  });

  it('shows her login mobile first, then email, then the username (the order the portal login uses)', async () => {
    prisma.personCredentials.findFirst.mockResolvedValue({
      phone: '9876543210',
      email: 'a@x.com',
      systemUsername: 'PTL-AAAAAA',
    });
    expect((await service.findDetail(PATIENT, TENANT)).portalLogin).toEqual({
      identifier: '9876543210',
      type: 'MOBILE',
    });

    prisma.personCredentials.findFirst.mockResolvedValue({
      phone: null,
      email: 'a@x.com',
      systemUsername: 'PTL-AAAAAA',
    });
    expect((await service.findDetail(PATIENT, TENANT)).portalLogin).toEqual({
      identifier: 'a@x.com',
      type: 'EMAIL',
    });
  });

  it('is null when she has no account yet (for example an old record) and reads nothing from the login table', async () => {
    prisma.patient.findFirst.mockResolvedValue(row({ personId: null }));

    expect((await service.findDetail(PATIENT, TENANT)).portalLogin).toBeNull();
    expect(prisma.personCredentials.findFirst).not.toHaveBeenCalled();
  });

  it('is null when her account has no login yet (a draft)', async () => {
    prisma.personCredentials.findFirst.mockResolvedValue(null);

    expect((await service.findDetail(PATIENT, TENANT)).portalLogin).toBeNull();
  });

  it('is null when the login row has no handle at all', async () => {
    prisma.personCredentials.findFirst.mockResolvedValue({
      phone: null,
      email: null,
      systemUsername: null,
    });

    expect((await service.findDetail(PATIENT, TENANT)).portalLogin).toBeNull();
  });

  it("never describes a STAFF member's account (an old patient link to a staff account shows nothing)", async () => {
    prisma.person.findUnique.mockResolvedValue({ isStaff: true });
    prisma.personCredentials.findFirst.mockResolvedValue({
      phone: null,
      email: null,
      systemUsername: 'jhon.doe',
    });

    expect((await service.findDetail(PATIENT, TENANT)).portalLogin).toBeNull();
  });

  it('ignores a deleted login (the lookup excludes deleted rows)', async () => {
    await service.findDetail(PATIENT, TENANT);

    expect(prisma.personCredentials.findFirst).toHaveBeenCalledWith({
      where: { personId: PERSON, deletedAt: null },
      select: { phone: true, email: true, systemUsername: true },
    });
  });

  it('never returns the password hash or any other login field', async () => {
    prisma.personCredentials.findFirst.mockResolvedValue({
      phone: null,
      email: null,
      systemUsername: 'PTL-K7H4M2',
      passwordHash: 'secret-hash',
      isTempPassword: true,
    });

    const json = JSON.stringify(await service.findDetail(PATIENT, TENANT));

    expect(json).not.toContain('secret-hash');
    expect(json).not.toContain('passwordHash');
  });

  it('a failure reading the login never breaks the patient read (the field is just null)', async () => {
    prisma.personCredentials.findFirst.mockRejectedValue(new Error('db down'));

    const result = await service.findDetail(PATIENT, TENANT);

    expect(result.portalLogin).toBeNull();
    expect(result.id).toBe(PATIENT);
  });

  it('still returns everything findById returns (medical history included)', async () => {
    prisma.patient.findFirst.mockResolvedValue(
      row({ medicalHistories: [{ id: 'mh1' }] }),
    );

    const result = await service.findDetail(PATIENT, TENANT);

    expect(result.medicalHistories).toEqual([{ id: 'mh1' }]);
    expect(result.firstName).toBe('Meera');
  });

  it('still answers 404 for a missing or deleted patient', async () => {
    prisma.patient.findFirst.mockResolvedValue(null);

    await expect(service.findDetail(PATIENT, TENANT)).rejects.toBeInstanceOf(
      PatientNotFoundException,
    );
  });

  it('findById itself is unchanged: it adds no portalLogin (its other callers are not affected)', async () => {
    const result = await service.findById(PATIENT, TENANT);

    expect('portalLogin' in result).toBe(false);
    expect(prisma.personCredentials.findFirst).not.toHaveBeenCalled();
  });
});
