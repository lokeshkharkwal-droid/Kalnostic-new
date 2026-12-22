/**
 * Tests the migration reporting fix (issue 2): a lab test whose DB write COMMITTED
 * but whose `create()` then threw on its post-commit re-read must be counted as
 * IMPORTED, never FAILED. Only a create where nothing was written is a failure.
 * Exercises the private `createOne` via its dependencies (all mocked — no DB/MySQL).
 */
import { LegacyImportService } from './legacy-import.service';

type AnyFn = (...args: unknown[]) => unknown;

function makeService(opts: {
  create: AnyFn;
  findFirst: AnyFn;
  update?: AnyFn;
}): { service: LegacyImportService; updateCalls: unknown[][] } {
  const updateCalls: unknown[][] = [];
  const prisma = {
    // runWithTenant(tenantId, cb) just runs the callback.
    runWithTenant: (_t: string, cb: AnyFn) => cb(),
    labTest: {
      findFirst: (...a: unknown[]) => opts.findFirst(...a),
      update: (...a: unknown[]) => {
        updateCalls.push(a);
        return (opts.update ?? (() => Promise.resolve({})))(...a);
      },
    },
  };
  const labTestService = { create: (...a: unknown[]) => opts.create(...a) };
  const service = new LegacyImportService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    labTestService as never,
  );
  return { service, updateCalls };
}

const DTO = { testCode: 'ABC', testName: 'Test', samples: [] };
// createOne is private; call it through an unknown-typed handle.
const run = (service: LegacyImportService) =>
  (
    service as unknown as {
      createOne: (
        m: string,
        t: string,
        a: string,
        dto: unknown,
        legacyId: number,
      ) => Promise<{
        status: string;
        id?: string;
        committedAfterThrow?: boolean;
        error?: string;
      }>;
    }
  ).createOne('md', 'tenant', 'actor', DTO, 86000);

describe('createOne — reporting classification (issue 2)', () => {
  it('counts a clean create as imported and stamps the legacy id', async () => {
    const { service, updateCalls } = makeService({
      create: () => Promise.resolve({ id: 'new-1' }),
      findFirst: () => Promise.resolve(null),
    });
    const res = await run(service);
    expect(res.status).toBe('imported');
    expect(res.id).toBe('new-1');
    expect(res.committedAfterThrow).toBeFalsy();
    expect(updateCalls).toHaveLength(1); // legacyLabTestId stamped
  });

  it('THE FIX: a committed write whose create() then threw is imported, not failed', async () => {
    const { service, updateCalls } = makeService({
      // create() writes the row then throws on its post-commit re-read.
      create: () =>
        Promise.reject(new Error('Cannot read properties of undefined')),
      // the row is actually in the DB (not yet stamped).
      findFirst: () => Promise.resolve({ id: 'committed-1' }),
    });
    const res = await run(service);
    expect(res.status).toBe('imported');
    expect(res.id).toBe('committed-1');
    expect(res.committedAfterThrow).toBe(true);
    expect(res.error).toMatch(/Cannot read properties/);
    expect(updateCalls).toHaveLength(1); // still stamped
  });

  it('counts a genuine failure (nothing written) as failed', async () => {
    const { service } = makeService({
      create: () => Promise.reject(new Error('validation exploded')),
      findFirst: () => Promise.resolve(null), // nothing landed
    });
    const res = await run(service);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/validation exploded/);
  });

  it('retries once with a suffixed code on a duplicate-code conflict', async () => {
    let attempt = 0;
    const { service } = makeService({
      create: () => {
        attempt += 1;
        if (attempt === 1)
          return Promise.reject(new Error('Test code already exists'));
        return Promise.resolve({ id: 'retry-1' });
      },
      findFirst: () => Promise.resolve(null),
    });
    const res = await run(service);
    expect(res.status).toBe('imported');
    expect(res.id).toBe('retry-1');
    expect(attempt).toBe(2);
  });

  it('a failed legacy-id stamp does NOT turn a successful import into a failure', async () => {
    const { service } = makeService({
      create: () => Promise.resolve({ id: 'new-2' }),
      findFirst: () => Promise.resolve(null),
      update: () => Promise.reject(new Error('column missing')),
    });
    const res = await run(service);
    expect(res.status).toBe('imported');
    expect(res.id).toBe('new-2');
  });
});
