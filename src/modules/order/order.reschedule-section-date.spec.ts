import { OrderService } from './order.service';
import { UpdateOrderDto } from './dto/update-order.dto';

/**
 * Appointments › Reschedule patches the order with `appointmentAt` alone. The
 * booked section keeps its own copy of the date, which the order form reads back
 * and saves, so the section must move too or the next save restores the old date.
 */
describe('OrderService — date-only patch moves the booked section', () => {
  const service = new OrderService(
    ...(Array(13).fill(undefined) as ConstructorParameters<
      typeof OrderService
    >),
  );
  const tx = {
    orderDiagnostics: { updateMany: jest.fn() },
    orderOpd: { updateMany: jest.fn() },
    orderRadiology: { updateMany: jest.fn() },
  };
  const move = (dto: UpdateOrderDto) =>
    (
      service as unknown as {
        moveScheduledSectionsInTx: (
          t: unknown,
          tenantId: string,
          orderId: string,
          d: UpdateOrderDto,
        ) => Promise<void>;
      }
    ).moveScheduledSectionsInTx(tx, 'tenant-1', 'order-1', dto);
  const at = '2026-12-26T09:15:00.000Z';

  beforeEach(() => jest.clearAllMocks());

  it('sets only appointmentAt, only on sections that already have a date', async () => {
    await move({ appointmentAt: at });
    const expected = {
      where: {
        orderId: 'order-1',
        tenantId: 'tenant-1',
        appointmentAt: { not: null },
      },
      data: { appointmentAt: new Date(at) },
    };
    expect(tx.orderDiagnostics.updateMany).toHaveBeenCalledWith(expected);
    expect(tx.orderOpd.updateMany).toHaveBeenCalledWith(expected);
    expect(tx.orderRadiology.updateMany).toHaveBeenCalledWith(expected);
  });

  it.each([
    ['no date is sent', { orderNotes: 'x' }],
    [
      'the patch carries a section',
      { appointmentAt: at, diagnostics: { appointmentAt: at } },
    ],
  ])('touches nothing when %s', async (_name, dto) => {
    await move(dto);
    expect(tx.orderDiagnostics.updateMany).not.toHaveBeenCalled();
    expect(tx.orderOpd.updateMany).not.toHaveBeenCalled();
    expect(tx.orderRadiology.updateMany).not.toHaveBeenCalled();
  });
});
