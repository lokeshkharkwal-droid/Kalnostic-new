import type { ResultType } from '@prisma/client';
import type {
  ColumnDateSource,
  FlagNote,
  PlotNote,
  SignedOperator,
  TrendBand,
  TrendFlagKind,
} from '../utils/trend-report.util';

/** One parameter row of the Trend Report table (from the opened report's test, as configured now, plus its removed parameters that still have results). */
export interface TrendTemplateParameter {
  resultParamId: string;
  name: string;
  code: string | null;
  groupName: string | null;
  resultType: ResultType;
  /** The parameter's reporting unit as configured now (the table shows the unit saved with each result). */
  unit: string | null;
  /** True for a QUANTITATIVE parameter: the only kind that gets a chart and a system flag. */
  isNumeric: boolean;
  /**
   * True when the parameter was removed from the test (or the whole test was deleted) but this patient
   * still has saved results for it in this history. Its old results stay visible.
   */
  isRemoved: boolean;
}

/** `GET /lab-reports/:id/trend-report/template`: the table rows, with no results and no ranges. */
export interface TrendTemplateResponse {
  reportId: string;
  testName: string;
  patient: { name: string; uhid: string | null };
  /** The lab's IANA time zone: every date is shown on this clock. */
  timezone: string;
  parameters: TrendTemplateParameter[];
}

/** One column of the Trend Report table: one report. */
export interface TrendColumn {
  reportId: string;
  isThisOrder: boolean;
  /** The measuring instant (earliest sample collection, else the order date), ISO 8601. */
  date: string;
  dateSource: ColumnDateSource;
  orderCode: string;
  approvedAt: string | null;
}

/** What one report shows for one parameter. A column with no cell for a parameter has no result. */
export interface TrendCell {
  observed1: string | null;
  observed2: string | null;
  unit: string | null;
  referenceDisplay: string | null;
  flag: TrendFlagKind | null;
  flagNote: FlagNote | null;
  manual: 'HIGHLIGHT' | 'NOT_HIGHLIGHT' | null;
  plot: { value: number; bound: SignedOperator | null } | null;
  plotNote: PlotNote | null;
  /** This result's saved range has other limits or another unit than the opened report's. */
  rangeDiffers: boolean;
}

/** One parameter of the results response. */
export interface TrendParameterResult {
  resultParamId: string;
  /** The band behind the chart: the opened report's saved range; null with `bandNote` when it cannot be drawn. */
  band: TrendBand | null;
  bandNote: 'NO_RANGE' | 'UNIT_MISMATCH' | null;
  /** Results keyed by report id (a column with no result for this parameter is simply absent). */
  cells: Record<string, TrendCell>;
}

/** `GET /lab-reports/:id/trend-report/results`: the history, newest column first. */
export interface TrendResultsResponse {
  reportId: string;
  /** The status of the opened report (`RESULT_DONE`, `PROVISIONAL`, `APPROVED` or `PUBLISHED`). */
  thisOrderStatus: string;
  columns: TrendColumn[];
  parameters: TrendParameterResult[];
}
