import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { CommunicationService } from '../communication/communication.service';
import { PatientCredentialService } from './patient-credential.service';
import { PatientOnboardingService } from './patient-onboarding.service';

const TENANT = 'tenant-1';
const PATIENT = 'patient-1';

function build(personId: string | null) {
  const prisma = {
    runWithTenant: jest.fn((_tenantId: string, fn: () => Promise<unknown>) =>
      fn(),
    ),
    patient: {
      findFirst: jest.fn().mockResolvedValue({ personId }),
    },
  };
  const credentials = {
    ensureLoginCredentials: jest.fn().mockResolvedValue({
      patientId: PATIENT,
      personId: 'person-1',
      loginIdentifier: '9876543210',
      tempPassword: null,
      credentialsAlreadyExisted: true,
    }),
  };
  const communication = { enqueue: jest.fn() };
  const config = { get: jest.fn() };
  const service = new PatientOnboardingService(
    prisma as unknown as PrismaService,
    credentials as unknown as PatientCredentialService,
    communication as unknown as CommunicationService,
    config as unknown as ConfigService,
  );
  return { service, credentials, communication };
}

describe('PatientOnboardingService.onboardNewPatient (automatic step)', () => {
  it('does nothing for a patient with no identity: no login, no email, no matching by phone or email', async () => {
    const { service, credentials, communication } = build(null);

    const outcome = await service.onboardNewPatient(
      TENANT,
      PATIENT,
      'staff-1',
      null,
    );

    expect(outcome).toEqual({
      loginCreated: false,
      emailQueued: false,
      skippedReason: 'no_identity',
    });
    expect(credentials.ensureLoginCredentials).not.toHaveBeenCalled();
    expect(communication.enqueue).not.toHaveBeenCalled();
  });

  it('still enrols a patient that already has an identity', async () => {
    const { service, credentials } = build('person-1');

    const outcome = await service.onboardNewPatient(
      TENANT,
      PATIENT,
      'staff-1',
      null,
    );

    expect(credentials.ensureLoginCredentials).toHaveBeenCalledWith(
      TENANT,
      PATIENT,
      'staff-1',
      { reset: false },
    );
    expect(outcome.skippedReason).toBe('login_already_existed');
  });

  it('never throws when the patient cannot be read', async () => {
    const { service } = build('person-1');
    // make the read fail
    (
      service as unknown as {
        prisma: { patient: { findFirst: jest.Mock } };
      }
    ).prisma.patient.findFirst.mockRejectedValue(new Error('db down'));

    await expect(
      service.onboardNewPatient(TENANT, PATIENT, null, null),
    ).resolves.toMatchObject({ skippedReason: 'login_not_possible' });
  });
});
