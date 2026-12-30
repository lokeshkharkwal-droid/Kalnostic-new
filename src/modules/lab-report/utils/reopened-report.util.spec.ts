import { reopenedReportData } from './reopened-report.util';

/** D-08: what a report loses when it is opened for correction again. */
describe('reopenedReportData', () => {
  const at = new Date();

  it('changes nothing on a report that was never approved or published', () => {
    expect(
      reopenedReportData({
        approvedAt: null,
        publishedAt: null,
        isNablTat: false,
      }),
    ).toEqual({});
  });

  it('clears approval, publish, signatory and turnaround snapshot columns', () => {
    const data = reopenedReportData({
      approvedAt: at,
      publishedAt: at,
      isNablTat: false,
    });
    expect(Object.keys(data).length).toBeGreaterThan(0);
    expect(Object.values(data).every((v) => v === null)).toBe(true);
    expect(data).toMatchObject({
      approvedAt: null,
      approvedBy: null,
      publishedAt: null,
      publishedBy: null,
      signatoryAuthority1Id: null,
      tatStartAt: null,
      tatBand: null,
    });
  });

  it('keeps the NABL start and counted minutes, clearing only the end', () => {
    const data = reopenedReportData({
      approvedAt: at,
      publishedAt: null,
      isNablTat: true,
    });
    expect(data).toMatchObject({ approvedAt: null, tatEndAt: null });
    for (const kept of ['tatStartAt', 'tatNetMinutes', 'tatBand'])
      expect(data).not.toHaveProperty(kept);
  });
});
