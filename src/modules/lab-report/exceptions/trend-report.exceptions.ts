import { HttpStatus } from '@nestjs/common';
import { KaltrosException } from '../../../common/exceptions/kaltros.exception';

/**
 * 409 — the opened report cannot show a Trend Report because it is not Result Done, Provisionally Approved,
 * Approved or Published (the Trend icon is hidden in every other status; this guards a direct API call).
 */
export class TrendReportNotAvailableException extends KaltrosException {
  constructor(reportId: string, status: string) {
    super(
      'TREND_REPORT_NOT_AVAILABLE',
      'The Trend Report is available only for Result Done, Provisionally Approved, Approved or Published reports',
      { reportId, status },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 409 — the opened report is not linked to a catalogue test (a branch-only test), so there is
 * no parameter list to build a trend from.
 */
export class TrendReportNoTestException extends KaltrosException {
  constructor(reportId: string) {
    super(
      'TREND_REPORT_NO_TEST',
      'This report is not linked to a catalogue test, so it has no Trend Report',
      { reportId },
      HttpStatus.CONFLICT,
    );
  }
}
