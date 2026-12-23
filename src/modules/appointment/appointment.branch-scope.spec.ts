import { AppointmentStatus } from '@prisma/client';
import { AppointmentService } from './appointment.service';
import { AppointmentNotFoundException } from './exceptions/appointment.exceptions';

/**
 * Appointments fetched or changed by id stay inside the caller's active branch;
 * a tenant-level profile (no active branch) keeps tenant-wide access.
 */
describe('AppointmentService — branch scope by id', () => {
  const row = { id: 'appt-1', branchId: 'branch-a', status: 'NEW' };
  const prisma = {
    appointment: {
      findFirst: jest.fn(({ where }: { where: { branchId?: string } }) =>
        Promise.resolve(
          !where.branchId || where.branchId === row.branchId ? row : null,
        ),
      ),
      update: jest.fn().mockResolvedValue(row),
    },
    appointmentStatusHistory: { findMany: jest.fn().mockResolvedValue([]) },
    withTenant: jest.fn(),
  };
  const service = new AppointmentService(
    ...([prisma, undefined, undefined] as unknown as ConstructorParameters<
      typeof AppointmentService
    >),
  );
  const calls: [string, (branchId: string | null) => Promise<unknown>][] = [
    ['findById', (b) => service.findById('appt-1', 't', b)],
    ['findHistory', (b) => service.findHistory('appt-1', 't', b)],
    ['remove', (b) => service.remove('appt-1', 't', b)],
    [
      'updateStatus',
      (b) =>
        service.updateStatus('appt-1', 't', b, 'p', {
          status: AppointmentStatus.CONFIRMED,
        }),
    ],
  ];

  beforeEach(() => jest.clearAllMocks());

  it.each(calls)('%s: not found from another branch', async (_name, call) => {
    await expect(call('branch-b')).rejects.toThrow(
      AppointmentNotFoundException,
    );
    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(prisma.appointment.update).not.toHaveBeenCalled();
  });

  it.each(calls.slice(0, 3))(
    '%s: works from its own branch and tenant-wide',
    async (_name, call) => {
      await expect(call('branch-a')).resolves.toBeDefined();
      await expect(call(null)).resolves.toBeDefined();
    },
  );
});
