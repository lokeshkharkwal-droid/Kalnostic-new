import { Prisma, TransferKind, TransferStatus } from '@prisma/client';
import {
  externalCenterWhere,
  internalCenterWhere,
  normalizePartnerName,
  outsourceCenterWhere,
  reportDateWhere,
} from './worklist-report-filters.util';

type Where = Prisma.LabReportWhereInput;

/** The two alternatives (`OR`) every rule here is made of; fails when a rule has some other shape. */
const orOf = (w: Where | undefined): [Where, Where] => {
  const [first, second] = w?.OR ?? [];
  if (!first || !second) throw new Error('expected a rule of two alternatives');
  return [first, second];
};

/** The live samples of an order line a rule looks at (`some` / `none` of `orderSampleTests`). */
const sampleTests = (w: Where, quantifier: 'some' | 'none') =>
  (
    w.orderItem as {
      orderSampleTests: Record<string, Prisma.OrderSampleTestWhereInput>;
    }
  ).orderSampleTests[quantifier];

describe('reportDateWhere (the worklist date range)', () => {
  it('no bounds, or blank ones: no rule', () => {
    expect(reportDateWhere()).toBeUndefined();
    expect(reportDateWhere('', '')).toBeUndefined();
  });

  it('is two alternatives: collected in the range, OR nothing collected and the order date in the range', () => {
    const rule = reportDateWhere('2026-12-01', '2026-12-08');
    expect(orOf(rule)).toHaveLength(2);
  });

  it('first alternative: a live sample of the report was collected inside the range (whole days)', () => {
    const [collected] = orOf(reportDateWhere('2026-12-01', '2026-12-08'));
    expect(sampleTests(collected, 'some')).toEqual({
      deletedAt: null,
      sample: {
        deletedAt: null,
        collectedAt: {
          gte: new Date('2026-12-01T00:00:00.000Z'),
          // the end day is included in full: up to (not including) the next day
          lt: new Date('2026-12-09T00:00:00.000Z'),
        },
      },
    });
  });

  it('second alternative: only a report with NO collected sample falls back to the order date', () => {
    const [, fallback] = orOf(reportDateWhere('2026-12-01', '2026-12-08'));
    const [noneCollected, onOrderDate] = fallback.AND as [Where, Where];
    expect(sampleTests(noneCollected, 'none')).toEqual({
      deletedAt: null,
      sample: { deletedAt: null, collectedAt: { not: null } },
    });
    expect(onOrderDate).toEqual({
      orderItem: {
        order: {
          orderDate: {
            gte: new Date('2026-12-01T00:00:00.000Z'),
            lte: new Date('2026-12-08T00:00:00.000Z'),
          },
        },
      },
    });
  });

  it('a one-sided range keeps the other side open', () => {
    const [collected, fallback] = orOf(reportDateWhere('2026-12-05'));
    expect(sampleTests(collected, 'some')).toMatchObject({
      sample: { collectedAt: { gte: new Date('2026-12-05T00:00:00.000Z') } },
    });
    expect(JSON.stringify(sampleTests(collected, 'some'))).not.toContain(
      '"lt"',
    );
    expect(JSON.stringify(fallback)).not.toContain('"lte"');

    const [onlyEnd] = orOf(reportDateWhere(undefined, '2026-12-05'));
    expect(JSON.stringify(sampleTests(onlyEnd, 'some'))).not.toContain('"gte"');
  });
});

describe('outsourceCenterWhere', () => {
  it('matches the center on the order line OR an Accession OUTSOURCE transfer of a live sample', () => {
    const [onLine, viaTransfer] = orOf(outsourceCenterWhere('oc1'));
    expect(onLine).toEqual({ orderItem: { outsourceCenterId: 'oc1' } });
    expect(sampleTests(viaTransfer, 'some')).toEqual({
      deletedAt: null,
      sample: {
        deletedAt: null,
        transfers: {
          some: {
            deletedAt: null,
            kind: TransferKind.OUTSOURCE,
            transferStatus: {
              notIn: [TransferStatus.REJECTED, TransferStatus.REPEAT],
            },
            outsourceCenterId: 'oc1',
          },
        },
      },
    });
  });
});

describe('internalCenterWhere', () => {
  it('matches an order registered at the collection centre OR a sample sent from it on an INTERNAL transfer', () => {
    const [registeredThere, sentFromThere] = orOf(internalCenterWhere('cc1'));
    expect(registeredThere).toEqual({
      orderItem: { order: { branchId: 'cc1' } },
    });
    expect(sampleTests(sentFromThere, 'some')).toEqual({
      deletedAt: null,
      sample: {
        deletedAt: null,
        transfers: {
          some: {
            deletedAt: null,
            kind: TransferKind.INTERNAL,
            transferStatus: {
              notIn: [TransferStatus.REJECTED, TransferStatus.REPEAT],
            },
            originBranchId: 'cc1',
          },
        },
      },
    });
  });
});

describe('externalCenterWhere', () => {
  it('matches a current sample forwarded on an EXTERNAL transfer to one of the stored partner names, exactly', () => {
    expect(
      sampleTests(
        externalCenterWhere(['PathKind - Gurugram', ' pathkind ']),
        'some',
      ),
    ).toEqual({
      deletedAt: null,
      sample: {
        deletedAt: null,
        transfers: {
          some: {
            deletedAt: null,
            kind: TransferKind.EXTERNAL,
            transferStatus: {
              notIn: [TransferStatus.REJECTED, TransferStatus.REPEAT],
            },
            // an exact list, never a pattern: % and _ in a name are ordinary characters
            externalPartnerName: { in: ['PathKind - Gurugram', ' pathkind '] },
          },
        },
      },
    });
  });

  it('an empty name list is a rule that matches nothing, not "any partner"', () => {
    const rule = externalCenterWhere([]);
    expect(JSON.stringify(rule)).toContain('"in":[]');
  });
});

describe('normalizePartnerName', () => {
  it('ignores edge spaces and letter case', () => {
    expect(normalizePartnerName('  PathKind - Gurgaon ')).toBe(
      'pathkind - gurgaon',
    );
  });

  it('treats a precomposed and a decomposed accent as one name', () => {
    expect(normalizePartnerName('Caf\u00e9 Lab')).toBe(
      normalizePartnerName('Cafe\u0301 Lab'),
    );
  });

  it('keeps % _ and \\ as they are (they are not wildcards here)', () => {
    expect(normalizePartnerName('100% City_Lab\\x')).toBe('100% city_lab\\x');
    expect(normalizePartnerName('City_Lab')).not.toBe(
      normalizePartnerName('CityXLab'),
    );
  });
});

describe('reportDateWhere in the lab time zone', () => {
  it('a plain day is the lab day: 08/12 in IST starts at 07/12 18:30 UTC', () => {
    const [collected] = orOf(
      reportDateWhere('2026-12-08', '2026-12-08', 'Asia/Kolkata'),
    );
    expect(sampleTests(collected, 'some')).toEqual({
      deletedAt: null,
      sample: {
        deletedAt: null,
        collectedAt: {
          gte: new Date('2026-12-07T18:30:00.000Z'),
          lt: new Date('2026-12-08T18:30:00.000Z'),
        },
      },
    });
  });

  it('a collection at 08/12 00:30 IST falls inside the 08/12 range and outside 07/12', () => {
    const at = new Date('2026-12-07T19:00:00.000Z').getTime(); // 08/12 00:30 IST
    const bounds = (day: string) => {
      const [c] = orOf(reportDateWhere(day, day, 'Asia/Kolkata'));
      return (
        sampleTests(c, 'some') as {
          sample: { collectedAt: { gte: Date; lt: Date } };
        }
      ).sample.collectedAt;
    };
    const dec8 = bounds('2026-12-08');
    const dec7 = bounds('2026-12-07');
    expect(at >= dec8.gte.getTime() && at < dec8.lt.getTime()).toBe(true);
    expect(at >= dec7.gte.getTime() && at < dec7.lt.getTime()).toBe(false);
  });

  it('the order-date fallback is a calendar day and does not move with the zone', () => {
    const [, fallback] = orOf(
      reportDateWhere('2026-12-08', '2026-12-08', 'Asia/Kolkata'),
    );
    const [, onOrderDate] = fallback.AND as [Where, Where];
    expect(onOrderDate).toEqual({
      orderItem: {
        order: {
          orderDate: {
            gte: new Date('2026-12-08T00:00:00.000Z'),
            lte: new Date('2026-12-08T00:00:00.000Z'),
          },
        },
      },
    });
  });

  it('a value that carries a time stays a precise instant', () => {
    const [collected] = orOf(
      reportDateWhere('2026-12-08T10:00:00.000Z', undefined, 'Asia/Kolkata'),
    );
    expect(sampleTests(collected, 'some')).toMatchObject({
      sample: { collectedAt: { gte: new Date('2026-12-08T10:00:00.000Z') } },
    });
  });
});
