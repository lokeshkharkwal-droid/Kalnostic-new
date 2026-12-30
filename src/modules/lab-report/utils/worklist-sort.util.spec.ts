import { LabReportStatus } from '@prisma/client';
import {
  rankReportIds,
  reportStatusRank,
  viewerSampleIndexes,
  type WorklistSortValue,
} from './worklist-sort.util';

const values = (o: Record<string, WorklistSortValue[]>) =>
  new Map(Object.entries(o));

describe('rankReportIds', () => {
  it('sorts text both ways, ignoring capitals and reading numbers by size', () => {
    const v = values({ a: ['b-10'], b: ['B-2'], c: ['a-1'] });
    expect(rankReportIds(['a', 'b', 'c'], v, 'asc')).toEqual(['c', 'b', 'a']);
    expect(rankReportIds(['a', 'b', 'c'], v, 'desc')).toEqual(['a', 'b', 'c']);
  });

  it('sorts numbers by size, negatives first', () => {
    const v = values({ a: [30], b: [-5], c: [4] });
    expect(rankReportIds(['a', 'b', 'c'], v, 'asc')).toEqual(['b', 'c', 'a']);
  });

  it('puts a report with nothing to show last, whichever way it is sorted', () => {
    // null, blank text, an empty list and a missing entry are all "nothing to show"; 0 is a value
    const v = values({ none: [null], blank: [''], empty: [], zero: [0] });
    const ids = ['none', 'blank', 'empty', 'missing', 'zero'];
    const last = ['none', 'blank', 'empty', 'missing'];
    expect(rankReportIds(ids, v, 'asc')).toEqual(['zero', ...last]);
    expect(rankReportIds(ids, v, 'desc')).toEqual(['zero', ...last]);
  });

  it('keeps the order equal reports arrive in, both ways, so paging is stable', () => {
    const v = values({ x: ['Same'], y: ['same'], z: ['SAME'] });
    expect(rankReportIds(['z', 'x', 'y'], v, 'asc')).toEqual(['z', 'x', 'y']);
    expect(rankReportIds(['z', 'x', 'y'], v, 'desc')).toEqual(['z', 'x', 'y']);
  });

  it('a report with several samples is ranked by its first one ascending, its last one descending', () => {
    const v = values({ two: ['100', '300'], one: ['200'] });
    expect(rankReportIds(['one', 'two'], v, 'asc')).toEqual(['two', 'one']);
    expect(rankReportIds(['one', 'two'], v, 'desc')).toEqual(['two', 'one']);
  });

  it('does not change its input', () => {
    const ids = ['b', 'a'];
    rankReportIds(ids, values({ a: [1], b: [2] }), 'asc');
    expect(ids).toEqual(['b', 'a']);
  });
});

describe('reportStatusRank', () => {
  it('covers every status once, and Provisional sits between Result Done and Approved', () => {
    const ranks = Object.values(LabReportStatus).map(reportStatusRank);
    expect(ranks).not.toContain(-1);
    expect(new Set(ranks).size).toBe(ranks.length);
    const { RESULT_DONE, PROVISIONAL, APPROVED } = LabReportStatus;
    expect(reportStatusRank(PROVISIONAL)).toBe(
      reportStatusRank(RESULT_DONE) + 1,
    );
    expect(reportStatusRank(APPROVED)).toBe(reportStatusRank(PROVISIONAL) + 1);
  });
});

describe('viewerSampleIndexes', () => {
  it("picks the samples of the viewer's own branch", () => {
    expect(viewerSampleIndexes(['A', 'B', 'A'], 'A')).toEqual([0, 2]);
  });
  it('falls back to all of them when the viewer holds none, or has no branch', () => {
    expect(viewerSampleIndexes(['A', 'B'], 'C')).toEqual([0, 1]);
    expect(viewerSampleIndexes(['A', 'B'], null)).toEqual([0, 1]);
    expect(viewerSampleIndexes([], 'A')).toEqual([]);
  });
});
