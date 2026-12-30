import 'reflect-metadata';
import { Prisma } from '@prisma/client';
import { OrderService } from './order.service';
import { ListOrdersDto } from './dto/list-orders.dto';

/**
 * Registration › Quotations list search (`GET /orders?quoteId=` / `?patientName=`):
 *  • the "Quote ID" box matches the internal order code OR the user-facing Quote
 *    ID (`externalOrderId`, typed on the Create-Quote form);
 *  • a multi-word patient name must have every word match one of the name parts,
 *    so a full "first last" name finds the patient.
 */
describe('OrderService — quotation list search', () => {
  const findMany = jest.fn<Promise<unknown[]>, [unknown]>();
  const deps = Array(13).fill(undefined) as unknown[];
  deps[0] = { order: { findMany } };
  const service = new OrderService(
    ...(deps as ConstructorParameters<typeof OrderService>),
  );

  const build = async (query: ListOrdersDto) => {
    const { where } = await (
      service as unknown as {
        buildOrderWhere: (
          q: ListOrdersDto,
          tenantId: string,
          branchId: string | null,
        ) => Promise<{ where: Prisma.OrderWhereInput }>;
      }
    ).buildOrderWhere(query, 'tenant-1', null);
    return where;
  };

  beforeEach(() => findMany.mockReset().mockResolvedValue([]));

  it('Quote ID matches the order code OR the external quote id (case-insensitive contains)', async () => {
    const where = await build({ quoteId: '  QT-0042 ' });
    expect(where.orderCode).toBeUndefined();
    expect(where.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { orderCode: { contains: 'QT-0042', mode: 'insensitive' } },
            { externalOrderId: { contains: 'QT-0042', mode: 'insensitive' } },
          ],
        },
      ]),
    );
  });

  it('Quote ID still takes precedence over the generic search', async () => {
    const where = await build({ quoteId: 'ORD-1', search: 'asha' });
    expect(where.OR).toBeUndefined();
  });

  it('a single-word patient name matches any name part (unchanged behaviour)', async () => {
    const where = await build({ patientName: 'Asha' });
    expect(where.patient).toEqual({
      is: {
        AND: [
          {
            OR: [
              { firstName: { contains: 'Asha', mode: 'insensitive' } },
              { middleName: { contains: 'Asha', mode: 'insensitive' } },
              { lastName: { contains: 'Asha', mode: 'insensitive' } },
            ],
          },
        ],
      },
    });
  });

  it('a full name requires every word to match some name part', async () => {
    const where = await build({ patientName: ' Asha   Kumari Sharma ' });
    const and = (
      where.patient as {
        is: { AND: { OR: { firstName: { contains: string } }[] }[] };
      }
    ).is.AND;
    expect(and).toHaveLength(3);
    expect(and.map((c) => c.OR[0]!.firstName.contains)).toEqual([
      'Asha',
      'Kumari',
      'Sharma',
    ]);
  });

  it('combines a patient name with a mobile filter', async () => {
    const where = await build({
      patientName: 'Asha Sharma',
      patientMobile: '98765',
    });
    expect(where.patient).toMatchObject({
      is: { mobile: { contains: '98765', mode: 'insensitive' } },
    });
    expect((where.patient as { is: { AND: unknown[] } }).is.AND).toHaveLength(
      2,
    );
  });
});
