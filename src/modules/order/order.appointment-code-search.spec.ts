import 'reflect-metadata';
import { Prisma } from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';

/**
 * Registration › Appointments shows the linked appointment's code (APT-#####) as
 * "Appt. ID", so the list's free-text search must match it as well.
 */
describe('OrderService — search by appointment code', () => {
  const service = new OrderService(
    ...(Array(13).fill(undefined) as ConstructorParameters<
      typeof OrderService
    >),
  );

  it('matches the appointment code next to the existing search fields', async () => {
    const { where } = await (
      service as unknown as {
        buildOrderWhere: (
          q: ListOrdersDto,
          tenantId: string,
          branchId: string | null,
        ) => Promise<{ where: Prisma.OrderWhereInput }>;
      }
    ).buildOrderWhere({ search: ' apt-00284 ' }, 'tenant-1', 'branch-1');
    const match = { contains: 'apt-00284', mode: 'insensitive' };
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { appointment: { is: { code: match } } },
        { orderCode: match },
        { billId: match },
      ]),
    );
    expect(where.branchId).toBe('branch-1');
  });
});
