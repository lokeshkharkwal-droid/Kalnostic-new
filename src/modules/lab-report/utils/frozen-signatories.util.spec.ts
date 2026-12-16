import { Prisma } from '@prisma/client';
import {
  loadFrozenSignatories,
  parseFrozenSignatories,
  unfrozenSignatoryFields,
  writeFrozenSignatories,
} from './frozen-signatories.util';

const AT = new Date('2026-12-15T10:00:00Z');
const signatory = {
  name: 'Dr A',
  designation: 'MD Pathology',
  registrationNumber: 'REG-1',
  qualification: 'MBBS, MD',
  certifications: 'NABL Authorized',
  signatureImage: 'dev/t1/2026/12/15/sign-ab12cd.png',
};
const approver = {
  name: 'Dr A',
  designation: 'MD Pathology',
  certifications: 'NABL Authorized',
  qualification: 'MBBS, MD',
  registrationNo: 'REG-1',
  signatureImage: 'dev/t1/2026/12/15/sign-ab12cd.png',
};

describe('parseFrozenSignatories', () => {
  it('returns the frozen block and approver when frozen', () => {
    const r = parseFrozenSignatories({
      signatories: [signatory],
      approver,
      signatoriesFrozenAt: AT,
    });
    expect(r).toEqual({ signatories: [signatory], approver, frozenAt: AT });
  });

  it('is null when not frozen (no timestamp), so print resolves live', () => {
    expect(
      parseFrozenSignatories({
        signatories: [signatory],
        approver,
        signatoriesFrozenAt: null,
      }),
    ).toBeNull();
    expect(
      parseFrozenSignatories({
        signatories: null,
        approver: null,
        signatoriesFrozenAt: null,
      }),
    ).toBeNull();
  });

  it('a frozen report with no doctor keeps an empty block and a null approver (not "live")', () => {
    const r = parseFrozenSignatories({
      signatories: [],
      approver: null,
      signatoriesFrozenAt: AT,
    });
    expect(r).toEqual({ signatories: [], approver: null, frozenAt: AT });
  });

  it('a USER signatory (name and designation only) round-trips', () => {
    const user = { name: 'Priya', designation: 'Lab Manager' };
    const r = parseFrozenSignatories({
      signatories: [user],
      approver: null,
      signatoriesFrozenAt: AT,
    });
    expect(r?.signatories).toEqual([user]);
  });

  it.each<[string, unknown, unknown]>([
    ['signatories is not an array', { name: 'x' }, null],
    ['a signatory has no name', [{ designation: 'x' }], null],
    ['a signatory field is not text', [{ name: 'x', designation: 5 }], null],
    ['a signatory is not an object', ['x'], null],
    ['approver is not an object', [signatory], 'Dr A'],
    ['approver misses a field', [signatory], { name: 'Dr A' }],
  ])(
    'damaged JSON (%s) is treated as not frozen, never a partial block',
    (_l, signatories, appr) => {
      expect(
        parseFrozenSignatories({
          signatories,
          approver: appr,
          signatoriesFrozenAt: AT,
        }),
      ).toBeNull();
    },
  );
});

describe('writeFrozenSignatories', () => {
  const build = (count: number) => {
    const updateMany = jest.fn().mockResolvedValue({ count });
    const tx = { labReportFrozenContent: { updateMany } };
    return { tx: tx as unknown as Prisma.TransactionClient, updateMany };
  };

  it('writes onto the existing LIVE row of this report and tenant only', async () => {
    const m = build(1);
    const ok = await writeFrozenSignatories(
      m.tx,
      't1',
      'r1',
      { signatories: [signatory], approver },
      AT,
    );
    expect(ok).toBe(true);
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { labReportId: 'r1', tenantId: 't1', deletedAt: null },
      data: {
        signatories: [signatory],
        approver,
        signatoriesFrozenAt: AT,
      },
    });
  });

  it('never creates a row: an old report with no row stays "not frozen" (returns false)', async () => {
    const m = build(0);
    const ok = await writeFrozenSignatories(
      m.tx,
      't1',
      'r1',
      { signatories: [signatory], approver },
      AT,
    );
    expect(ok).toBe(false);
    expect(m.updateMany).toHaveBeenCalledTimes(1);
  });

  it('a null approver is stored as SQL NULL, not the JSON text "null"', async () => {
    const m = build(1);
    await writeFrozenSignatories(
      m.tx,
      't1',
      'r1',
      { signatories: [], approver: null },
      AT,
    );
    const call = m.updateMany.mock.calls[0] as unknown as [
      { data: { approver: unknown } },
    ];
    expect(call[0].data.approver).toBe(Prisma.DbNull);
  });
});

describe('loadFrozenSignatories', () => {
  it('reads the live row of this report and tenant and parses it', async () => {
    const findFirst = jest.fn().mockResolvedValue({
      signatories: [signatory],
      approver,
      signatoriesFrozenAt: AT,
    });
    const r = await loadFrozenSignatories(
      { labReportFrozenContent: { findFirst } } as never,
      't1',
      'r1',
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { labReportId: 'r1', tenantId: 't1', deletedAt: null },
      select: { signatories: true, approver: true, signatoriesFrozenAt: true },
    });
    expect(r?.signatories).toEqual([signatory]);
  });

  it('no row = null (old report: print resolves live)', async () => {
    const r = await loadFrozenSignatories(
      {
        labReportFrozenContent: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      } as never,
      't1',
      'r1',
    );
    expect(r).toBeNull();
  });
});

describe('unfrozenSignatoryFields', () => {
  it('clears all three columns (a revived row starts with no signatories)', () => {
    expect(unfrozenSignatoryFields()).toEqual({
      signatories: Prisma.DbNull,
      approver: Prisma.DbNull,
      signatoriesFrozenAt: null,
    });
  });
});
