import { ToBoolean } from '../../../common/decorators/to-boolean.decorator';
import { IsRealCalendarDate } from '../../../common/validators/is-real-calendar-date.validator';
import { LabReportStatus, SampleStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  ORDER_REPORT_STATUSES,
  type OrderReportStatus,
} from '../../../common/utils/derive-report-status.util';
import type { SortDirection } from '../../accession/utils/transfer-sort.util';
import { WORKLIST_SORT_KEYS } from '../utils/worklist-sort.util';
import type { WorklistSortKey } from '../utils/worklist-sort.util';
import {
  BRANCH_OR_ALL_MESSAGE,
  BRANCH_OR_ALL_PATTERN,
} from './worklist-branch-query.dto';

/** Source pill (LABORATORY.docx §1.1 element 2, §3.2). */
export type ReportSource = 'ALL' | 'IN_HOUSE' | 'OUTSOURCE';

/**
 * Query params for the Reporting Worklist (`GET /lab-reports`) and its live
 * counts sibling (`GET /lab-reports/counts`, same filters minus `status`).
 * `branchId` defaults to the caller's active branch; an explicit value is
 * validated against the branches the caller is authorised for (see
 * `TechnicianBranchAccessService.resolveScope`).
 */
export class ListLabReportsDto {
  @IsOptional()
  @IsEnum(LabReportStatus)
  status?: LabReportStatus;

  /**
   * Branch selection (LABORATORY.docx §3.1): omitted = the caller's own branch
   * (the default); a branch id = that branch only; `all` = "All Branches", i.e.
   * every branch the caller is authorised for through branch access +
   * Technician-module access — never the whole tenant. A branch outside that set
   * is refused. Resolved in the controller (see `TechnicianBranchAccessService`).
   */
  @IsOptional()
  @Matches(BRANCH_OR_ALL_PATTERN, { message: BRANCH_OR_ALL_MESSAGE })
  branchId?: string;

  @IsOptional()
  @IsIn(['ALL', 'IN_HOUSE', 'OUTSOURCE'])
  source?: ReportSource;

  /**
   * Case-insensitive match against the patient name, order id, test / panel name,
   * referral panel, or the sample barcode. At most 50 characters (as in Accession).
   */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  search?: string;

  @IsOptional()
  @IsDateString()
  @IsRealCalendarDate()
  dateFrom?: string;

  @IsOptional()
  @IsDateString()
  @IsRealCalendarDate()
  dateTo?: string;

  @IsOptional()
  @IsUUID()
  referredByDoctorId?: string;

  @IsOptional()
  @IsUUID()
  referralPanelId?: string;

  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @IsOptional()
  @IsUUID()
  branchLabPanelId?: string;

  @IsOptional()
  @IsUUID()
  branchLabTestId?: string;

  /**
   * "Category" filter — reports whose test sits in this category (the tenant test's
   * or a branch copy's category, the same rule as the Accession lists). A panel's
   * member report is judged by its own test.
   */
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  /** "Sub-category" filter — same rule as `categoryId`, on the test's sub-category. */
  @IsOptional()
  @IsUUID()
  subCategoryId?: string;

  /**
   * "Internal Ref. Center" filter — the collection-centre branch the report came from: its order was registered
   * at that branch, or one of its samples was sent from it on an internal transfer.
   */
  @IsOptional()
  @IsUUID()
  internalCenterId?: string;

  /**
   * "External Ref. Center" filter — the partner lab (name, as typed in Accession) a sample of the report was
   * forwarded to on an external transfer. Matched as a whole name, ignoring upper / lower case.
   */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  externalCenterName?: string;

  /**
   * "Outsource Center" filter — the Outsource Center chosen on the order line, or the one a sample was outsourced
   * to later from Accession.
   */
  @IsOptional()
  @IsUUID()
  outsourceCenterId?: string;

  /**
   * "Order Status" filter — the ORDER's overall reporting progress, the Order Console's
   * "Order Status" (Pending, Partially Completed, Completed, Approved, Published), derived from
   * every test of the order by `deriveReportStatus`. Distinct from `status`, which is one
   * report's own status.
   */
  @IsOptional()
  @IsIn(ORDER_REPORT_STATUSES)
  orderStatus?: OrderReportStatus;

  /**
   * Patient Entry's "this patient's other tests in the same status" view —
   * a real server-side filter, matching the reference project's own
   * `patient_id` query param on its Report Console (`order.customer_id`
   * equality). Callers should pair this with `status` to reproduce "same
   * status" scoping; this filter alone just narrows to one patient.
   */
  @IsOptional()
  @IsUUID()
  patientId?: string;

  /**
   * Patient Entry modal's "all tests of this order" view — narrows to a single
   * order's reports regardless of status (via `OrderItem.orderId`). Unlike the
   * status-scoped worklist, this returns every report the order has so the modal
   * can show the full test set with the source panel's status sorted first.
   */
  @IsOptional()
  @IsUUID()
  orderId?: string;

  /**
   * "All Sample Status" filter (LABORATORY.docx §3.1) — the real Accession
   * sample-lifecycle enum, matching what `LabReportWorklistRow.sampleStatuses`
   * already returns (see `LabReportService.attachSampleStatuses`). Narrows to
   * reports where at least one linked `OrderSample` has this status.
   */
  @IsOptional()
  @IsEnum(SampleStatus)
  sampleStatus?: SampleStatus;

  @IsOptional()
  @IsBoolean()
  @ToBoolean()
  outsource?: boolean;

  @IsOptional()
  @IsBoolean()
  @ToBoolean()
  urgent?: boolean;

  @IsOptional()
  @IsBoolean()
  @ToBoolean()
  homeCollection?: boolean;

  /**
   * Sort the list (`GET /lab-reports`) by a column, over every matching report before the page is cut.
   * Absent = newest first. Ignored by `counts` and `tat/summary`, which share this query.
   */
  @IsOptional()
  @IsIn(WORKLIST_SORT_KEYS)
  sortBy?: WorklistSortKey;

  /** Sort direction; defaults to `asc`. Reports with no value in the column are always last. */
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: SortDirection;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  @Type(() => Number)
  limit?: number;
}
