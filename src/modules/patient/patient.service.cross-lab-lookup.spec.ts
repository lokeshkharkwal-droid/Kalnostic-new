import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../prisma/prisma.service';
import { PtCategoryService } from '../pt-category/pt-category.service';
import { ExternalIdService } from '../registration-settings/external-id.service';
import { PatientCredentialService } from '../patient-auth/patient-credential.service';
import { PatientService } from './patient.service';
import { PersonNotFoundException } from './exceptions/patient.exceptions';

/**
 * The cross-lab phone lookup is open to the staff of EVERY lab. Decided 2026-11-30: it never
 * returns a staff member's account as a patient identity, and it never returns Aadhaar or PAN.
 */
describe('PatientService — cross-lab lookup and import', () => {
  let prismaMock: {
    person: { findFirst: jest.Mock };
    patient: { findFirst: jest.Mock };
    tenant: { findFirst: jest.Mock };
  };
  let service: PatientService;

  const fullPerson = {
    id: 'person-1',
    platformMrn: 'KAL-1',
    salutation: null,
    firstName: 'Priya',
    middleName: null,
    lastName: 'Shah',
    gender: null,
    bloodGroup: null,
    dateOfBirth: null,
    phone: '9876543210',
    email: 'priya@example.com',
    address: null,
    aadhaarNumber: 'ENCRYPTED-AADHAAR',
    panNumber: 'ABCDE1234F',
    emergencyContactName: null,
    emergencyContactNumber: null,
    ownerTenantId: null,
  };

  beforeEach(() => {
    prismaMock = {
      person: { findFirst: jest.fn().mockResolvedValue(fullPerson) },
      patient: { findFirst: jest.fn().mockResolvedValue(null) },
      tenant: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new PatientService(
      prismaMock as unknown as PrismaService,
      {} as unknown as PtCategoryService,
      {} as unknown as ExternalIdService,
      { emitAsync: jest.fn() } as unknown as EventEmitter2,
      {} as unknown as PatientCredentialService,
    );
  });

  describe('crossTenantLookup', () => {
    it('never returns Aadhaar or PAN, even though the account holds them', async () => {
      const result = await service.crossTenantLookup('t1', '9876543210');

      const text = JSON.stringify(result);
      expect(text).not.toContain('ENCRYPTED-AADHAAR');
      expect(text).not.toContain('ABCDE1234F');
      expect(result.match!.person).not.toHaveProperty('aadhaarNumber');
      expect(result.match!.person).not.toHaveProperty('panNumber');
    });

    it('still returns what the confirm step needs (name, phone, email, mrn)', async () => {
      const result = await service.crossTenantLookup('t1', '9876543210');

      expect(result.match!.person).toMatchObject({
        id: 'person-1',
        platformMrn: 'KAL-1',
        firstName: 'Priya',
        phone: '9876543210',
        email: 'priya@example.com',
      });
    });

    it("never offers a staff member's account: the search is on the PATIENT side and excludes staff", async () => {
      await service.crossTenantLookup('t1', '9876543210');

      expect(prismaMock.person.findFirst).toHaveBeenCalledWith({
        where: {
          phone: '9876543210',
          deletedAt: null,
          isStaff: false,
          isPatient: true,
        },
      });
    });

    it('answers "no match" when the only holder of the number is staff', async () => {
      prismaMock.person.findFirst.mockResolvedValue(null); // the staff row is filtered out

      const result = await service.crossTenantLookup('t1', '9876543210');

      expect(result).toEqual({ match: null });
    });

    it('answers "no match" for a number that is not a valid mobile, without searching', async () => {
      const result = await service.crossTenantLookup('t1', '12345');

      expect(result).toEqual({ match: null });
      expect(prismaMock.person.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('importFromPerson', () => {
    it("refuses a staff member's account (it is not offered as a patient identity)", async () => {
      prismaMock.person.findFirst.mockResolvedValue(null); // filtered out by isStaff: false

      await expect(
        service.importFromPerson('t1', 'staff-person', { branchId: 'b1' }),
      ).rejects.toBeInstanceOf(PersonNotFoundException);
      expect(prismaMock.person.findFirst).toHaveBeenCalledWith({
        where: { id: 'staff-person', deletedAt: null, isStaff: false },
      });
    });
  });
});
