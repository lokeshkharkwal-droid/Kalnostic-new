import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';

const TENANT = 't1';
const PATIENT = 'p1';
const PERSON = 'person-1';
const OLD = '9876543210';
const NEW = '9123456789';

/**
 * Editing a patient's mobile also moves her login number, but ONLY when she is the
 * sole holder of her identity and the new number is free. Otherwise only the patient
 * row changes. The edit itself is never blocked by this.
 */
describe('PatientService.update — mobile change and the login number', () => {
  type PersonRow = {
    phone: string | null;
    ownerTenantId: string | null;
    isStaff: boolean;
  };

  let tx: {
    person: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
    };
    personCredentials: { findFirst: jest.Mock; updateMany: jest.Mock };
    personTenantEnrollment: { count: jest.Mock };
    patient: { count: jest.Mock };
  };
  let prisma: {
    withTenant: jest.Mock;
    patient: { findFirst: jest.Mock; update: jest.Mock };
    person: { findFirst: jest.Mock };
  };
  let service: PatientService;

  /** The patient row as it is before the edit. */
  const stored = (over: Record<string, unknown> = {}) => ({
    id: PATIENT,
    tenantId: TENANT,
    branchId: 'b1',
    personId: PERSON,
    mobile: OLD,
    ptCategoryId: null,
    isFamilyMember: false,
    ...over,
  });

  /** `findFirst` answers the patient's own row for the id lookup, and nobody for the
   * "does another patient of the lab already have this number" lookup. */
  const ownRowOnly =
    (row: Record<string, unknown>) =>
    ({ where }: { where: { id?: unknown } }) =>
      Promise.resolve(typeof where.id === 'string' ? row : null);

  const person = (over: Partial<PersonRow> = {}): PersonRow => ({
    phone: OLD,
    ownerTenantId: TENANT,
    isStaff: false,
    ...over,
  });

  const edit = (mobile: string | undefined) =>
    service.update(PATIENT, TENANT, mobile === undefined ? {} : { mobile }, {
      branchId: 'b1',
      actorId: 'staff-1',
    });

  beforeEach(() => {
    tx = {
      person: {
        findUnique: jest.fn().mockResolvedValue(person()),
        findFirst: jest.fn().mockResolvedValue(null), // nobody holds the new number
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      personCredentials: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      personTenantEnrollment: { count: jest.fn().mockResolvedValue(0) },
      patient: { count: jest.fn().mockResolvedValue(0) },
    };
    prisma = {
      withTenant: jest.fn((_t: string, fn: (c: unknown) => unknown) => fn(tx)),
      patient: {
        findFirst: jest.fn().mockImplementation(ownRowOnly(stored())),
        update: jest.fn().mockResolvedValue({ id: PATIENT, mobile: NEW }),
      },
      person: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new PatientService(
      prisma as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  it('moves the identity phone and the login phone to the new number when she is the sole holder', async () => {
    await edit(NEW);

    expect(prisma.patient.update).toHaveBeenCalledTimes(1); // the edit itself is always saved
    expect(tx.person.updateMany).toHaveBeenCalledWith({
      where: { id: PERSON, phone: OLD },
      data: { phone: NEW },
    });
    expect(tx.personCredentials.updateMany).toHaveBeenCalledWith({
      where: { personId: PERSON, phone: OLD },
      data: { phone: NEW },
    });
  });

  it('stores the normalised 10-digit number, not what was typed', async () => {
    await edit('+91 91234 56789');

    expect(tx.person.updateMany).toHaveBeenCalledWith({
      where: { id: PERSON, phone: OLD },
      data: { phone: NEW },
    });
  });

  it('does nothing when the mobile is unchanged (Create Order re-saves the patient on every order)', async () => {
    await edit('+91 98765 43210'); // same number, different formatting

    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
  });

  it('does nothing when no mobile is in the edit', async () => {
    await edit(undefined);

    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('does nothing for a patient with no identity', async () => {
    prisma.patient.findFirst.mockImplementation(
      ownRowOnly(stored({ personId: null })),
    );

    await edit(NEW);

    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the new number is not a valid mobile', async () => {
    await edit('12345');

    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  describe('leaves the identity alone (only the patient row changes) when it is not safe', () => {
    const expectUntouched = async () => {
      await edit(NEW);
      expect(prisma.patient.update).toHaveBeenCalledTimes(1); // the edit still saved
      expect(tx.person.updateMany).not.toHaveBeenCalled();
      expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
    };

    it("the identity's phone is not this patient's old number (a family member's identity has none)", async () => {
      tx.person.findUnique.mockResolvedValue(person({ phone: null }));
      await expectUntouched();
    });

    it('the identity belongs to a staff member', async () => {
      tx.person.findUnique.mockResolvedValue(person({ isStaff: true }));
      await expectUntouched();
    });

    it('the identity was created by another lab', async () => {
      tx.person.findUnique.mockResolvedValue(
        person({ ownerTenantId: 'other-lab' }),
      );
      await expectUntouched();
    });

    it('the identity is also enrolled in another lab (shared across labs)', async () => {
      tx.personTenantEnrollment.count.mockResolvedValue(1);
      await expectUntouched();
    });

    it('another active patient in this lab uses the same identity', async () => {
      tx.patient.count.mockResolvedValue(1);
      await expectUntouched();
    });

    it('another identity already holds the new number', async () => {
      tx.person.findFirst.mockResolvedValue({ id: 'someone-else' });
      await expectUntouched();
    });

    it('another login already holds the new number', async () => {
      tx.personCredentials.findFirst.mockResolvedValue({ id: 'login-else' });
      await expectUntouched();
    });
  });

  it('checks the cross-lab signals (enrolments elsewhere, other rows here) and the new number, scoped correctly', async () => {
    await edit(NEW);

    expect(tx.personTenantEnrollment.count).toHaveBeenCalledWith({
      where: { personId: PERSON, tenantId: { not: TENANT }, deletedAt: null },
    });
    expect(tx.patient.count).toHaveBeenCalledWith({
      where: {
        personId: PERSON,
        tenantId: TENANT,
        deletedAt: null,
        id: { not: PATIENT },
      },
    });
    expect(tx.person.findFirst).toHaveBeenCalledWith({
      where: { phone: NEW, id: { not: PERSON } },
      select: { id: true },
    });
    expect(tx.personCredentials.findFirst).toHaveBeenCalledWith({
      where: { phone: NEW, personId: { not: PERSON } },
      select: { id: true },
    });
  });

  it('never fails the edit when the sync itself fails (for example the number was taken at the same moment)', async () => {
    prisma.withTenant.mockRejectedValue(new Error('unique violation'));

    const result = await edit(NEW);

    expect(result).toMatchObject({ id: PATIENT });
    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
  });

  // Two simultaneous edits both read the identity phone as the OLD number. The identity write
  // is conditional on that old number, so only the first one moves it (G5, fixed).
  it('only overwrites the identity phone if it still holds the OLD number', async () => {
    await edit(NEW);

    expect(tx.person.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PERSON, phone: OLD } }),
    );
  });

  it('when a simultaneous edit already moved the identity, changes nothing else (login untouched, edit still saved)', async () => {
    tx.person.updateMany.mockResolvedValue({ count: 0 });

    const result = await edit(NEW);

    expect(result).toMatchObject({ id: PATIENT });
    expect(prisma.patient.update).toHaveBeenCalledTimes(1);
    expect(tx.personCredentials.updateMany).not.toHaveBeenCalled();
  });
});
