import { ConfigService } from '@nestjs/config';
import { AuditService } from './audit.service';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Retention purge: ordinary audit rows older than the window are deleted, but
 * Order Audit Trail rows (`metadata.trail = 'ORDER'`) are kept forever.
 */
describe('AuditService.purgeExpired — keeps Order Audit Trail rows', () => {
  it('deletes per tenant, skipping rows whose metadata.trail is ORDER', async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const tx = {
      $executeRaw: jest.fn(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          calls.push({ sql: strings.join('?'), values });
          return Promise.resolve(3);
        },
      ),
    };
    const prisma = {
      tenant: {
        findMany: jest.fn().mockResolvedValue([{ id: 't1' }, { id: 't2' }]),
      },
      withTenant: jest.fn((_tenantId: string, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const config = {
      get: jest.fn().mockReturnValue(90),
    } as unknown as ConfigService;

    const purged = await new AuditService(prisma, config).purgeExpired();

    expect(purged).toBe(6);
    expect(calls).toHaveLength(2);
    for (const [i, call] of calls.entries()) {
      expect(call.sql).toContain('DELETE FROM audit_logs WHERE tenant_id = ?');
      expect(call.sql).toContain('created_at < ?');
      expect(call.sql).toContain("COALESCE(metadata->>'trail', '') <> ?");
      expect(call.values[0]).toBe(i === 0 ? 't1' : 't2');
      expect(call.values[1]).toBeInstanceOf(Date);
      expect(call.values[2]).toBe('ORDER');
    }
  });
});
