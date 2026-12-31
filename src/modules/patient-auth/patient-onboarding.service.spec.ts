import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { CommunicationService } from '../communication/communication.service';
import {
  PatientCredentialResult,
  PatientCredentialService,
} from './patient-credential.service';
import { PatientOnboardingService } from './patient-onboarding.service';

const TENANT = 'tenant-1';
const PATIENT = 'patient-1';

type CredentialOverride = Partial<PatientCredentialResult>;

/**
 * Build the service with mocked collaborators. `credential` is what
 * `ensureLoginCredentials` resolves to (or set `credentialError` to make it
 * reject). `patientEmail` is the email the credentials-email step reads back.
 */
function build(opts: {
  credential?: CredentialOverride;
  credentialError?: Error;
  patientEmail?: string | null;
}) {
  const patientEmail = opts.patientEmail ?? null;
  const prisma = {
    // loadPatientContact: `withTenant(tenantId, (tx) => tx.patient.findFirst(...))`.
    withTenant: jest.fn(
      (_tenantId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          patient: {
            findFirst: jest.fn().mockResolvedValue({
              email: patientEmail,
              salutation: null,
              firstName: 'Asha',
              middleName: null,
              lastName: 'Rao',
            }),
          },
        }),
    ),
    tenant: {
      findUnique: jest.fn().mockResolvedValue({ name: 'Acme Labs' }),
    },
  };
  const ensure = opts.credentialError
    ? jest.fn().mockRejectedValue(opts.credentialError)
    : jest.fn().mockResolvedValue({
        patientId: PATIENT,
        personId: 'person-1',
        loginIdentifier: 'PTL-ABC234',
        tempPassword: 'Password@123',
        credentialsAlreadyExisted: false,
        ...opts.credential,
      });
  const credentials = { ensureLoginCredentials: ensure };
  const communication = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const config = { get: jest.fn().mockReturnValue(undefined) };
  const service = new PatientOnboardingService(
    prisma as unknown as PrismaService,
    credentials as unknown as PatientCredentialService,
    communication as unknown as CommunicationService,
    config as unknown as ConfigService,
  );
  return { service, credentials, communication };
}

describe('PatientOnboardingService.onboardNewPatient (automatic step)', () => {
  it('creates a portal login for a patient with no phone/email (PTL- username), no email to send to', async () => {
    const { service, credentials, communication } = build({
      credential: { loginIdentifier: 'PTL-ABC234' },
      patientEmail: null,
    });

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
    expect(outcome).toEqual({
      loginCreated: true,
      emailQueued: false,
      skippedReason: 'no_email',
    });
    expect(communication.enqueue).not.toHaveBeenCalled();
  });

  it('emails the temp credentials when a new login is created and the patient has an email', async () => {
    const { service, communication } = build({
      credential: { loginIdentifier: 'asha@example.com' },
      patientEmail: 'asha@example.com',
    });

    const outcome = await service.onboardNewPatient(
      TENANT,
      PATIENT,
      'staff-1',
      'branch-1',
    );

    expect(communication.enqueue).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      loginCreated: true,
      emailQueued: true,
      skippedReason: null,
    });
  });

  it('enrols a patient that already had a login without resending credentials', async () => {
    const { service, communication } = build({
      credential: { credentialsAlreadyExisted: true },
      patientEmail: 'asha@example.com',
    });

    const outcome = await service.onboardNewPatient(
      TENANT,
      PATIENT,
      'staff-1',
      null,
    );

    expect(outcome.skippedReason).toBe('login_already_existed');
    expect(outcome.loginCreated).toBe(false);
    expect(communication.enqueue).not.toHaveBeenCalled();
  });

  it('never throws when credential creation fails', async () => {
    const { service } = build({ credentialError: new Error('db down') });

    await expect(
      service.onboardNewPatient(TENANT, PATIENT, null, null),
    ).resolves.toEqual({
      loginCreated: false,
      emailQueued: false,
      skippedReason: 'login_not_possible',
    });
  });
});
