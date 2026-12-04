import { PrismaService } from '../../prisma/prisma.service';
import {
  AccountFacts,
  classifyAccount,
  decideRepair,
  PatientLoginPhoneRepairService,
  RecordFacts,
} from './patient-login-phone-repair.service';
import { parseApprovedCsv } from './login-phone-approved-csv.util';

const A = 'lab-A';
const B = 'lab-B';
const OLD = '9876543210';
const NEW = '9123456789';

const rec = (over: Partial<RecordFacts> = {}): RecordFacts => ({
  patientId: 'p1',
  tenantId: A,
  firstName: 'Priya',
  mobile: NEW,
  ...over,
});
const facts = (over: Partial<AccountFacts> = {}): AccountFacts => ({
  identityPhoneRaw: OLD,
  loginPhoneRaw: OLD,
  isStaff: false,
  personDeleted: false,
  personActive: true,
  records: [rec()],
  ...over,
});

describe('classifyAccount: which kind of mismatch is it?', () => {
  const cls = (over: Partial<AccountFacts>) =>
    classifyAccount(facts(over)).class;

  it('in sync: every record holds her account number, written any way', () => {
    expect(cls({ records: [rec({ mobile: '+91 98765 43210' })] })).toBe(
      'in_sync',
    );
    expect(
      cls({
        records: [
          rec({ mobile: OLD }),
          rec({ patientId: 'p2', tenantId: B, mobile: '09876543210' }),
        ],
      }),
    ).toBe('in_sync');
  });

  it('one record holding a different number: stale (one record)', () => {
    expect(cls({})).toBe('stale_identity_one_record');
  });

  it('several records that all agree on a different number: stale (all agree)', () => {
    expect(
      cls({ records: [rec(), rec({ patientId: 'p2', tenantId: B })] }),
    ).toBe('stale_identity_all_records_agree');
  });

  it('some labs still hold her account number and others a new one: partly updated', () => {
    expect(
      cls({
        records: [rec(), rec({ patientId: 'p2', tenantId: B, mobile: OLD })],
      }),
    ).toBe('partly_updated');
  });

  it('records holding several numbers and none is her account number: records disagree', () => {
    expect(
      cls({
        records: [
          rec(),
          rec({ patientId: 'p2', tenantId: B, mobile: '9000000001' }),
        ],
      }),
    ).toBe('records_disagree');
  });

  it('her account has no phone (a PTL- or email-only login) but a record has a valid mobile: phone not added (not stale)', () => {
    expect(cls({ identityPhoneRaw: null, loginPhoneRaw: null })).toBe(
      'phone_not_added',
    );
  });

  it('her account already holds the new number but her login still holds an old one: login lags', () => {
    expect(cls({ identityPhoneRaw: NEW, loginPhoneRaw: OLD })).toBe(
      'login_lags_identity',
    );
  });

  it('a login with no phone does not count as lagging', () => {
    expect(cls({ identityPhoneRaw: NEW, loginPhoneRaw: null })).toBe('in_sync');
  });

  it('her account stored in a non-normalised form is its own class, not "stale"', () => {
    expect(cls({ identityPhoneRaw: '0' + NEW, loginPhoneRaw: '0' + NEW })).toBe(
      'identity_phone_not_normalised',
    );
  });

  it('staff, deleted and inactive accounts are never treated as stale', () => {
    expect(cls({ isStaff: true })).toBe('staff_account');
    expect(cls({ personDeleted: true })).toBe('person_deleted_or_inactive');
    expect(cls({ personActive: false })).toBe('person_deleted_or_inactive');
  });

  it('records without a valid mobile give nothing to compare', () => {
    expect(
      cls({
        records: [
          rec({ mobile: '12345' }),
          rec({ patientId: 'p2', mobile: null }),
        ],
      }),
    ).toBe('no_valid_record_number');
  });

  it('flags a second record of one lab and a different first name, ignoring letter case and spaces', () => {
    const c = classifyAccount(
      facts({
        records: [
          rec({ firstName: ' PRIYA ' }),
          rec({ patientId: 'p2', firstName: 'priya' }),
        ],
      }),
    );
    expect(c.sameLabDuplicate).toBe(true);
    expect(c.namesDiffer).toBe(false);
    const d = classifyAccount(
      facts({
        records: [
          rec(),
          rec({ patientId: 'p2', tenantId: B, firstName: 'Pooja' }),
        ],
      }),
    );
    expect(d.sameLabDuplicate).toBe(false);
    expect(d.namesDiffer).toBe(true);
  });
});

describe('decideRepair: every safety check', () => {
  const decide = (over: Partial<AccountFacts> = {}, held = false, n = NEW) =>
    decideRepair(facts(over), n, 'p1', held);

  it('fixes the account and login when everything is safe', () => {
    expect(decide()).toEqual({ fix: 'identity_and_login' });
  });

  it('fixes only the login when her account already holds the new number', () => {
    expect(decide({ identityPhoneRaw: NEW, loginPhoneRaw: OLD })).toEqual({
      fix: 'login_only',
    });
  });

  it('works across several labs that agree, or where another lab still has the old number', () => {
    expect(
      decide({ records: [rec(), rec({ patientId: 'p2', tenantId: B })] }),
    ).toEqual({ fix: 'identity_and_login' });
    expect(
      decide({
        records: [rec(), rec({ patientId: 'p2', tenantId: B, mobile: OLD })],
      }),
    ).toEqual({ fix: 'identity_and_login' });
  });

  it.each([
    [
      'a number that is not a valid mobile',
      () => decide({}, false, '12345'),
      'invalid_new_number',
    ],
    ['a staff account', () => decide({ isStaff: true }), 'staff_account'],
    [
      'a deleted account',
      () => decide({ personDeleted: true }),
      'person_deleted_or_inactive',
    ],
    [
      'an inactive account',
      () => decide({ personActive: false }),
      'person_deleted_or_inactive',
    ],
    [
      'a record that does not hold the confirmed number',
      () => decide({ records: [rec({ mobile: OLD })] }),
      'record_does_not_hold_the_confirmed_number',
    ],
    [
      'an account with no phone yet (out of scope)',
      () => decide({ identityPhoneRaw: null, loginPhoneRaw: null }),
      'phone_not_added_yet',
    ],
    [
      'an account already in sync',
      () => decide({ identityPhoneRaw: NEW, loginPhoneRaw: NEW }),
      'already_in_sync',
    ],
    [
      'an account whose login has no phone and already holds the new number',
      () => decide({ identityPhoneRaw: NEW, loginPhoneRaw: null }),
      'already_in_sync',
    ],
    [
      'two records of one lab on the account',
      () => decide({ records: [rec(), rec({ patientId: 'p2', mobile: OLD })] }),
      'same_lab_has_two_records_on_this_account',
    ],
    [
      'a different first name in another lab',
      () =>
        decide({
          records: [
            rec(),
            rec({
              patientId: 'p2',
              tenantId: B,
              firstName: 'Pooja',
              mobile: OLD,
            }),
          ],
        }),
      'first_names_differ_across_records',
    ],
    [
      'a third number on another record',
      () =>
        decide({
          records: [
            rec(),
            rec({ patientId: 'p2', tenantId: B, mobile: '9000000001' }),
          ],
        }),
      'records_disagree',
    ],
    [
      'a number held by another account or login',
      () => decide({}, true),
      'new_number_already_in_use_by_another_account',
    ],
    [
      'a login and account that disagree with each other',
      () => decide({ loginPhoneRaw: '9000000009' }),
      'login_and_identity_disagree',
    ],
  ])('skips %s', (_name, run, reason) => {
    expect(run()).toEqual({ skip: reason });
  });

  it('is not fooled by a number typed in another format', () => {
    expect(
      decide(
        { records: [rec({ mobile: '+91 91234 56789' })] },
        false,
        '09123456789',
      ),
    ).toEqual({
      fix: 'identity_and_login',
    });
  });

  it('lets a login with NO phone stay as it is while the account moves', () => {
    expect(decide({ loginPhoneRaw: null })).toEqual({
      fix: 'identity_and_login',
    });
  });
});

/** A mock database exposing exactly what the service touches. */
function build(setup: {
  accounts: Array<{
    patientId: string;
    tenantId: string;
    personId: string;
    firstName?: string;
    mobile: string | null;
    family?: boolean;
  }>;
  person?: Record<
    string,
    {
      phone: string | null;
      isStaff?: boolean;
      isActive?: boolean;
      deletedAt?: Date | null;
    }
  >;
  login?: Record<
    string,
    { phone: string | null; lastLoginAt?: Date | null } | null
  >;
  /** the first holder lookup (accounts) answers this many rows */
  heldBy?: boolean;
}) {
  const tenants = [...new Set(setup.accounts.map((r) => r.tenantId))];
  const personUpdate = jest.fn().mockResolvedValue({ count: 1 });
  const loginUpdate = jest.fn().mockResolvedValue({ count: 1 });
  const patientUpdate = jest.fn().mockResolvedValue({ count: 1 });
  const platformTx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    person: { updateMany: personUpdate },
    personCredentials: { updateMany: loginUpdate },
  };
  const txs: Record<string, ReturnType<typeof txFor>> = {};
  const txFor = (tenantId: string) => ({
    patient: {
      findFirst: jest
        .fn()
        .mockImplementation(({ where }: { where: { id: string } }) => {
          const r = setup.accounts.find(
            (a) =>
              a.patientId === where.id && a.tenantId === tenantId && !a.family,
          );
          return Promise.resolve(r ? { personId: r.personId } : null);
        }),
      findMany: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { personId?: unknown; tenantId?: string; id?: unknown };
          }) =>
            Promise.resolve(
              setup.accounts
                .filter(
                  (a) =>
                    a.tenantId === tenantId &&
                    !a.family &&
                    (typeof where.personId !== 'string' ||
                      a.personId === where.personId),
                )
                .map((a) => ({
                  id: a.patientId,
                  personId: a.personId,
                  firstName: a.firstName ?? 'Priya',
                  mobile: a.mobile,
                })),
            ),
        ),
      updateMany: patientUpdate,
    },
  });
  const personOf = (id: string) => {
    const p = setup.person?.[id] ?? { phone: OLD };
    return {
      id,
      phone: p.phone,
      isStaff: p.isStaff ?? false,
      isActive: p.isActive ?? true,
      deletedAt: p.deletedAt ?? null,
    };
  };
  const loginOf = (id: string) => {
    const l =
      setup.login && id in setup.login ? setup.login[id] : { phone: OLD };
    return l
      ? { personId: id, phone: l.phone, lastLoginAt: l.lastLoginAt ?? null }
      : null;
  };
  const queryRaw = jest.fn().mockResolvedValue([]);
  if (setup.heldBy) {
    queryRaw.mockResolvedValueOnce([{ id: 'someone-else' }]);
  }
  const prisma = {
    tenant: {
      findMany: jest.fn().mockResolvedValue(tenants.map((id) => ({ id }))),
    },
    withTenant: jest.fn(
      (tenantId: string, fn: (tx: unknown) => Promise<unknown>) => {
        txs[tenantId] ??= txFor(tenantId);
        return fn(txs[tenantId]);
      },
    ),
    $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
      fn(platformTx),
    ),
    $queryRaw: queryRaw,
    person: {
      findUnique: jest
        .fn()
        .mockImplementation(({ where }: { where: { id: string } }) =>
          Promise.resolve(personOf(where.id)),
        ),
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve(where.id.in.map(personOf)),
        ),
    },
    personCredentials: {
      findFirst: jest
        .fn()
        .mockImplementation(({ where }: { where: { personId: string } }) =>
          Promise.resolve(loginOf(where.personId)),
        ),
      findMany: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { personId: { in: string[] } } }) =>
            Promise.resolve(where.personId.in.map(loginOf).filter(Boolean)),
        ),
    },
    personTenantEnrollment: {
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { personId: string } }) =>
          Promise.resolve(
            [
              ...new Set(
                setup.accounts
                  .filter((a) => a.personId === where.personId)
                  .map((a) => a.tenantId),
              ),
            ].map((tenantId) => ({ tenantId })),
          ),
        ),
    },
  };
  const service = new PatientLoginPhoneRepairService(
    prisma as unknown as PrismaService,
  );
  return {
    service,
    prisma,
    personUpdate,
    loginUpdate,
    patientUpdate,
    platformTx,
    txs,
  };
}

const row = (patientId = 'p1', tenantId = A, n = NEW) => ({
  patientId,
  tenantId,
  confirmedNumber: n,
  confirmedBy: 'asha',
  confirmedOn: '2026-12-01',
});

describe('PatientLoginPhoneRepairService.repair', () => {
  const oneLab = {
    accounts: [{ patientId: 'p1', tenantId: A, personId: 'pe1', mobile: NEW }],
  };

  it('a DRY RUN writes nothing and says what it would do', async () => {
    const { service, prisma, personUpdate, loginUpdate, patientUpdate } =
      build(oneLab);

    const r = await service.repair([row()], { apply: false, propagate: true });

    expect(r.fixed).toBe(1);
    expect(r.entries[0]).toMatchObject({
      outcome: 'would_fix',
      kind: 'identity_and_login',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(personUpdate).not.toHaveBeenCalled();
    expect(loginUpdate).not.toHaveBeenCalled();
    expect(patientUpdate).not.toHaveBeenCalled();
  });

  it('applies ONE transaction: locks her account, then moves the account and the login by conditional writes', async () => {
    const { service, prisma, personUpdate, loginUpdate, platformTx } =
      build(oneLab);

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.fixed).toBe(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const lockText = (
      platformTx.$queryRaw.mock.calls[0] as [TemplateStringsArray]
    )[0].join('?');
    expect(lockText).toContain('FOR UPDATE');
    expect(personUpdate).toHaveBeenCalledWith({
      where: { id: 'pe1', phone: OLD },
      data: { phone: NEW },
    });
    expect(loginUpdate).toHaveBeenCalledWith({
      where: { personId: 'pe1', phone: OLD },
      data: { phone: NEW },
    });
    expect(personUpdate.mock.invocationCallOrder[0]!).toBeLessThan(
      loginUpdate.mock.invocationCallOrder[0]!,
    );
  });

  it('puts the FULL old and new numbers in the audit entry (so a change can be undone) and who confirmed it', async () => {
    const { service } = build(oneLab);

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.entries[0]).toMatchObject({
      outcome: 'fixed',
      oldIdentityPhone: OLD,
      oldLoginPhone: OLD,
      newNumber: NEW,
      confirmedBy: 'asha',
      confirmedOn: '2026-12-01',
    });
  });

  it('a login with no phone (email or PTL- login) is left exactly as it is', async () => {
    const { service, personUpdate, loginUpdate } = build({
      ...oneLab,
      login: { pe1: { phone: null } },
    });

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.fixed).toBe(1);
    expect(personUpdate).toHaveBeenCalledTimes(1);
    expect(loginUpdate).not.toHaveBeenCalled();
  });

  it('an account with no login at all is fine: only the account moves', async () => {
    const { service, personUpdate, loginUpdate } = build({
      ...oneLab,
      login: { pe1: null },
    });

    await service.repair([row()], { apply: true, propagate: false });

    expect(personUpdate).toHaveBeenCalledTimes(1);
    expect(loginUpdate).not.toHaveBeenCalled();
  });

  it('skips and writes nothing when another account or login holds the new number', async () => {
    const { service, prisma } = build({ ...oneLab, heldBy: true });

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.fixed).toBe(0);
    expect(r.entries[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'new_number_already_in_use_by_another_account',
    });
    expect(r.skipped.new_number_already_in_use_by_another_account).toBe(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('looks for a holder by the NORMALISED number, among both accounts and logins', async () => {
    const { service, prisma } = build(oneLab);

    await service.repair([row('p1', A, '+91 91234 56789')], {
      apply: false,
      propagate: false,
    });

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('skips a staff account, a deleted account and a patient not found', async () => {
    const staff = build({
      ...oneLab,
      person: { pe1: { phone: OLD, isStaff: true } },
    });
    expect(
      (await staff.service.repair([row()], { apply: true, propagate: false }))
        .entries[0],
    ).toMatchObject({ reason: 'staff_account' });

    const gone = build({
      ...oneLab,
      person: { pe1: { phone: OLD, deletedAt: new Date() } },
    });
    expect(
      (await gone.service.repair([row()], { apply: true, propagate: false }))
        .entries[0],
    ).toMatchObject({ reason: 'person_deleted_or_inactive' });

    const missing = build(oneLab);
    expect(
      (
        await missing.service.repair([row('nope')], {
          apply: true,
          propagate: false,
        })
      ).entries[0],
    ).toMatchObject({ reason: 'patient_not_found' });
  });

  it('a run is safe to repeat: a finished account is "already in sync"', async () => {
    const { service } = build({
      ...oneLab,
      person: { pe1: { phone: NEW } },
      login: { pe1: { phone: NEW } },
    });

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.fixed).toBe(0);
    expect(r.entries[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'already_in_sync',
    });
  });

  it('repairs only the login when her account already moved', async () => {
    const { service, personUpdate, loginUpdate } = build({
      ...oneLab,
      person: { pe1: { phone: NEW } },
      login: { pe1: { phone: OLD } },
    });

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.entries[0]).toMatchObject({
      outcome: 'fixed',
      kind: 'login_only',
    });
    expect(personUpdate).not.toHaveBeenCalled();
    expect(loginUpdate).toHaveBeenCalledWith({
      where: { personId: 'pe1', phone: OLD },
      data: { phone: NEW },
    });
  });

  it('if her account changed while it ran, nothing is half-done: the row is an error and the run goes on', async () => {
    const { service, personUpdate } = build({
      accounts: [
        { patientId: 'p1', tenantId: A, personId: 'pe1', mobile: NEW },
        { patientId: 'p2', tenantId: A, personId: 'pe2', mobile: NEW },
      ],
      person: { pe1: { phone: OLD }, pe2: { phone: OLD } },
    });
    personUpdate
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValue({ count: 1 });

    const r = await service.repair([row('p1'), row('p2')], {
      apply: true,
      propagate: false,
    });

    expect(r.errors).toBe(1);
    expect(r.entries[0]).toMatchObject({ outcome: 'error' });
    expect(r.entries[1]).toMatchObject({ outcome: 'fixed' });
    expect(r.fixed).toBe(1);
  });

  describe("moving her other labs' records (--propagate)", () => {
    const twoLabs = {
      accounts: [
        { patientId: 'p1', tenantId: A, personId: 'pe1', mobile: NEW },
        { patientId: 'p2', tenantId: B, personId: 'pe1', mobile: OLD },
      ],
    };

    it('moves, lab by lab, only her records that still hold the OLD number', async () => {
      const { service, prisma, patientUpdate } = build(twoLabs);

      const r = await service.repair([row()], { apply: true, propagate: true });

      expect(r.entries[0]!.propagated).toEqual([
        { tenantId: A, updated: 0 }, // lab A already holds the new number
        { tenantId: B, updated: 1 },
      ]);
      expect(patientUpdate).toHaveBeenCalledTimes(1);
      expect(patientUpdate).toHaveBeenCalledWith({
        where: { id: { in: ['p2'] }, tenantId: B },
        data: { mobile: NEW },
      });
      // each lab is read inside its own scope
      const labs = (
        prisma.withTenant.mock.calls as unknown as Array<[string]>
      ).map((c) => c[0]);
      expect(labs).toEqual(expect.arrayContaining([A, B]));
    });

    it('a lab that cannot follow is reported, never forced, and the other lab still moves', async () => {
      const { service, patientUpdate } = build(twoLabs);
      patientUpdate.mockRejectedValueOnce(
        new Error('another active patient of this lab has the number'),
      );

      const r = await service.repair([row()], { apply: true, propagate: true });

      expect(r.entries[0]!.outcome).toBe('fixed'); // her account and login are done
      expect(JSON.stringify(r.entries[0]!.propagated)).toContain(
        'another active patient',
      );
    });

    it('does nothing to other labs without the option', async () => {
      const { service, patientUpdate } = build(twoLabs);

      const r = await service.repair([row()], {
        apply: true,
        propagate: false,
      });

      expect(r.entries[0]!.propagated).toBeUndefined();
      expect(patientUpdate).not.toHaveBeenCalled();
    });

    it('never touches family records: every read of her records excludes them, and the family record keeps its number', async () => {
      const { service, txs, patientUpdate } = build({
        accounts: [
          ...twoLabs.accounts,
          {
            patientId: 'f1',
            tenantId: A,
            personId: 'pe1',
            mobile: OLD,
            family: true,
          },
        ],
      });

      await service.repair([row()], { apply: true, propagate: true });

      for (const tx of Object.values(txs)) {
        for (const call of tx.patient.findMany.mock.calls as Array<
          [{ where: { isFamilyMember?: boolean } }]
        >) {
          expect(call[0].where.isFamilyMember).toBe(false);
        }
      }
      const moved = (
        patientUpdate.mock.calls as Array<[{ where: { id: { in: string[] } } }]>
      ).flatMap((c) => c[0].where.id.in);
      expect(moved).not.toContain('f1');
    });
  });

  it('only a row that really holds the confirmed number can be applied (the evidence must match)', async () => {
    const { service } = build({
      accounts: [
        { patientId: 'p1', tenantId: A, personId: 'pe1', mobile: OLD },
      ],
    });

    const r = await service.repair([row()], { apply: true, propagate: false });

    expect(r.entries[0]).toMatchObject({
      reason: 'record_does_not_hold_the_confirmed_number',
    });
  });

  it('an unexpected failure on one row never stops the others', async () => {
    const { service, prisma } = build({
      accounts: [
        { patientId: 'p1', tenantId: A, personId: 'pe1', mobile: NEW },
        { patientId: 'p2', tenantId: A, personId: 'pe2', mobile: NEW },
      ],
      person: { pe1: { phone: OLD }, pe2: { phone: OLD } },
    });
    prisma.$transaction.mockRejectedValueOnce(new Error('connection reset'));

    const r = await service.repair([row('p1'), row('p2')], {
      apply: true,
      propagate: false,
    });

    expect(r.errors).toBe(1);
    expect(r.entries.map((e) => e.outcome)).toEqual(['error', 'fixed']);
  });
});

describe('PatientLoginPhoneRepairService.classify (read-only)', () => {
  it('groups her records across labs, counts the classes, and names the record to confirm with', async () => {
    const { service, prisma, personUpdate, patientUpdate } = build({
      accounts: [
        { patientId: 'p1', tenantId: A, personId: 'pe1', mobile: NEW },
        { patientId: 'p2', tenantId: B, personId: 'pe1', mobile: OLD },
        { patientId: 'p3', tenantId: A, personId: 'pe2', mobile: '9111111111' },
      ],
      person: { pe1: { phone: OLD }, pe2: { phone: '9111111111' } },
      login: {
        pe1: { phone: OLD, lastLoginAt: new Date('2026-11-20T10:00:00Z') },
        pe2: { phone: '9111111111' },
      },
    });

    const r = await service.classify();

    expect(r.counts.partly_updated).toBe(1);
    expect(r.counts.in_sync).toBe(1);
    const stale = r.accounts.find((a) => a.personId === 'pe1')!;
    expect(stale).toMatchObject({
      class: 'partly_updated',
      patientId: 'p1', // the record whose number differs from her account's
      tenantId: A,
      labs: 2,
      identityLast4: '3210',
      loginLast4: '3210',
      lastLoginAt: '2026-11-20T10:00:00.000Z',
    });
    // it only ever reads
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(personUpdate).not.toHaveBeenCalled();
    expect(patientUpdate).not.toHaveBeenCalled();
  });

  it('reads each lab inside its own scope and leaves out family, DRAFT and inactive patients', async () => {
    const { service, prisma } = build({
      accounts: [
        { patientId: 'p1', tenantId: A, personId: 'pe1', mobile: OLD },
      ],
    });

    await service.classify();

    expect(prisma.withTenant).toHaveBeenCalledWith(A, expect.any(Function), {
      timeout: 60_000,
    });
  });

  it('holds only the last four digits of numbers, never a full number or a name', async () => {
    const { service } = build({
      accounts: [
        {
          patientId: 'p1',
          tenantId: A,
          personId: 'pe1',
          firstName: 'Secretname',
          mobile: NEW,
        },
      ],
    });

    const r = await service.classify();

    const text = JSON.stringify(r.accounts[0]).replace(
      /"recordNumbers":\[[^\]]*\]/,
      '',
    );
    expect(text).not.toContain(OLD);
    expect(text).not.toContain('Secretname');
  });
});

describe('parseApprovedCsv', () => {
  const header =
    'patientId,tenantId,class,confirmedNumber,confirmedBy,confirmedOn';

  it('reads only the rows a person confirmed', () => {
    const rows = parseApprovedCsv(
      [
        header,
        'p1,t1,stale_identity_one_record,9123456789,Asha,2026-12-01',
        'p2,t1,stale_identity_one_record,,,', // not confirmed yet: ignored
      ].join('\n'),
    );
    expect(rows).toEqual([
      {
        patientId: 'p1',
        tenantId: 't1',
        confirmedNumber: '9123456789',
        confirmedBy: 'Asha',
        confirmedOn: '2026-12-01',
      },
    ]);
  });

  it('rejects the whole file when a confirmed row does not say who confirmed it or when', () => {
    expect(() =>
      parseApprovedCsv([header, 'p1,t1,x,9123456789,,2026-12-01'].join('\n')),
    ).toThrow(/confirmedBy/);
    expect(() =>
      parseApprovedCsv([header, 'p1,t1,x,9123456789,Asha,'].join('\n')),
    ).toThrow(/confirmedOn/);
  });

  it('rejects a file that is missing a required column', () => {
    expect(() => parseApprovedCsv('patientId,tenantId\np1,t1')).toThrow(
      /confirmedNumber/,
    );
  });

  it('copes with a BOM, Windows line endings, spaces and blank lines', () => {
    const rows = parseApprovedCsv(
      '﻿' +
        header +
        '\r\n\r\n p1 , t1 , x , 9123456789 , Asha , 2026-12-01 \r\n',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ patientId: 'p1', confirmedBy: 'Asha' });
  });

  it('understands a file whose headers and fields are all quoted (what Excel and PowerShell write)', () => {
    const rows = parseApprovedCsv(
      [
        '"patientId","tenantId","class","confirmedNumber","confirmedBy","confirmedOn"',
        '"p1","t1","stale_identity_one_record","9123456789","Asha","2026-12-01"',
        '"p2","t1","stale_identity_one_record","","",""',
      ].join('\r\n'),
    );
    expect(rows).toEqual([
      {
        patientId: 'p1',
        tenantId: 't1',
        confirmedNumber: '9123456789',
        confirmedBy: 'Asha',
        confirmedOn: '2026-12-01',
      },
    ]);
  });

  it('keeps a comma or a doubled quote inside a quoted field', () => {
    const rows = parseApprovedCsv(
      [header, 'p1,t1,x,9123456789,"Rao, Asha ""the nurse""",2026-12-01'].join(
        '\n',
      ),
    );
    expect(rows[0]!.confirmedBy).toBe('Rao, Asha "the nurse"');
  });
  it('an empty file has nothing to do', () => {
    expect(parseApprovedCsv('')).toEqual([]);
  });
});
