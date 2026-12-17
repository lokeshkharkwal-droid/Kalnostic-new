import { Injectable } from '@nestjs/common';
import {
  LabReportStatus,
  OrderStatus,
  Prisma,
  ResultType,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { getReferralPanelId } from '../../prisma/tenant-context';
import { TenantService } from '../tenant/tenant.service';
import { salutationLabel } from '../../common/utils/patient-label.util';
import { fullName } from './entities/lab-report.entity';
import { overlayFrozenParams } from './utils/frozen-content.util';
import { loadFrozenContent } from './utils/report-freeze.util';
import {
  ActiveBranchRequiredException,
  LabReportNotFoundException,
} from './exceptions/lab-report.exceptions';
import {
  TrendReportNoTestException,
  TrendReportNotAvailableException,
} from './exceptions/trend-report.exceptions';
import type {
  TrendCell,
  TrendColumn,
  TrendParameterResult,
  TrendResultsResponse,
  TrendTemplateParameter,
  TrendTemplateResponse,
} from './entities/trend-report.entity';
import {
  SAMPLES_NOT_USED_FOR_RESULT,
  TREND_HISTORY_STATUSES,
  buildTrendBand,
  compareTrendColumns,
  decideTrendPoint,
  isTrendOpenableStatus,
  pickColumnDate,
  rangeDiffersFromThisOrder,
  toTrendRange,
  type TrendRange,
} from './utils/trend-report.util';

/** The opened report with everything both endpoints need. */
interface OpenedReport {
  id: string;
  status: LabReportStatus;
  labTestId: string;
  patientId: string;
}

/** The parameter columns the trend reads (the order columns let live and removed rows be merged in Master Data order). */
const PARAMETER_SELECT = {
  id: true,
  parameterName: true,
  parameterCode: true,
  groupName: true,
  resultType: true,
  reportingUnit: true,
  sortOrder: true,
  notes: true,
  createdAt: true,
} satisfies Prisma.LabTestResultParamSelect;

/** One parameter row of the trend: `removed` = soft-deleted (or its test was deleted) but it still has results here. */
type TrendParameterRow = Prisma.LabTestResultParamGetPayload<{
  select: typeof PARAMETER_SELECT;
}> & { removed: boolean };

/**
 * The Trend Report on Test Entry: the history of one test's parameters for one patient.
 *
 * Read-only. The server decides every flag, plot value and band (see `utils/trend-report.util.ts`);
 * the screen only draws. Two endpoints so each Reload button can refresh its own part:
 * the template (the parameter rows) and the results (the columns).
 *
 * Scope of version 1: the history is the SAME branch copy of the test (`labTestId`) at the user's
 * ACTIVE branch, for the same patient, Approved or Published only. A branch copy of a test owns its
 * parameter ids, so results are matched by parameter id. Results of a sent (transferred) case or of
 * another branch are not mixed in; that needs the future permanent measurement key.
 */
@Injectable()
export class TrendReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantService: TenantService,
  ) {}

  /**
   * The table rows of the Trend Report: the opened report's test as configured now, plus the
   * patient and the lab's time zone. No results and no reference ranges.
   *
   * @param reportId the opened report
   * @param tenantId the caller's tenant
   * @param branchId the caller's active branch
   * @returns the parameter rows in Master Data order
   * @throws ActiveBranchRequiredException when there is no active branch
   * @throws LabReportNotFoundException when the report is not visible here
   * @throws TrendReportNotAvailableException when the report is not Result Done, Provisionally Approved, Approved or Published
   * @throws TrendReportNoTestException when the report has no catalogue test
   */
  async getTemplate(
    reportId: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<TrendTemplateResponse> {
    const { opened, patient } = await this.loadOpened(
      reportId,
      tenantId,
      branchId,
    );
    const [test, liveParameters, locale, frozen, readings] = await Promise.all([
      this.prisma.labTest.findFirst({
        // No `deletedAt` filter on purpose: a deleted test keeps its name for the history of its old reports.
        where: { id: opened.labTestId, tenantId },
        select: { testName: true, testDisplayName: true },
      }),
      this.loadParameters(opened, tenantId, branchId as string),
      this.tenantService.getLocale(tenantId),
      loadFrozenContent(this.prisma, tenantId, opened.id),
      this.prisma.labReportResultValue.findMany({
        where: { labReportId: opened.id, tenantId, deletedAt: null },
        select: { resultParamId: true, printSnapshot: true },
      }),
    ]);
    // The opened report is Approved or Published, so it is finished: its screen and print show the test name and each
    // parameter's name, group and order as they were when it was validated. The Trend rows are labelled the same way, so a
    // rename in Master Data after validation does not change them. An old report with no frozen copy (never back-filled)
    // keeps the live names, as the report screen does.
    const parameters = overlayFrozenParams(liveParameters, readings, {
      sortByFrozenOrder: true,
    });
    const liveTestName = test?.testDisplayName?.trim() || test?.testName || '';

    return {
      reportId: opened.id,
      // An empty frozen name falls back to the live one: a Trend header with no name would help nobody.
      testName: frozen?.testName?.trim() || liveTestName,
      patient: {
        name: fullName([
          salutationLabel(patient.salutation),
          patient.firstName,
          patient.middleName,
          patient.lastName,
        ]),
        uhid: patient.umId ?? null,
      },
      timezone: locale.timezone,
      parameters: parameters.map(toTemplateParameter),
    };
  }

  /**
   * The results of the Trend Report: one column per Approved or Published report of the same test
   * for the same patient (newest first, the opened report included), and for every parameter the
   * cell of each column and the chart band.
   *
   * @param reportId the opened report
   * @param tenantId the caller's tenant
   * @param branchId the caller's active branch
   * @returns the columns and, per parameter, its band and cells
   * @throws ActiveBranchRequiredException when there is no active branch
   * @throws LabReportNotFoundException when the report is not visible here
   * @throws TrendReportNotAvailableException when the report is not Result Done, Provisionally Approved, Approved or Published
   * @throws TrendReportNoTestException when the report has no catalogue test
   */
  async getResults(
    reportId: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<TrendResultsResponse> {
    const { opened } = await this.loadOpened(reportId, tenantId, branchId);
    const activeBranchId = branchId as string; // loadOpened already required it

    const parameters = await this.loadParameters(
      opened,
      tenantId,
      activeBranchId,
    );
    const paramIds = parameters.map((p) => p.id);

    const reports = await this.loadHistoryReports(
      opened,
      tenantId,
      activeBranchId,
    );
    const reportIds = reports.map((r) => r.id);

    const [values, collectedByReport] = await Promise.all([
      reportIds.length === 0 || paramIds.length === 0
        ? Promise.resolve([])
        : this.prisma.labReportResultValue.findMany({
            where: {
              tenantId,
              labReportId: { in: reportIds },
              resultParamId: { in: paramIds },
              deletedAt: null,
            },
            select: {
              labReportId: true,
              resultParamId: true,
              observed1: true,
              observed2: true,
              unit: true,
              referenceDisplay: true,
              referenceRangeId: true,
              flagOption: true,
            },
          }),
      this.loadCollectedAt(reports, tenantId),
    ]);

    // A saved range stays readable by id even after Master Data replaced it (the old row is only
    // soft-deleted), so no `deletedAt` filter here on purpose.
    const rangeIds = [
      ...new Set(
        values
          .map((v) => v.referenceRangeId)
          .filter((id): id is string => id != null),
      ),
    ];
    const rangeRows =
      rangeIds.length === 0
        ? []
        : await this.prisma.labTestReferenceRange.findMany({
            where: {
              id: { in: rangeIds },
              OR: [{ tenantId }, { tenantId: null }],
            },
            select: {
              id: true,
              paramId: true,
              lowerLimit: true,
              upperLimit: true,
              unit: true,
            },
          });
    const rangeById = new Map<string, TrendRange | null>(
      rangeRows.map((r) => [r.id, toTrendRange(r)]),
    );
    // Which parameter each saved range belongs to: a result is only judged against a range of its
    // OWN parameter (a range id of another parameter, saved by a stray client, is never used).
    const rangeParamById = new Map(rangeRows.map((r) => [r.id, r.paramId]));

    const columns = reports
      .map((r) => {
        const picked = pickColumnDate(
          collectedByReport.get(r.id) ?? [],
          r.orderDate,
        );
        return {
          reportId: r.id,
          isThisOrder: r.id === opened.id,
          date: picked.date,
          dateSource: picked.source,
          orderCode: r.orderCode,
          approvedAt: r.approvedAt,
        };
      })
      .sort((a, b) =>
        compareTrendColumns(
          { id: a.reportId, date: a.date, approvedAt: a.approvedAt },
          { id: b.reportId, date: b.date, approvedAt: b.approvedAt },
        ),
      );

    type ValueRow = (typeof values)[number];
    const valueByKey = new Map<string, ValueRow>();
    for (const v of values) {
      valueByKey.set(`${v.labReportId}|${v.resultParamId}`, v);
    }

    const resultParameters: TrendParameterResult[] = parameters.map((param) => {
      const rangeOf = (v: ValueRow): TrendRange | null =>
        v.referenceRangeId &&
        rangeParamById.get(v.referenceRangeId) === param.id
          ? (rangeById.get(v.referenceRangeId) ?? null)
          : null;
      // The unit a result was saved with. A result saved with no unit takes the unit of the range
      // saved with it (that range is a snapshot from the same moment); with neither, its unit is
      // UNKNOWN (null). It never takes the parameter's CURRENT unit: after a unit change in Master
      // Data that would relabel an old value (110 mg/dL shown as 110 mmol/L) and plot it with new ones.
      const unitOf = (v: ValueRow) =>
        blankToNull(v.unit) ?? blankToNull(rangeOf(v)?.unit);

      const openedValue = valueByKey.get(`${opened.id}|${param.id}`);
      const thisOrder = {
        range: openedValue ? rangeOf(openedValue) : null,
        unit: openedValue ? unitOf(openedValue) : null,
      };
      const { band, note } = buildTrendBand(thisOrder);

      const cells: Record<string, TrendCell> = {};
      for (const column of columns) {
        const v = valueByKey.get(`${column.reportId}|${param.id}`);
        if (!v) continue;
        const point = { range: rangeOf(v), unit: unitOf(v) };
        const decision = decideTrendPoint({
          resultType: param.resultType,
          observed1: v.observed1,
          unit: point.unit,
          flagOption: v.flagOption,
          range: point.range,
          referenceUnit: thisOrder.unit,
        });
        cells[column.reportId] = {
          observed1: v.observed1,
          observed2: v.observed2,
          unit: point.unit,
          referenceDisplay: v.referenceDisplay,
          ...decision,
          rangeDiffers:
            column.reportId !== opened.id &&
            rangeDiffersFromThisOrder(point, thisOrder),
        };
      }
      return { resultParamId: param.id, band, bandNote: note, cells };
    });

    return {
      reportId: opened.id,
      // So the screen can tag the "This order" column when it is not final (Result Done / Provisionally Approved).
      thisOrderStatus: opened.status,
      columns: columns.map(toColumn),
      parameters: resultParameters,
    };
  }

  /**
   * Load the opened report and check that it may show a Trend Report. The branch rule is the same
   * as the other single-report endpoints (the report must belong to the caller's active branch).
   */
  private async loadOpened(
    reportId: string,
    tenantId: string,
    branchId: string | null,
  ) {
    if (!branchId) throw new ActiveBranchRequiredException();
    const report = await this.prisma.labReport.findFirst({
      where: { id: reportId, tenantId, branchId, deletedAt: null },
      select: {
        id: true,
        status: true,
        labTestId: true,
        orderItem: {
          select: {
            deletedAt: true,
            order: {
              select: {
                patientId: true,
                referralPanelId: true,
                patient: {
                  select: {
                    salutation: true,
                    firstName: true,
                    middleName: true,
                    lastName: true,
                    umId: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!report) throw new LabReportNotFoundException(reportId);

    // A B2B Referring Panel session sees only its own panel's reports (404, never 403: a hidden
    // report must look like one that does not exist).
    const panelId = getReferralPanelId();
    if (panelId && report.orderItem.order.referralPanelId !== panelId) {
      throw new LabReportNotFoundException(reportId);
    }
    if (!isTrendOpenableStatus(report.status)) {
      throw new TrendReportNotAvailableException(report.id, report.status);
    }
    if (!report.labTestId) throw new TrendReportNoTestException(report.id);

    const opened: OpenedReport = {
      id: report.id,
      status: report.status,
      labTestId: report.labTestId,
      patientId: report.orderItem.order.patientId,
    };
    return { opened, patient: report.orderItem.order.patient };
  }

  /**
   * The test's parameters in the order Master Data configured them: the live ones, plus the REMOVED
   * ones (soft-deleted, or the whole test deleted) that this patient still has saved results for in
   * the history of this trend. A removed parameter keeps its old results visible; one with no result
   * for this patient is not listed.
   */
  private async loadParameters(
    opened: OpenedReport,
    tenantId: string,
    branchId: string,
  ): Promise<TrendParameterRow[]> {
    const live = await this.prisma.labTestResultParam.findMany({
      where: { labTestId: opened.labTestId, tenantId, deletedAt: null },
      select: PARAMETER_SELECT,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const removed = await this.loadRemovedParameters(
      opened,
      tenantId,
      branchId,
      live.map((p) => p.id),
    );
    if (removed.length === 0) {
      return live.map((p) => ({ ...p, removed: false }));
    }
    return [
      ...live.map((p) => ({ ...p, removed: false })),
      ...removed.map((p) => ({ ...p, removed: true })),
    ].sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }

  /**
   * The soft-deleted parameters of THIS test copy that have a saved result in the history this trend
   * shows (the same reports: this branch, this patient, Approved or Published, plus the opened one).
   * The parameter must belong to the opened report's own test copy, so no other test's rows can enter.
   */
  private async loadRemovedParameters(
    opened: OpenedReport,
    tenantId: string,
    branchId: string,
    liveIds: string[],
  ) {
    const rows = await this.prisma.labReportResultValue.findMany({
      where: {
        tenantId,
        deletedAt: null,
        resultParamId: { notIn: liveIds },
        labReport: this.historyWhere(opened, tenantId, branchId),
      },
      select: { resultParamId: true },
      distinct: ['resultParamId'],
    });
    const live = new Set(liveIds);
    const ids = rows.map((r) => r.resultParamId).filter((id) => !live.has(id));
    if (ids.length === 0) return [];
    return this.prisma.labTestResultParam.findMany({
      where: {
        id: { in: ids },
        labTestId: opened.labTestId,
        tenantId,
        deletedAt: { not: null },
      },
      select: PARAMETER_SELECT,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * Which reports make up the history: Approved or Published reports of the same branch copy of the
   * test for the same patient, and always the opened report itself. Reports whose order is cancelled
   * or deleted, or whose order item was removed, do not count. A B2B session is limited to its own panel.
   */
  private historyWhere(
    opened: OpenedReport,
    tenantId: string,
    branchId: string,
  ): Prisma.LabReportWhereInput {
    const panelId = getReferralPanelId();
    return {
      tenantId,
      branchId,
      deletedAt: null,
      OR: [
        // The report the user opened is always a column ("This order"), even if its order was
        // cancelled or its line removed afterwards: the user is looking at it right now.
        { id: opened.id },
        {
          labTestId: opened.labTestId,
          status: { in: [...TREND_HISTORY_STATUSES] },
          orderItem: {
            deletedAt: null,
            order: {
              patientId: opened.patientId,
              deletedAt: null,
              status: { not: OrderStatus.CANCELLED },
              ...(panelId ? { referralPanelId: panelId } : {}),
            },
          },
        },
      ],
    };
  }

  /**
   * Every Approved or Published report of the same branch copy of the test for the same patient,
   * and always the opened report itself. Other reports whose order is cancelled or deleted, or
   * whose order item was removed, do not count. A B2B session is limited to its own panel.
   */
  private async loadHistoryReports(
    opened: OpenedReport,
    tenantId: string,
    branchId: string,
  ) {
    const rows = await this.prisma.labReport.findMany({
      where: this.historyWhere(opened, tenantId, branchId),
      select: {
        id: true,
        approvedAt: true,
        orderItemId: true,
        labTestId: true,
        memberBranchLabTestId: true,
        orderItem: {
          select: { order: { select: { orderCode: true, orderDate: true } } },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      approvedAt: r.approvedAt,
      orderItemId: r.orderItemId,
      labTestId: r.labTestId,
      memberBranchLabTestId: r.memberBranchLabTestId,
      orderCode: r.orderItem.order.orderCode,
      orderDate: r.orderItem.order.orderDate,
    }));
  }

  /**
   * The collection times of each report's live samples, for the column date. For a panel member
   * the samples are narrowed to that member's test (the same rule the age check uses).
   */
  private async loadCollectedAt(
    reports: ReadonlyArray<{
      id: string;
      orderItemId: string;
      labTestId: string | null;
      memberBranchLabTestId: string | null;
    }>,
    tenantId: string,
  ): Promise<Map<string, Date[]>> {
    const out = new Map<string, Date[]>();
    if (reports.length === 0) return out;
    const links = await this.prisma.orderSampleTest.findMany({
      where: {
        tenantId,
        deletedAt: null,
        orderItemId: { in: [...new Set(reports.map((r) => r.orderItemId))] },
        // A sample that was deleted, cancelled, discarded or sent back for a repeat did not
        // produce the result, so its collection time is not the measurement date.
        sample: {
          is: {
            deletedAt: null,
            status: { notIn: [...SAMPLES_NOT_USED_FOR_RESULT] },
          },
        },
      },
      select: {
        orderItemId: true,
        labTestId: true,
        sample: { select: { collectedAt: true } },
      },
    });
    for (const report of reports) {
      const narrowToMember =
        !!report.memberBranchLabTestId && !!report.labTestId;
      const dates = links
        .filter(
          (l) =>
            l.orderItemId === report.orderItemId &&
            (!narrowToMember || l.labTestId === report.labTestId),
        )
        .map((l) => l.sample?.collectedAt ?? null)
        .filter((d): d is Date => d !== null);
      out.set(report.id, dates);
    }
    return out;
  }
}

function blankToNull(text: string | null | undefined): string | null {
  const t = (text ?? '').trim();
  return t === '' ? null : t;
}

function toTemplateParameter(p: {
  id: string;
  parameterName: string;
  parameterCode: string | null;
  groupName: string | null;
  resultType: ResultType;
  reportingUnit: string | null;
  removed: boolean;
}): TrendTemplateParameter {
  return {
    resultParamId: p.id,
    name: p.parameterName,
    code: p.parameterCode,
    groupName: p.groupName,
    resultType: p.resultType,
    unit: blankToNull(p.reportingUnit),
    isNumeric: p.resultType === ResultType.QUANTITATIVE,
    isRemoved: p.removed,
  };
}

function toColumn(c: {
  reportId: string;
  isThisOrder: boolean;
  date: Date;
  dateSource: TrendColumn['dateSource'];
  orderCode: string;
  approvedAt: Date | null;
}): TrendColumn {
  return {
    reportId: c.reportId,
    isThisOrder: c.isThisOrder,
    date: c.date.toISOString(),
    dateSource: c.dateSource,
    orderCode: c.orderCode,
    approvedAt: c.approvedAt ? c.approvedAt.toISOString() : null,
  };
}
