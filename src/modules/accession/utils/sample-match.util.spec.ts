import { Prisma, SampleStatus } from '@prisma/client';
import { findSampleMismatches, identityOf, isAway } from './sample-match.util';

/**
 * "Does this tube still match the Sample Name its test asks for?" The tubes, the test's samples and the list entries are given;
 * the entries in `live` exist on the Sample Names list, any other id was deleted from it.
 */
interface TubeFx {
  id: string;
  name: string | null;
  nameId?: string | null;
  labTestId?: string | null;
  item?: string;
}
interface AskedFx {
  name: string | null;
  nameId?: string | null;
  labTestId?: string;
}

const check = async (
  tubes: TubeFx[],
  asked: AskedFx[],
  opts: { live?: string[]; deletedTest?: boolean; ids?: string[] } = {},
) => {
  const rows = tubes.map((t) => ({
    id: t.id,
    accessionNo: `ACC-${t.id}`,
    barcode: `B-${t.id}`,
    branchId: 'b1',
    orderId: 'o1',
    labTestId: t.labTestId === undefined ? 'lt1' : t.labTestId,
    status: SampleStatus.ACCEPTED,
    sampleNameId: t.nameId ?? null,
    sampleName: t.name,
    tests: [{ orderItemId: t.item ?? 'i1', testName: 'Glucose' }],
  }));
  const tx = {
    orderSample: {
      findMany: ({ where }: { where: { id?: { in: string[] } } }) =>
        Promise.resolve(
          where.id
            ? rows.filter((r) => where.id!.in.includes(r.id) && r.labTestId)
            : rows,
        ),
    },
    labTest: {
      findMany: () => Promise.resolve(opts.deletedTest ? [] : [{ id: 'lt1' }]),
    },
    labTestSample: {
      findMany: ({ where }: { where: { labTestId: { in: string[] } } }) =>
        Promise.resolve(
          asked
            .map((a, i) => ({
              id: `def-${i}`,
              labTestId: a.labTestId ?? 'lt1',
              sampleNameId: a.nameId ?? null,
              sampleName: a.name,
              sampleTypeId: null,
              sampleType: 'Type',
              containerType: null,
            }))
            .filter((d) => where.labTestId.in.includes(d.labTestId)),
        ),
    },
    sampleMasterEntry: {
      findMany: () => Promise.resolve((opts.live ?? []).map((id) => ({ id }))),
    },
  };
  const found = await findSampleMismatches(
    tx as unknown as Prisma.TransactionClient,
    't1',
    opts.ids ?? tubes.map((t) => t.id),
  );
  return Object.fromEntries(
    [...found].map(([id, m]) => [
      id,
      `${m.oldName} -> ${m.required.sampleName}`,
    ]),
  );
};

describe('findSampleMismatches', () => {
  it('a different Sample Name on the test is a mismatch, with the old and the new name', async () => {
    expect(
      await check([{ id: 's1', name: 'Serum-Gel' }], [{ name: 'WB-EDTA' }]),
    ).toEqual({
      s1: 'Serum-Gel -> WB-EDTA',
    });
  });

  it('the same name is a match, whatever the capitals or punctuation', async () => {
    expect(
      await check([{ id: 's1', name: 'serum gel' }], [{ name: 'Serum-Gel' }]),
    ).toEqual({});
  });

  it('a renamed or merged entry is still the same sample: the tube stays valid', async () => {
    expect(
      await check(
        [{ id: 's1', name: 'Serum (SST)', nameId: 'n1' }],
        [{ name: 'Serum-Gel', nameId: 'n1' }],
        { live: ['n1'] },
      ),
    ).toEqual({});
  });

  it('two live entries decide by entry; an entry that was deleted falls back to the text', async () => {
    const tube = [{ id: 's1', name: 'Serum', nameId: 'old' }];
    const asked = [{ name: 'Serum', nameId: 'new' }];
    expect(await check(tube, asked, { live: ['old', 'new'] })).toEqual({
      s1: 'Serum -> Serum',
    });
    expect(await check(tube, asked, { live: ['new'] })).toEqual({});
  });

  it.each([
    [
      'the tube has no Sample Name',
      [{ id: 's1', name: null }],
      [{ name: 'Serum' }],
      {},
    ],
    [
      'the test asks for no named sample',
      [{ id: 's1', name: 'Serum' }],
      [{ name: null }],
      {},
    ],
    [
      'the test was deleted',
      [{ id: 's1', name: 'Serum' }],
      [{ name: 'Urine' }],
      { deletedTest: true },
    ],
    [
      'the tube has no test',
      [{ id: 's1', name: 'Serum', labTestId: null }],
      [{ name: 'Urine' }],
      {},
    ],
  ])('no mismatch when %s', async (_n, tubes, asked, opts) => {
    expect(await check(tubes, asked, opts)).toEqual({});
  });

  it('a test with several samples: only the tube whose name was changed', async () => {
    expect(
      await check(
        [
          { id: 's1', name: 'Serum' },
          { id: 's2', name: 'Urine' },
        ],
        [{ name: 'Serum' }, { name: 'Stool' }],
      ),
    ).toEqual({ s2: 'Urine -> Stool' });
  });

  it('both names changed: each tube takes its own new sample, also when only one tube is asked about', async () => {
    const tubes = [
      { id: 's1', name: 'Serum' },
      { id: 's2', name: 'Urine' },
    ];
    const asked = [{ name: 'Plasma' }, { name: 'Stool' }];
    expect(await check(tubes, asked)).toEqual({
      s1: 'Serum -> Plasma',
      s2: 'Urine -> Stool',
    });
    expect(await check(tubes, asked, { ids: ['s2'] })).toEqual({
      s2: 'Urine -> Stool',
    });
  });

  it('a sample the test no longer needs is not a mismatch (every sample it asks for has its tube)', async () => {
    expect(
      await check(
        [
          { id: 's1', name: 'Serum' },
          { id: 's2', name: 'Urine' },
        ],
        [{ name: 'Serum' }],
      ),
    ).toEqual({});
  });

  it('the tubes of another order line of the same test do not count', async () => {
    expect(
      await check(
        [
          { id: 's1', name: 'Serum' },
          { id: 's2', name: 'Stool', item: 'i2' },
        ],
        [{ name: 'Stool' }],
      ),
    ).toEqual({ s1: 'Serum -> Stool' });
  });
});

it('identityOf labels the group by the new Sample Name', () => {
  const required = {
    labTestSampleId: 'd',
    sampleNameId: 'n',
    sampleName: 'Stool',
    sampleTypeId: null,
    sampleType: 'Faeces',
    containerType: null,
  };
  expect(identityOf(required)).toMatchObject({
    ...required,
    sampleGroupLabel: 'Stool',
  });
});

it('isAway: at, or received from, another branch or lab', () => {
  const at = (status: SampleStatus, sourceTransferId: string | null = null) =>
    isAway({ status, sourceTransferId });
  expect(at(SampleStatus.ACCEPTED)).toBe(false);
  expect(at(SampleStatus.ACCEPTED, 'tr')).toBe(true);
  expect(at(SampleStatus.SENT_INTERNAL)).toBe(true);
  expect(at(SampleStatus.OUTSOURCED)).toBe(true);
});
