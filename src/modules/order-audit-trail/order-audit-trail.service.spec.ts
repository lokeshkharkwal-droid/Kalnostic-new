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

describe('OrderAuditTrailService.recordDiffInTx · skipIfNoChanges', () => {
  const snap = (referredBy: string) =>
    ({
      orderCode: 'ORD-1',
      fields: { referredBy },
      items: [],
    }) as unknown as import('./utils/order-audit-diff').OrderAuditSnapshot;
  const input = (over: Record<string, unknown> = {}) => ({
    tenantId: 't1',
    actor,
    orderId: 'o1',
    event: 'PRICES_SYNCED' as const,
    before: snap('Dr A'),
    ...over,
  });
  function setup(after = snap('Dr A')) {
    const { svc, audit } = make();
    jest.spyOn(svc, 'snapshot').mockResolvedValue(after);
    return { svc, audit };
  }
  const rows = (audit: ReturnType<typeof make>['audit']) =>
    (
      audit.recordInTx.mock.calls as Array<[unknown, Record<string, unknown>]>
    ).map((c) => c[1]);

  it('writes no row when nothing changed and the option is on', async () => {
    const { svc, audit } = setup();
    await svc.recordDiffInTx({} as never, input({ skipIfNoChanges: true }));
    expect(audit.recordInTx).not.toHaveBeenCalled();
  });

  it('still writes a row when the option is on and an order field changed', async () => {
    const { svc, audit } = setup(snap('Dr B'));
    await svc.recordDiffInTx({} as never, input({ skipIfNoChanges: true }));
    expect(audit.recordInTx).toHaveBeenCalledTimes(1);
    expect(rows(audit)[0]).toMatchObject({ resourceId: 'o1' });
  });

  it('still writes a row when the option is on and there are extra changes (an off-list decision)', async () => {
    const { svc, audit } = setup();
    await svc.recordDiffInTx(
      {} as never,
      input({ skipIfNoChanges: true, extraChanges: [change] }),
    );
    expect(audit.recordInTx).toHaveBeenCalledTimes(1);
  });

  it('keeps the old behaviour without the option: an empty diff is still recorded', async () => {
    const { svc, audit } = setup();
    await svc.recordDiffInTx({} as never, input());
    expect(audit.recordInTx).toHaveBeenCalledTimes(1);
  });

  it('never drops a change when the diff itself fails (the option is ignored then)', async () => {
    const { svc, audit } = setup();
    const broken = {
      orderCode: 'ORD-1',
      get fields(): never {
        throw new Error('boom');
      },
      items: [],
    };
    await svc.recordDiffInTx(
      {} as never,
      input({ skipIfNoChanges: true, before: broken }),
    );
    expect(audit.recordInTx).toHaveBeenCalledTimes(1);
  });

  it('does not copy the option into the stored row', async () => {
    const { svc, audit } = setup(snap('Dr B'));
    await svc.recordDiffInTx({} as never, input({ skipIfNoChanges: true }));
    expect(JSON.stringify(rows(audit)[0])).not.toContain('skipIfNoChanges');
  });
});
