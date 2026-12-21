import { AuditAction, AuditModule } from '@prisma/client';
import { OrderAuditTrailService } from './order-audit-trail.service';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { OrderAuditChange } from './entities/order-audit-trail.entity';

const change: OrderAuditChange = {
  section: 'Referral Details',
  field: 'referredBy',
  label: 'Referred By',
  type: 'text',
  change: 'CHANGED',
  oldValue: 'Dr A',
  newValue: 'Dr B',
};
const actor = {
  personId: 'p1',
  branchId: 'b1',
  roleKey: 'lab_technician',
  roleLabel: 'Lab Technician',
  ipAddress: '10.0.0.1',
};

function make() {
  const audit = {
    recordInTx: jest.fn().mockResolvedValue(undefined),
    record: jest.fn(),
    findForResource: jest.fn(),
  };
  const svc = new OrderAuditTrailService(
    {} as PrismaService,
    audit as unknown as AuditService,
  );
  return { svc, audit };
}

describe('OrderAuditTrailService', () => {
  it('writes one audit_logs row linked to the order, with the diff and summaries', async () => {
    const { svc, audit } = make();
    await svc.recordInTx({} as never, {
      tenantId: 't1',
      actor,
      orderId: 'o1',
      orderCode: 'ORD-1',
      event: 'ORDER_UPDATED',
      changes: [change],
    });
    expect(audit.recordInTx).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        tenantId: 't1',
        branchId: 'b1',
        module: AuditModule.ORDER,
        action: AuditAction.UPDATE,
        description: 'Updated order ORD-1: Referred By',
        actorPersonId: 'p1',
        actorRoleKey: 'lab_technician',
        actorRoleLabel: 'Lab Technician',
        ipAddress: '10.0.0.1',
        resourceId: 'o1',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- jest asymmetric matcher
        metadata: expect.objectContaining({
          trail: 'ORDER',
          v: 1,
          orderId: 'o1',
          event: 'ORDER_UPDATED',
          changes: [change],
          previousValue: 'Referred By: Dr A',
          newValue: 'Referred By: Dr B',
        }),
      }),
    );
  });

  it('defaults the action by event and skips a change with no acting person', async () => {
    const { svc, audit } = make();
    await svc.recordInTx({} as never, {
      tenantId: 't1',
      actor: { personId: 'p1' },
      orderId: 'o1',
      orderCode: 'ORD-1',
      event: 'PAYMENT_DELETED',
      module: AuditModule.PAYMENT_DETAILS,
      changes: [],
    });
    const firstRow = (
      audit.recordInTx.mock.calls as Array<[unknown, Record<string, unknown>]>
    )[0]?.[1];
    expect(firstRow).toMatchObject({
      action: AuditAction.DELETE,
      module: AuditModule.PAYMENT_DETAILS,
      branchId: null,
      actorRoleLabel: null,
    });
    await svc.recordInTx({} as never, {
      tenantId: 't1',
      actor: { personId: null },
      orderId: 'o1',
      orderCode: 'ORD-1',
      event: 'ORDER_UPDATED',
      changes: [change],
    });
    expect(audit.recordInTx).toHaveBeenCalledTimes(1);
  });

  it('lists only Order Audit Trail rows and hides saves that changed nothing', async () => {
    const { svc, audit } = make();
    const base = {
      module: AuditModule.ORDER,
      action: AuditAction.UPDATE,
      description: 'd',
      createdAt: new Date('2026-12-17T10:00:00Z'),
      actorPersonId: 'p1',
      actorName: 'Shivanshu rawat',
      actorRoleLabel: 'Lab Technician',
    };
    audit.findForResource.mockResolvedValue([
      {
        ...base,
        id: 'r1',
        metadata: { trail: 'ORDER', event: 'ORDER_UPDATED', changes: [change] },
      },
      {
        ...base,
        id: 'r2',
        metadata: { trail: 'ORDER', event: 'ORDER_UPDATED', changes: [] },
      },
      {
        ...base,
        id: 'r3',
        metadata: { trail: 'ORDER', event: 'ORDER_CREATED', changes: [] },
      },
      { ...base, id: 'r4', metadata: { oldMode: 'X' } },
      { ...base, id: 'r5', metadata: null },
    ]);
    const res = await svc.list('t1', {
      id: 'o1',
      orderCode: 'ORD-1',
      patientName: 'A',
    });
    expect(audit.findForResource).toHaveBeenCalledWith('t1', 'o1');
    expect(res.order).toEqual({
      id: 'o1',
      orderCode: 'ORD-1',
      patientName: 'A',
    });
    expect(res.entries.map((e) => e.id)).toEqual(['r1', 'r3']);
    expect(res.entries[0]).toMatchObject({
      event: 'ORDER_UPDATED',
      actorName: 'Shivanshu rawat',
      changes: [change],
    });
  });
});
