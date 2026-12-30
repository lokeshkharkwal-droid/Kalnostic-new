import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import { adoptRenamedGroups } from './utils/group-selection.util';
import { reopenedReportData } from './utils/reopened-report.util';

/** Edge cases written to find flaws. A failing case is a finding. */
const parse = (query: Record<string, string>) =>
  plainToInstance(ListLabReportsDto, query, {
    enableImplicitConversion: true,
  });

describe('worklist yes/no filters arrive as text in the address', () => {
  it.each(['urgent', 'outsource', 'homeCollection'] as const)(
    '%s=true means true',
    (name) => {
      expect(parse({ [name]: 'true' })[name]).toBe(true);
    },
  );

  it.each(['urgent', 'outsource', 'homeCollection'] as const)(
    '%s=false does not mean true',
    (name) => {
      expect(parse({ [name]: 'false' })[name]).not.toBe(true);
    },
  );
});

describe('adoptRenamedGroups: results with no group', () => {
  const row = (
    paramId: string,
    frozen: string | null,
    live: string | null,
  ) => ({
    paramId,
    frozen,
    live,
  });

  it('a group dissolved into "no group" keeps its empty result in the released group', () => {
    const out = adoptRenamedGroups([
      row('b1', 'B', null),
      row('b2', null, null),
    ]);
    expect(out.get('b2')?.from).toBe('B');
  });

  it('results released with no group and then grouped adopt nothing', () => {
    expect(
      adoptRenamedGroups([row('a1', '', 'New'), row('a2', null, 'New')]).size,
    ).toBe(0);
  });
});

describe('reopenedReportData: a NABL report', () => {
  it('keeps the counted time and only takes the end away', () => {
    const data = reopenedReportData({
      approvedAt: new Date(),
      publishedAt: new Date(),
      isNablTat: true,
    });
    expect(data).toMatchObject({ approvedAt: null, tatEndAt: null });
    expect(data).not.toHaveProperty('tatStartAt');
    expect(data).not.toHaveProperty('tatNetMinutes');
  });
});
