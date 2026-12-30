import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PDFDocument } from 'pdf-lib';
import {
  AbnormalFlag,
  AgeType,
  LabReportHistory,
  LabReportNoteCategory,
  LabReportStatus,
  LabReportFreezeSource,
  LabReportVersionEndState,
  MessagingChannel,
  OrderStatus,
  ParameterType,
  PersonMappingType,
  Prisma,
  RecipientType,
  ReRunSampleMode,
  ResultFlagOption,
  ResultValueSource,
  SampleStatus,
  TransferKind,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { calendarDayIn, exactBirthDate } from '../../common/utils/age-dob.util';
import { PaginatedResult, paginated } from '../../common/dto/response.dto';
import { ReferralPanelAccessDeniedException } from '../../common/exceptions/referral-panel-access.exception';
import { ValidationException } from '../../common/exceptions/kaltros.exception';
import {
  ABNORMAL_FLAG_LABELS,
  baseStyleOf,
  HIGHLIGHT_FALLBACK_STYLE,
  isHighLowStyle,
} from '../../common/utils/abnormal-flag.util';
import { getReferralPanelId } from '../../prisma/tenant-context';
import {
  genderLabel,
  salutationLabel,
  patientPrintAgeDisplay,
  sampleSourceLabel,
  toBranchLocalInstant,
  formatReportDateTime,
  formatOrderPrintDate,
  formatOrderPrintDateTime,
  emptyNoteCounts,
  labReportNotesForOrdersWhere,
  resolveReportLabels,
  type NoteCounts,
} from '../../common/utils';
import {
  recomputeAfterMachineValues,
  recomputeCalculatedValues,
} from './utils/recompute-calculated-values';
import { lockReportRows } from './utils/report-row-lock.util';
import { definitionFingerprint } from './utils/definition-fingerprint.util';
import { TenantService } from '../tenant/tenant.service';
import { UserDepartmentScopeService } from '../department/user-department-scope.service';
import { ReferralCreditService } from '../referral-credit/referral-credit.service';
import { AppointmentService } from '../appointment/appointment.service';
import { CommunicationRecipientNotAllowedException } from '../referral-credit/referral-credit.exceptions';
import {
  ShareService,
  type ShareRecipient,
  type ShareTagContext,
} from '../communication/services/share.service';
import { LAB_REPORT_SHARED_IAM_VERB } from '../communication/entities/communication-log.entity';
import {
  ShareOrderReportDto,
  ShareAllOrderReportDto,
  ShareAllResult,
  ShareChannelResult,
  ShareInfo,
} from './dto/share-order-report.dto';
import { ListLabReportsDto } from './dto/list-lab-reports.dto';
import { ClearGroupResultsDto } from './dto/clear-group-results.dto';
import { UpsertResultValuesDto } from './dto/upsert-result-values.dto';
import { ReferenceRangeQueryDto } from './dto/reference-range-query.dto';
import { ReferenceRangeMethodsQueryDto } from './dto/reference-range-methods-query.dto';
import { ReferenceRangeCandidatesQueryDto } from './dto/reference-range-candidates-query.dto';
import {
  CreateLabReportNoteDto,
  ListLabReportNotesDto,
  PLAIN_NOTE_CATEGORIES,
} from './dto/lab-report-note.dto';
import { PdfReportTemplateService } from '../pdf-report-template/pdf-report-template.service';
import { PdfTemplateConfigService } from '../pdf-report-template/pdf-template-config.service';
import {
  escapeHtml,
  escapeHtmlKeepLines,
  toText,
} from '../pdf-report-template/services/pdf-document.util';
import { observedValueHtml } from './utils/print-value.util';
import type { PdfReportTemplateType } from '../pdf-report-template/constants/pdf-report-template-types.constant';
import {
  DEFAULT_NOTES_PRINT_SWITCHES,
  NotesPrintSwitches,
  TechnicianSettingsService,
} from '../technician-settings/technician-settings.service';
import { UpdateContentSectionsDto } from './dto/update-content-sections.dto';
import { UpdateNotePrintSectionsDto } from './dto/update-note-print-sections.dto';
import {
  excludedSectionsToApply,
  NoteSectionKey,
  normaliseNoteSections,
  NotesSwitchCache,
  notesSelectableFor,
  reportKindOfItem,
} from './utils/note-sections.util';
import { labPanelTags } from './utils/lab-panel-tag.util';
import { effectiveParameterNoteHtml } from './utils/parameter-note.util';
import { UpdateOverallResultDto } from './dto/update-overall-result.dto';
import { UpdateParameterNoteDto } from './dto/update-parameter-note.dto';
import { OverallResultTemplateService } from '../overall-result-template/overall-result-template.service';
import {
  GeneratePdfDto,
  SigningAuthorityDto,
} from '../pdf-report-template/dto/generate-pdf.dto';
import {
  LAB_REPORT_ALLOWED_FROM,
  LAB_REPORT_RESULT_EDIT_STATUSES,
  LAB_REPORT_DETAIL_INCLUDE,
  LAB_REPORT_LIST_INCLUDE,
  LabReportContentSections,
  LabReportDetailApiResponse,
  LabReportDetailWithContent,
  LabReportListRow,
  LabReportNotesPrint,
  LabReportOverallResult,
  LabReportParameterNote,
  LabReportResultParam,
  LabReportSignatoryCandidate,
  LabReportSignatoryCandidatesResponse,
  LabReportStatusCounts,
  LabReportTransitionAction,
  LabReportWorklistRow,
  SIGNING_DOCTOR_SELECT,
  doctorCertifications,
  doctorQualification,
  WorklistTat,
  fullName,
  toWorklistRow,
  worklistDepartmentId,
  worklistTest,
} from './entities/lab-report.entity';
import {
  LabReportOption,
  LabReportOptions,
} from './entities/lab-report-options.entity';
import { resolveActorNames } from './entities/worklist.entity';
import { ApproveReportDto } from './dto/approve-report.dto';
import { ReleaseProvisionalDto } from './dto/release-provisional.dto';
import { UpdateProvisionalResultsDto } from './dto/update-provisional-results.dto';
import {
  ActiveBranchRequiredException,
  InvalidLabReportTransitionException,
  InvalidSignatoryAuthorityException,
  LabReportLockedException,
  LabReportRerunNotAllowedException,
  LabReportRerunRequiredException,
  LabReportPrintOrderCancelledException,
  LabReportPrintItemRemovedException,
  LabReportPrintNotApprovedForPanelException,
  LabReportSampleMissingException,
  LabReportGroupNotCheckedException,
  LabReportGroupNotFoundException,
  LabReportGroupRenamedException,
  LabReportNoValueInPrintedGroupException,
  LabReportNothingToChangeException,
  LabReportStaleGroupSelectionException,
  LabReportResultsRequiredException,
  LabReportResultsNotEditableException,
  LabReportOverallResultNotEditableException,
  LabReportParameterNoteNotEditableException,
  LabReportNotesRequiredException,
  LabReportNotFoundException,
  LabReportVersionNotFoundException,
  ProvisionalReleaseConflictException,
  ProvisionalUpdateConflictException,
  LabReportUpdateResultsNotAllowedException,
  ProvisionalReportNotAllowedException,
  LabReportValueChangedException,
  LabReportDefinitionChangedException,
  LabTestCatalogueMissingException,
  InvalidReferenceRangeException,
  InvalidResultParamException,
  LabReportAlreadyLockedException,
  LabReportNotLockedException,
  NoActivePrintTemplateException,
  OrderReportsNotFoundException,
  ReportingWindowClosedException,
  AbnormalStyleChangeNotAllowedException,
  WorklistOrderStatusRangeTooWideException,
} from './exceptions/lab-report.exceptions';
import {
  abnormalFlagStyle,
  resolvePrintStyle,
  candidateAgeMatch,
  candidateAgeRank,
  compareRangeCandidates,
  type ExactAge,
  genderMatches,
  type RangeLimits,
  sortRangesByAgeSpecificity,
  toRangeLimits,
} from './utils/reference-range.util';
import {
  parseResultPrintSnapshot,
  ResultPrintSnapshot,
} from './utils/print-snapshot.util';
import {
  clearReportFreeze,
  freezeReport,
  FreezeMode,
  loadFrozenContent,
} from './utils/report-freeze.util';
import {
  loadFrozenSignatories,
  writeFrozenSignatories,
} from './utils/frozen-signatories.util';
import {
  AUDITED_READING_SELECT,
  PRINT_READING_SELECT,
  PROVISIONAL_VERSION_UPDATED_ACTION,
  RESULT_EDITED_AFTER_VALIDATION_ACTION,
  collectEditsAfterValidation,
  collectPrintChoiceChanges,
  describeTextCorrection,
  provisionalCorrectionWording,
  readingsNeedingNewSnapshot,
  RESULTS_CLEARED_BY_RERUN,
  RESULTS_CLEARED_FOR_REPEAT,
  describeResultsClearedByRerun,
} from './utils/result-edit-after-validation.util';
import { reopenedReportData } from './utils/reopened-report.util';
import {
  FrozenContentRecord,
  overlayFrozenParams,
  printedTestNameOf,
  resolveFrozenSections,
} from './utils/frozen-content.util';
import { pickDisplayBranchId } from './utils/display-branch.util';
import { findReceiverReturns } from '../accession/utils/returned-by-receiver.util';
import { escapeLike } from '../accession/utils/like-escape.util';
import { sampleStatusRank } from '../accession/utils/in-house-sort.util';
import type { SortDirection } from '../accession/utils/transfer-sort.util';
import {
  rankReportIds,
  reportStatusRank,
  viewerSampleIndexes,
  WORKLIST_SORT_SELECT,
} from './utils/worklist-sort.util';
import type {
  WorklistSortKey,
  WorklistSortRow,
  WorklistSortValue,
} from './utils/worklist-sort.util';
import {
  NOT_DRAWN_STATUSES,
  findReportTubes,
  findSampleMismatches,
  isAway,
} from '../accession/utils/sample-match.util';
import {
  NoSampleAssignedException,
  noSampleAssignedMessage,
} from '../accession/exceptions/accession.exceptions';
import {
  externalCenterWhere,
  internalCenterWhere,
  normalizePartnerName,
  outsourceCenterWhere,
  outsourcedWhere,
  urgentWhere,
  reportDateWhere,
} from './utils/worklist-report-filters.util';
import { labTestIdsInClassification } from '../../common/utils/classification-test-ids.util';
import { splitOrdersByOrderStatus } from '../../common/utils/order-overall-status.util';
import {
  NO_MEMBER_MATCHES,
  type MemberEntryMatches,
} from './utils/member-test-match.util';
import {
  classifyResultValueSave,
  describeAnalyzerOverwrite,
  describeRangeForAudit,
  formatMomentForAudit,
} from './utils/result-value-save.util';
import {
  buildTestFileAttachmentAppendHtml,
  buildTestFileAttachmentHtml,
} from './utils/test-file-attachment.util';
import {
  assertReportWritable,
  AWAITING_SAMPLE_STATUSES,
  findOutsourceSentBackSampleIds,
  findSentOutReportIds,
  OUTSOURCE_SENT_BACK_UNLOCKED_STATUSES,
} from './utils/sent-out-report.util';
import { VALIDATED_REPORT_WHERE } from './utils/validated-report.util';
import { reportStatusLabel } from './utils/report-status-label.util';
import {
  carriesGroupTicks,
  groupKey,
  groupRenamesSinceFrozen,
  adoptRenamedGroups,
  hasValueInPrintedGroup,
  missingInPrintedGroups,
  normaliseGroupNames,
  selectPrintedGroups,
  staleGroupSelections,
  valueChangesInUncheckedGroups,
} from './utils/group-selection.util';
import { reportDepartmentWhere } from './access/report-department.util';
import {
  buildVersionSnapshot,
  markAwaitedResults,
  parseVersionSnapshot,
  provisionalAllowedFor,
  reportPreparedAt,
  resolveEntrySwitch,
  type ProvisionalEntrySource,
  withoutSignatures,
  provisionalStatusLine,
  supersedesText,
} from './utils/provisional-version.util';
import {
  PRINTABLE_REPORT_STATUSES,
  isReportPrintable,
  pendingResultRow,
} from './utils/print-visibility.util';
import {
  sortWorklistMatches,
  type WorklistMatch,
} from './utils/worklist-order.util';
import {
  buildReportBarcodeTags,
  pickReportSample,
  publicOrderQrCode,
  publicBillDownloadQrCode,
  publicReportDownloadQrCode,
} from './utils/print-barcode.util';
import {
  code128DataUri,
  qrCodeDataUri,
} from '../../common/utils/barcode-image.util';
import { allReportsLatteRootAliases } from './utils/all-reports-latte-root.util';
import { TatService, TatSummary } from './tat.service';
import {
  canWorkAtHolder,
  ruleWhere,
  usableRules,
  type WorklistBranchScope,
} from './access/worklist-branch-scope';

/**
 * Note categories that describe a report's RESULTS (the technician's own notes and
 * the automatic notes written alongside worklist entries). They are hidden when a
 * test goes back for a repeat. ORDER and SAMPLE notes are order-wide by design and
 * stay. `UNLOCK` belongs with `LOCK`: it is the other half of the lock history of
 * the result that was cleared.
 */
/**
 * The notes the system writes when a report is locked or unlocked. They record the
 * lock history, not work on the report's results, so the "has this report been
 * worked on?" check ignores them.
 */
const LOCK_EVENT_NOTE_CATEGORIES: LabReportNoteCategory[] = [
  LabReportNoteCategory.LOCK,
  LabReportNoteCategory.UNLOCK,
];

/**
 * The stored categories a notes tab lists. The worklist row's "Technician Notes"
 * button stores UPDATE_STATUS notes; they are read under Tech Notes.
 */
function listedNoteCategories(
  asked?: LabReportNoteCategory,
): LabReportNoteCategory[] {
  const shown = asked ? [asked] : [...PLAIN_NOTE_CATEGORIES];
  return shown.includes(LabReportNoteCategory.TECH)
    ? [...shown, LabReportNoteCategory.UPDATE_STATUS]
    : shown;
}

/** `where` with one more rule ANDed on, keeping everything it already has. */
function andAlso(
  where: Prisma.LabReportWhereInput,
  rule: Prisma.LabReportWhereInput,
): Prisma.LabReportWhereInput {
  const existing = where.AND
    ? Array.isArray(where.AND)
      ? where.AND
      : [where.AND]
    : [];
  return { ...where, AND: [...existing, rule] };
}

const RESULT_BOUND_NOTE_CATEGORIES: LabReportNoteCategory[] = [
  LabReportNoteCategory.TECH,
  LabReportNoteCategory.LOCK,
  LabReportNoteCategory.UNLOCK,
  LabReportNoteCategory.DELTA,
  LabReportNoteCategory.CRITICAL_ALERT,
  LabReportNoteCategory.OUT_OF_RANGE,
  LabReportNoteCategory.RE_RUN,
  LabReportNoteCategory.SCHEDULE,
  LabReportNoteCategory.ERROR_REPORTED,
  LabReportNoteCategory.RESULT_REJECTED,
  LabReportNoteCategory.UPDATE_STATUS,
  LabReportNoteCategory.MULTI_STEP,
];

/**
 * Technician Reporting core module: worklist, Test Entry (result values), and
 * the status-lifecycle gates (Save/Submit/Validate/Edit/Reject/Approve/Publish/
 * Error Reported/Resubmit), per LABORATORY.docx §2, §4, §6.
 *
 * Tenant-scoped + branch-level (CLAUDE.md §4.5-4.7): `tenantId`/`branchId` come
 * from the request context, never the body. `LabReport` rows are created only
 * once a sample is accepted — see `ensureCreatedForAcceptedItem` — not at raw
 * order/order-item creation.
 */
/**
 * Force a B2B panel filter onto a LabReport `where` via orderItem.order.
 * @param where the Prisma LabReportWhereInput being built (mutated in place)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function applyB2bLabReportScope(
  where: Record<string, unknown>,
  panelId: string | undefined,
): void {
  if (!panelId) return;
  const orderItem =
    (where.orderItem as Record<string, unknown> | undefined) ?? {};
  const order = (orderItem.order as Record<string, unknown> | undefined) ?? {};
  order.referralPanelId = panelId;
  orderItem.order = order;
  where.orderItem = orderItem;
}

/**
 * The report statuses a B2B Referral Panel may print / download: only finished
 * reports, plus Provisional (CR-04, decisions B1 / B9: a released Provisional version is
 * printable on purpose). Matches the Technician Reporting screen's rule for B2B rows.
 */
export const B2B_PRINTABLE_REPORT_STATUSES: readonly LabReportStatus[] = [
  LabReportStatus.PROVISIONAL,
  LabReportStatus.APPROVED,
  LabReportStatus.PUBLISHED,
];

/**
 * Whether a B2B Referral Panel may print this report: it is in a printable status, or it
 * still has a live released Provisional version (the working copy may be back in Saved after
 * Edit Report, while the last released version stays printable, CR-04 doc 8.2).
 */
export function isReportPrintableForB2b(report: {
  status: LabReportStatus;
  lastReleasedVersionId?: string | null;
}): boolean {
  return (
    B2B_PRINTABLE_REPORT_STATUSES.includes(report.status) ||
    !!report.lastReleasedVersionId
  );
}

/**
 * Restrict a LabReport `where` to the printable statuses for a B2B session. Added
 * through `AND`, so it never overwrites a `status` filter already on the query. A
 * no-op for every non-B2B session.
 * @param where the Prisma LabReportWhereInput being built (mutated in place)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function applyB2bPrintableReportScope(
  where: Prisma.LabReportWhereInput,
  panelId: string | undefined,
): void {
  if (!panelId) return;
  const existing = where.AND
    ? Array.isArray(where.AND)
      ? where.AND
      : [where.AND]
    : [];
  where.AND = [
    ...existing,
    {
      OR: [
        { status: { in: [...B2B_PRINTABLE_REPORT_STATUSES] } },
        { lastReleasedVersionId: { not: null } },
      ],
    },
  ];
}

/**
 * Assert a report traces (orderItem → order) to the active B2B panel.
 * @param report fetched report (needs `id` + `orderItem.order.referralPanelId`)
 * @param panelId the active B2B panel id, or undefined for non-B2B sessions
 */
export function assertLabReportPanelOwnership(
  report: {
    id: string;
    orderItem: { order: { referralPanelId: string | null } };
  },
  panelId: string | undefined,
): void {
  if (panelId && report.orderItem.order.referralPanelId !== panelId) {
    throw new ReferralPanelAccessDeniedException('lab-report', report.id);
  }
}

/**
 * A result row when a report is reopened or reset: the technician's choice starts over (Default, no
 * Highlight style) and the frozen print decision is dropped, so the next validate freezes it afresh
 * under the rules of that day.
 */
/** Most values one database list (`IN (...)`) may carry: the limit is 32,767 per query; stay below it. */
const MAX_ORDER_ID_LIST = 30000;

/** The worklist column to sort by, and whose sample its Barcode / Sample Status columns show. */
interface WorklistSort {
  sortBy: WorklistSortKey;
  dir: SortDirection;
  viewerBranchId: string | null;
}

/** A person's name as the worklist shows it; null when there is none. */
function personName(
  p: {
    firstName: string | null;
    middleName: string | null;
    lastName: string | null;
  } | null,
): string | null {
  return p ? fullName([p.firstName, p.middleName, p.lastName]) : null;
}

/** The columns the sample and branch resolvers (`attach*`) read and fill, still empty. */
function toSampleRow(r: WorklistSortRow) {
  const row: Pick<
    LabReportWorklistRow,
    | 'id'
    | 'branchId'
    | 'branch'
    | 'displayBranch'
    | 'orderItemId'
    | 'labTestId'
    | 'memberBranchLabTestId'
    | 'sampleIds'
    | 'sampleStatuses'
    | 'sampleBarcodes'
    | 'sampleBranchIds'
  > = {
    id: r.id,
    branchId: r.branchId,
    branch: null,
    displayBranch: null,
    orderItemId: r.orderItemId,
    labTestId: r.labTestId,
    memberBranchLabTestId: r.memberBranchLabTestId,
    sampleIds: [],
    sampleStatuses: [],
    sampleBarcodes: [],
    sampleBranchIds: [],
  };
  return row;
}

/**
 * Rows grouped by the branch that holds them: the TAT is computed with ONE branch's calendar and
 * time zone. A row with no branch counts for the first branch of the request.
 */
function rowsByHoldingBranch<T extends { branchId: string | null }>(
  scope: WorklistBranchScope,
  rows: readonly T[],
): Map<string, T[]> {
  const byBranch = new Map<string, T[]>();
  for (const row of rows) {
    const key = row.branchId ?? scope.rules[0]?.branchId;
    if (!key) continue;
    const group = byBranch.get(key);
    if (group) group.push(row);
    else byBranch.set(key, [row]);
  }
  return byBranch;
}

const FRESH_FLAG_CHOICE = {
  flagOption: ResultFlagOption.DEFAULT,
  highlightLogic: null,
  printSnapshot: Prisma.DbNull,
} as const;

/**
 * The columns that store the technician's Default / Highlight / Not Highlight choice for
 * one value, or nothing at all when the client sent no choice (the stored choice then stays
 * as it is). An explicit `null` counts as "no choice" too: the DTO lets `null` through (`@IsOptional`),
 * and the column is NOT NULL, so passing it on would be a database error (500) on an existing row.
 * The Highlight style is kept only under HIGHLIGHT and is null otherwise.
 */
function flagChoiceData(value: {
  flagOption?: ResultFlagOption | null;
  highlightLogic?: AbnormalFlag | null;
}): { flagOption?: ResultFlagOption; highlightLogic?: AbnormalFlag | null } {
  if (value.flagOption === undefined || value.flagOption === null) return {};
  return {
    flagOption: value.flagOption,
    highlightLogic:
      value.flagOption === ResultFlagOption.HIGHLIGHT
        ? (value.highlightLogic ?? null)
        : null,
  };
}

const RESULT_PARAM_SELECT = {
  id: true,
  parameterName: true,
  parameterCode: true,
  resultType: true,
  reportingUnit: true,
  method: true,
  sortOrder: true,
  createdAt: true,
  parameterType: true,
  calculationFormula: true,
  decimalPlaces: true,
  resultSuggestions: true,
  defaultValue: true,
  groupName: true,
  overallResultGroups: true,
  // The parameter's Abnormal Flag Logic (v1.3): the Technician's Highlight dropdown starts on it.
  abnormalFlagLogic: true,
  // The configured Note: the default the Notes icon shows (and prints) until
  // the technician writes their own for this report.
  notes: true,
} satisfies Prisma.LabTestResultParamSelect;

/** What reading a test's parameters needs: the Prisma client, or a transaction (see the W8 re-check under the lock). */
type ParamReader = Pick<
  Prisma.TransactionClient,
  'labTestResultParam' | 'branchLabPanelTest' | 'branchLabTest'
>;

/** What the group-tick checks read: the report, its readings (for the frozen print look) and its test's parameters. */
type GroupCheckReader = ParamReader &
  Pick<
    Prisma.TransactionClient,
    'labReport' | 'labReportResultValue' | 'orderItem'
  >;

/**
 * How a result save differs from the normal one. `provisionalCorrection` turns it into "Update Results" (CR-04 v4.0): it is
 * allowed on a Provisionally Approved report only, its audit lines say which version was corrected, and what changed gets a
 * new frozen print look.
 */
/**
 * The Audit Trail line for a change of which result groups print (CR-04 v4.0 group tick box): which groups were unticked and
 * which were ticked again.
 *
 * @param before the groups unticked until now
 * @param after the groups unticked from now on
 * @returns the line, for example `Group "Second 24H" unticked`
 */
export function describeGroupTickChange(
  before: readonly string[],
  after: readonly string[],
): string {
  const was = new Set(before);
  const is = new Set(after);
  const off = after.filter((g) => !was.has(g)).map((g) => `"${g}" unticked`);
  const on = before.filter((g) => !is.has(g)).map((g) => `"${g}" ticked again`);
  return `Result groups on the printed report changed: ${[...off, ...on].join(', ')}`;
}

/** The Audit Trail action of Clear Results (CR-04 v4.0). */
export const RESULTS_CLEARED_ACTION = 'RESULTS_CLEARED';

export interface ResultSaveOptions {
  canChangeAbnormalStyle: boolean;
  provisionalCorrection?: {
    /** The released version being corrected (named in every audit line). */
    versionNo: number;
    /**
     * Runs inside the same transaction as the values (Notes and Overall Results go in or out together with them). Returns
     * the Audit Trail lines it produced.
     */
    inTransaction: (
      tx: Prisma.TransactionClient,
      nameOf: (resultParamId: string) => string,
    ) => Promise<string[]>;
  };
}

@Injectable()
export class LabReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pdfReportTemplateService: PdfReportTemplateService,
    private readonly pdfTemplateConfigService: PdfTemplateConfigService,
    private readonly tatService: TatService,
    private readonly technicianSettingsService: TechnicianSettingsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly shareService: ShareService,
    private readonly tenantService: TenantService,
    private readonly overallResultTemplateService: OverallResultTemplateService,
    private readonly userDepartmentScope: UserDepartmentScopeService,
    private readonly referralCredit: ReferralCreditService,
    private readonly appointmentService: AppointmentService,
    private readonly config: ConfigService,
  ) {}

  private readonly logger = new Logger(LabReportService.name);

  /** A lab's time zone changes almost never, so it is remembered for a few minutes instead of being read on every save. */
  private readonly timezoneCache = new Map<
    string,
    { timezone: string; readAt: number }
  >();
  private static readonly TIMEZONE_CACHE_MS = 5 * 60 * 1000;

  /** The messaging feature key the Order Console "Share" flow resolves templates by. */
  private static readonly SHARE_FEATURE = 'console_lab_report_as_attachment';

  // ── Creation (triggered by Accession's sample-accept signal) ──────────────

  /**
   * Create a `LabReport` for an order item once its sample is accepted, if one
   * doesn't already exist (idempotent). Real trigger: called from
   * `OrderSampleService` when a sample transitions to `ACCEPTED`, once per
   * `OrderItem` linked to that sample (via `OrderSampleTest` — one sample
   * can serve several order items). Pass the caller's transaction client as
   * `tx` so the report is created atomically alongside the sample's own status
   * change; omit it to run standalone in a new transaction (e.g. from a script
   * or a future call site with no existing transaction).
   *
   * Resolves `labTestId` via the logical chain
   * `OrderItem.branchLabTestId -> BranchLabTest.sourceLabTestId`. Left `null`
   * when the order item has no branch lab test (a panel item, a direct/free-text
   * entry, or a branch-only test with no tenant `LabTest` source) — those
   * reports simply have no catalogue-driven content sections/reference ranges
   * to resolve against.
   *
   * `onlyMemberLabTestId` (from `OrderSampleTest.labTestId`) scopes a PANEL
   * item's report creation to the one member test the just-accepted sample
   * physically serves — each panel member test has its own independent
   * `OrderSample`, so without this, accepting one member's sample would
   * create reports for every member in the panel at once, including members
   * whose own sample is still uncollected. Left `null`/omitted for a non-panel
   * item (no effect there) or a caller with no per-sample member test to
   * scope to — in which case every member's report is created, matching the
   * historical behaviour.
   */
  async ensureCreatedForAcceptedItem(
    tenantId: string,
    orderItemId: string,
    tx?: Prisma.TransactionClient,
    acceptedBy?: string | null,
    onlyMemberLabTestId?: string | null,
  ): Promise<void> {
    if (tx) {
      await this.createReportForAcceptedItem(
        tx,
        tenantId,
        orderItemId,
        acceptedBy,
        onlyMemberLabTestId,
      );
      return;
    }
    await this.prisma.withTenant(tenantId, (innerTx) =>
      this.createReportForAcceptedItem(
        innerTx,
        tenantId,
        orderItemId,
        acceptedBy,
        onlyMemberLabTestId,
      ),
    );
  }

  /**
   * Re-home the LabReport(s) of an accepted order item to `destBranchId` — used
   * when an internal branch transfer is accepted, so the report follows the
   * sample to the branch now processing it (see
   * `SampleTransferService.cloneIntoDestination`, RULE 1). The report was
   * created at the origin branch during the origin accept and re-creating it is
   * a no-op (idempotent), so it must be moved, not re-created, for the receiving
   * branch's Technician worklist (`buildListWhere` filters on `branchId`) to
   * show it. Scopes to the one panel member the transferred sample serves when
   * `onlyMemberLabTestId` is given (matching `createReportForAcceptedItem`);
   * a non-panel item has its single report (`memberBranchLabTestId` = null).
   * @param tx the caller's transaction (runs atomically with the transfer accept)
   * @param tenantId the current tenant
   * @param orderItemId the order item whose report(s) move
   * @param destBranchId the receiving branch to move the report(s) to
   * @param onlyMemberLabTestId scope to this panel member's report only
   * @param fromBranchId the sending branch. When given, only a report still held
   *   by the sender (or still at the order item's own branch, where it was
   *   created) moves — a report that already went elsewhere, for example through
   *   another sample of the same item, is left where it is.
   */
  async rehomeReportsForAcceptedItem(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderItemId: string,
    destBranchId: string,
    onlyMemberLabTestId?: string | null,
    fromBranchId?: string | null,
  ): Promise<void> {
    const or: Prisma.LabReportWhereInput[] = [{ memberBranchLabTestId: null }];
    if (onlyMemberLabTestId) or.push({ labTestId: onlyMemberLabTestId });
    const where: Prisma.LabReportWhereInput = {
      orderItemId,
      tenantId,
      deletedAt: null,
      OR: or,
    };
    if (fromBranchId) {
      const item = await tx.orderItem.findFirst({
        where: { id: orderItemId, tenantId },
        select: { branchId: true },
      });
      where.branchId = {
        in: [fromBranchId, ...(item?.branchId ? [item.branchId] : [])],
      };
    }
    await tx.labReport.updateMany({
      where,
      data: { branchId: destBranchId },
    });
  }

  /**
   * The lab reports a set of sample-test links serves at `branchId` — used when a
   * transferred sample is returned to its sender or is about to be sent. For each
   * `(orderItemId, labTestId)` link: the item's non-panel report
   * (`memberBranchLabTestId` null) plus, for a panel member, that member's own
   * report (matched on `labTestId`) — the same matching
   * {@link rehomeReportsForAcceptedItem} uses.
   * @param tx the caller's transaction
   * @param branchId the branch currently holding the reports
   * @param tests the sample's `OrderSampleTest` links
   * @returns the matching reports' ids (deduplicated)
   */
  async findReportIdsForSampleTests(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchId: string | null,
    tests: { orderItemId: string; labTestId: string | null }[],
  ): Promise<string[]> {
    if (!branchId || tests.length === 0) return [];
    const ids = new Set<string>();
    for (const t of tests) {
      const or: Prisma.LabReportWhereInput[] = [
        { memberBranchLabTestId: null },
      ];
      if (t.labTestId) or.push({ labTestId: t.labTestId });
      const rows = await tx.labReport.findMany({
        where: {
          tenantId,
          branchId,
          orderItemId: t.orderItemId,
          deletedAt: null,
          OR: or,
        },
        select: { id: true },
      });
      rows.forEach((r) => ids.add(r.id));
    }
    return [...ids];
  }

  /**
   * Flag every lab report a transferred sample serves as referral work
   * (`isReferral = true`) so the Technician Reporting worklist's "Outsource"
   * checkbox surfaces it. Called at transfer-accept time: on the INTERNAL clone
   * materialised at the receiving branch, and on the sender's own sample once an
   * EXTERNAL/OUTSOURCE transfer is accepted (Option B — gated on accept). Targets
   * the reports held at the sample's own branch for the order items it serves
   * (the same `(orderItemId, member|labTest)` matching {@link
   * findReportIdsForSampleTests} uses). Idempotent — safe to call more than once.
   * @param tx the caller's transaction
   * @param sampleId the accepted clone / forwarded sample
   */
  async markReportsReferralForSample(
    tx: Prisma.TransactionClient,
    tenantId: string,
    sampleId: string,
  ): Promise<void> {
    const sample = await tx.orderSample.findFirst({
      where: { id: sampleId, tenantId, deletedAt: null },
      select: {
        branchId: true,
        tests: {
          where: { deletedAt: null },
          select: { orderItemId: true, labTestId: true },
        },
      },
    });
    if (!sample) return;
    const reportIds = await this.findReportIdsForSampleTests(
      tx,
      tenantId,
      sample.branchId,
      sample.tests,
    );
    if (reportIds.length === 0) return;
    await tx.labReport.updateMany({
      where: { id: { in: reportIds }, tenantId, deletedAt: null },
      data: { isReferral: true },
    });
  }

  /**
   * Lock these reports' rows (and first, their order rows - the same order an order
   * Cancel locks in) for the rest of the caller's transaction (in a fixed
   * order, so two transactions never wait on each other). Used right before the
   * "is it untouched?" check that gates Send and the receiver's return: a
   * technician write that is still in flight finishes first and is then seen by
   * the check, and one that starts later waits and then finds the report locked
   * or moved.
   * @param tx the caller's transaction
   */
  async lockReports(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
  ): Promise<void> {
    // The order row(s) first, then the reports: the SAME order an order Cancel uses
    // (order row, then its reports). A tube update that follows (Re-run, Retrieve,
    // Repeat...) re-checks the tube's order, so it needs that row too; without this
    // first step a Cancel landing at the same moment deadlocked with us (a 500).
    // NO KEY UPDATE is enough to queue behind / in front of Cancel's FOR UPDATE and
    // does not hold up unrelated writes that only reference the order (payments).
    // The SQL lives in the shared helper, which the analyzer fill (EMI) uses too.
    await lockReportRows(tx, tenantId, reportIds);
  }

  /**
   * Whether every one of these reports may go back to the sending branch as a
   * Repeat: none has a validated result (Result Done, Approved or Published).
   * Anything earlier is still work in progress and is reset on the way back
   * ({@link resetReportsForReturn}). Call after {@link lockReports}, so a
   * validation in flight cannot slip in after the answer.
   * @param tx the caller's transaction
   */
  async canReturnToSender(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
  ): Promise<boolean> {
    if (reportIds.length === 0) return true;
    const validated = await tx.labReport.findFirst({
      where: {
        id: { in: reportIds },
        tenantId,
        deletedAt: null,
        ...VALIDATED_REPORT_WHERE,
      },
      select: { id: true },
    });
    return validated === null;
  }

  /**
   * Whether any of these reports is already past Pending: a result was entered and saved, submitted, rejected, validated
   * (Result Done, Approved, Published) or reported as an error. Retrieve is allowed only while every report is still Pending
   * (the manager's rule), so the sample is never taken back to another tube / place while a report carries the result of the
   * tube it was entered for. Call after {@link lockReports}, so a Save in flight cannot slip in after the answer.
   * @param tx the caller's transaction
   */
  async hasStartedReport(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
  ): Promise<boolean> {
    if (reportIds.length === 0) return false;
    const started = await tx.labReport.findFirst({
      where: {
        id: { in: reportIds },
        tenantId,
        deletedAt: null,
        status: { not: LabReportStatus.PENDING },
      },
      select: { id: true },
    });
    return started !== null;
  }

  /**
   * Start these reports over for the sending branch: a transferred test is going
   * back as a Repeat, so whatever the receiving branch entered belongs to a sample
   * that was sent back and must not be validated by mistake. Inside the caller's
   * transaction:
   *  - the result values are soft-deleted and the report goes back to PENDING (the
   *    stage timestamps and the TAT snapshot are cleared, as a re-run does);
   *  - the lock is removed (there is no unlock yet, so a locked report would be
   *    stuck at the sender);
   *  - the worklist entries about those values (re-run, critical alert, out of
   *    range, delta check, scheduled test, multi-step) are soft-deleted;
   *  - everything else the branch recorded about those results is hidden too: the
   *    overall results, the parameter Notes the technician wrote, the technician's
   *    own notes and the automatic notes, the attachments and the TAT adjustments
   *    are soft-deleted, and the five
   *    Notes-section texts (useful for, interpretation, limitations, remarks,
   *    references) are cleared;
   *  - ORDER and SAMPLE notes (order-wide by design) and reagent usage (a record of
   *    what was physically used) stay;
   *  - one `returned_for_repeat` history row keeps the status the report had and
   *    names which of the five Notes sections held text. The text itself is NOT
   *    kept (it is rich-text HTML, and the Audit Trail shows the note as is), so
   *    clearing those five sections is final. The same row also lists the result
   *    VALUES that were cleared ("Results cleared for the repeat — Hemoglobin:
   *    9.5 g/dL"), so what the report said stays readable.
   * Soft-deleted rows stay in the database.
   * Reports that were never worked on go through the same steps harmlessly.
   * @param tx the caller's transaction
   * @param actorId who sent it back (null = the system)
   */
  async resetReportsForReturn(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
    actorId: string | null,
  ): Promise<void> {
    if (reportIds.length === 0) return;
    const now = new Date();
    const reports = await tx.labReport.findMany({
      where: { id: { in: reportIds }, tenantId, deletedAt: null },
      select: {
        id: true,
        status: true,
        lastReleasedVersionId: true,
        usefulFor: true,
        interpretationOfResults: true,
        limitations: true,
        remarks: true,
        references: true,
      },
    });
    // A re-run with a fresh sample withdraws a released provisional copy of these reports.
    const liveVersionIds = reports
      .map((r) => r.lastReleasedVersionId)
      .filter((v): v is string => v != null);
    if (liveVersionIds.length > 0) {
      await tx.labReportVersion.updateMany({
        where: { id: { in: liveVersionIds }, tenantId },
        data: {
          endState: LabReportVersionEndState.WITHDRAWN_RERUN,
          endedAt: now,
          endedById: actorId,
        },
      });
    }
    const byReport = { labReportId: { in: reportIds }, deletedAt: null };
    // The repeat starts a new cycle: whatever the report froze (print snapshots and frozen content) goes with it,
    // through the same helper Edit Report and Re-Run use. (A validated report cannot be returned, but this also
    // runs for a re-run with a fresh sample, so it is cleared explicitly instead of trusting that.)
    // What each report said, for its Audit Trail line, read before the readings are cleared (every trigger comes through here:
    // a Repeat, a sample returned to its origin branch and a "Re-run with a fresh sample").
    const clearedResults = await this.describeResultsToClear(
      tx,
      tenantId,
      reportIds,
      RESULTS_CLEARED_FOR_REPEAT,
    );
    await this.clearReportFreeze(tx, tenantId, reportIds);
    await tx.labReportResultValue.updateMany({
      where: byReport,
      // The row is only soft-deleted, and a later save (or an analyzer result) revives the very same
      // row, so the technician's Default / Highlight / Not Highlight choice must start over too —
      // otherwise a Not Highlight chosen before the reset would hide the next abnormal value.
      data: { deletedAt: now, ...FRESH_FLAG_CHOICE },
    });
    await tx.reRunRequest.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.criticalAlert.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.outOfRangeFlag.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.deltaCheck.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.scheduledTest.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.multiStepTestProcess.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.labReportOverallResult.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    // The technician's own parameter Notes: the configured Note shows again.
    await tx.labReportParameterNote.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.labReportNote.updateMany({
      where: { ...byReport, category: { in: RESULT_BOUND_NOTE_CATEGORIES } },
      data: { deletedAt: now },
    });
    await tx.labReportAttachment.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.tatAdjustment.updateMany({
      where: byReport,
      data: { deletedAt: now },
    });
    await tx.labReport.updateMany({
      where: { id: { in: reportIds }, tenantId, deletedAt: null },
      data: {
        usefulFor: null,
        interpretationOfResults: null,
        limitations: null,
        remarks: null,
        references: null,
        // The repeat starts a new cycle: no Print choice yet, so the branch's
        // setting decides the default again (like the Notes edits above).
        excludedNoteSections: [],
        hasChosenNotePrint: false,
        // The values are wiped, so the group ticks start over (every group ticked).
        unprintedGroups: [],
        lastReleasedVersionId: null,
        rerunRequiredAt: null,
        status: LabReportStatus.PENDING,
        savedAt: null,
        savedBy: null,
        submittedAt: null,
        submittedBy: null,
        validatedAt: null,
        validatedBy: null,
        approvedAt: null,
        approvedBy: null,
        signatoryAuthority1Id: null,
        signatoryAuthority1Type: null,
        signatoryAuthority2Id: null,
        signatoryAuthority2Type: null,
        signatoryAuthority3Id: null,
        signatoryAuthority3Type: null,
        publishedAt: null,
        publishedBy: null,
        reportingDeferredUntil: null,
        tatStartAt: null,
        tatNetMinutes: null,
        tatMaxMinutes: null,
        tatBand: null,
        // The stopwatch of the old attempt: its end time, running flag and last tick must not carry into the new attempt
        // (a stale end time would show an end earlier than the new start). The NABL flag stays: the stopwatch job sets it
        // again when the fresh sample is accepted, and until then the report must not fall back to the non-NABL calculation.
        tatEndAt: null,
        tatIsRunning: false,
        tatLastTickAt: null,
        isLocked: false,
        lockedAt: null,
        lockedBy: null,
        lockNotes: null,
      },
    });
    for (const r of reports) {
      // The history line names which of the five Notes sections held text and
      // were cleared, never the text itself: it is rich-text HTML (up to
      // NOTE_MAX_LENGTH characters per section) and the Audit Trail shows this
      // note as is.
      const cleared = (
        [
          ['Useful for', r.usefulFor],
          ['Interpretation', r.interpretationOfResults],
          ['Limitations', r.limitations],
          ['Remarks', r.remarks],
          ['References', r.references],
        ] as Array<[string, string | null]>
      )
        .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
        .map(([label]) => label);
      await this.recordHistory(
        tx,
        tenantId,
        r.id,
        r.status,
        LabReportStatus.PENDING,
        'returned_for_repeat',
        actorId ?? 'system',
        [
          cleared.length > 0
            ? `Notes cleared for the repeat: ${cleared.join(', ')}`
            : null,
          clearedResults.get(r.id) ?? null,
        ]
          .filter((part): part is string => part !== null)
          .join(' · ') || undefined,
      );
    }
  }

  /**
   * Write the history line of a "Re-run with a fresh sample" on a report, inside the caller's transaction. The wipe itself
   * is recorded by {@link resetReportsForReturn} (`returned_for_repeat`, which {@link isReportUntouched} relies on); this
   * line says WHY: the re-run, who asked for it, the status the report had, and the repeat reason.
   * @param fromStatus the status the report had before the wipe
   */
  async recordFreshRerunInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
    fromStatus: LabReportStatus,
    actorId: string,
    notes?: string,
  ): Promise<void> {
    await this.recordHistory(
      tx,
      tenantId,
      reportId,
      fromStatus,
      LabReportStatus.PENDING,
      're_run_fresh_sample',
      actorId,
      notes,
    );
  }

  /**
   * Whether a report is completely untouched — no work has started on it:
   * status `PENDING`, not locked, and no result values, notes, attachments,
   * overall-result entries or per-report Notes-section overrides. Only an
   * untouched report may be sent on, because nothing is lost.
   *
   * A report that went back for a repeat ({@link resetReportsForReturn}) starts a
   * new cycle: rows that return hid (soft-deleted), and the notes and reagent usage
   * it deliberately kept, belong to the old cycle and do not count. Only live rows,
   * and rows created after the return, are new work. A report that was never
   * returned keeps the strict rule — a soft-deleted row (a re-run, say) still shows
   * work was done.
   * @param tx the caller's transaction
   */
  async isReportUntouched(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
  ): Promise<boolean> {
    const report = await tx.labReport.findFirst({
      where: { id: reportId, tenantId, deletedAt: null },
      select: {
        status: true,
        isLocked: true,
        lockedAt: true,
        usefulFor: true,
        interpretationOfResults: true,
        limitations: true,
        remarks: true,
        references: true,
      },
    });
    if (!report) return true;
    if (report.status !== LabReportStatus.PENDING) return false;
    if (report.isLocked || report.lockedAt !== null) return false;
    if (
      report.usefulFor !== null ||
      report.interpretationOfResults !== null ||
      report.limitations !== null ||
      report.remarks !== null ||
      report.references !== null
    ) {
      return false;
    }
    // When did the last return for a repeat reset this report? Everything the old
    // cycle left behind is judged against that moment.
    const lastReturn = await tx.labReportHistory.findFirst({
      where: { labReportId: reportId, action: 'returned_for_repeat' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const since = lastReturn?.createdAt ?? null;

    // Every child table a technician action can write to. Without a return, any
    // row counts, even one soft-deleted later: it shows work was done (a re-run, for
    // example, resets the report to PENDING and soft-deletes its values). After a
    // return, a row counts if it is live or was created after the return. The history
    // log is not counted — it already holds the "sample accepted" entry.
    const base = { labReportId: reportId };
    const cycle = (createdField: 'createdAt' | 'uploadedAt' = 'createdAt') =>
      since
        ? {
            ...base,
            OR: [{ deletedAt: null }, { [createdField]: { gt: since } }],
          }
        : base;
    const counts = await Promise.all([
      tx.labReportResultValue.count({ where: cycle() }),
      tx.labReportNote.count({
        where: {
          ...base,
          // Locking and unlocking a report is not work on its results: the system
          // writes a LOCK / UNLOCK note for each, and they must not make an
          // otherwise untouched report look worked on (it could never be sent).
          category: { notIn: LOCK_EVENT_NOTE_CATEGORIES },
          ...(since
            ? {
                OR: [
                  // result-related notes the return did not hide
                  {
                    deletedAt: null,
                    category: { in: RESULT_BOUND_NOTE_CATEGORIES },
                  },
                  // ORDER / SAMPLE notes are kept by the return: only new ones count
                  { createdAt: { gt: since } },
                ],
              }
            : {}),
        },
      }),
      tx.labReportAttachment.count({ where: cycle('uploadedAt') }),
      tx.labReportOverallResult.count({ where: cycle() }),
      tx.labReportParameterNote.count({ where: cycle() }),
      // Only a SAME-sample request is work done on the report. A FRESH one is the record that the report was wiped for a new
      // sample: it is written right after the wipe, so it would otherwise make a wiped, empty report look "worked on" and refuse
      // Send / Forward / Outsource of the sample (e.g. after the repeat was undone with Retrieve).
      tx.reRunRequest.count({
        where: { ...cycle(), sampleMode: ReRunSampleMode.SAME },
      }),
      tx.criticalAlert.count({ where: cycle() }),
      tx.outOfRangeFlag.count({ where: cycle() }),
      tx.deltaCheck.count({ where: cycle() }),
      tx.scheduledTest.count({ where: cycle() }),
      tx.multiStepTestProcess.count({ where: cycle() }),
      // Reagent usage is kept by the return (it was really used): only new rows count.
      tx.labReportInventoryUsage.count({
        where: since ? { ...base, createdAt: { gt: since } } : base,
      }),
      tx.tatAdjustment.count({ where: cycle() }),
    ]);
    return counts.every((n) => n === 0);
  }

  /**
   * Move reports to another branch (a transferred test returning to its sender).
   * Also clears the NABL stopwatch state the holding branch may have started, so
   * the sender's clock is not polluted by the receiver's; the legacy TAT is
   * derived from the linked samples and needs no reset.
   * @param tx the caller's transaction
   * @param reportIds the reports to move
   * @param branchId the branch to hand them to
   */
  async moveReportsToBranch(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
    branchId: string,
  ): Promise<void> {
    if (reportIds.length === 0) return;
    await tx.labReport.updateMany({
      where: { id: { in: reportIds }, tenantId, deletedAt: null },
      data: {
        branchId,
        isNablTat: false,
        tatIsRunning: false,
        tatStartAt: null,
        tatLastTickAt: null,
        tatNetMinutes: null,
        tatEndAt: null,
      },
    });
  }

  /**
   * The constituent `BranchLabTest`s of a panel, resolved via the
   * `BranchLabPanelTest` junction (a raw FK, no Prisma relation, so tests are
   * fetched in a second query) in the panel's own member-test `sortOrder`.
   * Mirrors {@link getResultParams}'s existing panel-fallback resolution —
   * kept as the single source of truth for "what are this panel's member
   * tests" rather than duplicating a slightly different version.
   */
  private async panelMemberBranchLabTests(
    tx: Prisma.TransactionClient,
    branchLabPanelId: string,
  ): Promise<
    {
      id: string;
      sourceLabTestId: string | null;
      departmentId: string | null;
    }[]
  > {
    const panelTests = await tx.branchLabPanelTest.findMany({
      where: { branchLabPanelId, deletedAt: null },
      select: { branchLabTestId: true },
      orderBy: { sortOrder: 'asc' },
    });
    const branchLabTestIds = panelTests.map((t) => t.branchLabTestId);
    if (branchLabTestIds.length === 0) return [];

    const branchLabTests = await tx.branchLabTest.findMany({
      where: { id: { in: branchLabTestIds }, deletedAt: null },
      // departmentId is read so the per-member report can denormalize the
      // MEMBER test's own department (not the panel's) — see
      // createReportForAcceptedItem / LabReport.departmentId.
      select: { id: true, sourceLabTestId: true, departmentId: true },
    });
    const byId = new Map(branchLabTests.map((t) => [t.id, t]));
    // Preserve the panel's own member-test sortOrder (branchLabTests above
    // has no guaranteed order matching branchLabTestIds).
    return branchLabTestIds
      .map((id) => byId.get(id))
      .filter(
        (
          t,
        ): t is {
          id: string;
          sourceLabTestId: string | null;
          departmentId: string | null;
        } => !!t,
      );
  }

  /**
   * Resolve a test's department id for the denormalized `LabReport.departmentId`:
   * prefer the branch test's own logical `departmentId`, falling back to its
   * source Master Data test's `departmentId`. Mirrors the accession module's
   * identical resolution for `OrderSample.departmentId` so a report and its
   * sample always agree on the owning department.
   * @param tx the caller's transaction
   * @param tenantId tenant scope
   * @param branchDepartmentId the branch lab test's own department (preferred)
   * @param sourceLabTestId the source Master Data test id (fallback lookup)
   * @returns the resolved department id, or null when neither resolves one
   */
  private async resolveReportDepartmentId(
    tx: Prisma.TransactionClient,
    tenantId: string,
    branchDepartmentId: string | null,
    sourceLabTestId: string | null,
  ): Promise<string | null> {
    if (branchDepartmentId) return branchDepartmentId;
    if (sourceLabTestId) {
      const src = await tx.labTest.findFirst({
        where: { id: sourceLabTestId, tenantId, deletedAt: null },
        select: { departmentId: true },
      });
      return src?.departmentId ?? null;
    }
    return null;
  }

  private async createReportForAcceptedItem(
    tx: Prisma.TransactionClient,
    tenantId: string,
    orderItemId: string,
    acceptedBy?: string | null,
    onlyMemberLabTestId?: string | null,
  ): Promise<void> {
    const orderItem = await tx.orderItem.findFirst({
      where: { id: orderItemId, tenantId, deletedAt: null },
      include: {
        branchLabTest: true,
        branchLabPanel: true,
        order: { select: { isUrgentBill: true } },
      },
    });
    if (!orderItem) return;

    // Batch the "does a report already exist" check once per call rather than
    // once per member test, since this may be invoked once per OrderSampleTest
    // row sharing this orderItemId (i.e. potentially once per member test per
    // linked sample) — a single query up front avoids repeated round-trips.
    const existingReports = await tx.labReport.findMany({
      where: { orderItemId, deletedAt: null },
      select: { memberBranchLabTestId: true },
    });
    const existingMemberIds = new Set(
      existingReports.map((r) => r.memberBranchLabTestId),
    );

    const actorId = acceptedBy ?? orderItem.collectedBy ?? 'system';
    const urgentBill = orderItem.order?.isUrgentBill ?? false;

    const createOne = async (
      labTestId: string | null,
      memberBranchLabTestId: string | null,
      departmentId: string | null,
    ): Promise<void> => {
      const report = await tx.labReport.create({
        data: {
          tenantId,
          branchId: orderItem.branchId,
          orderItemId,
          memberBranchLabTestId,
          labTestId,
          // Denormalized department of this report's test — the member test's own
          // for a panel member, the standalone test's otherwise. Mirrors
          // OrderSample.departmentId so Reporting's department-visibility scope
          // filters directly on the report (see LabReport.departmentId).
          departmentId,
          status: LabReportStatus.PENDING,
          isUrgent: urgentBill,
          isOutsourced: orderItem.outsourceCenterId !== null,
          // An outsourced-out item counts as referral work from the moment its
          // report exists (same as isOutsourced). Transferred-in / forwarded
          // samples get isReferral stamped later, at transfer-accept time
          // (markReportsReferralForSample) — see the field doc comment.
          isReferral: orderItem.outsourceCenterId !== null,
        },
      });
      await tx.labReportHistory.create({
        data: {
          tenantId,
          labReportId: report.id,
          toStatus: LabReportStatus.PENDING,
          action: 'sample_accepted',
          actorId,
        },
      });
    };

    if (orderItem.branchLabPanelId) {
      // Panel item: one LabReport per member test, each independently
      // progressing through the reporting lifecycle (see LabReport's own doc
      // comment). Skip any member test that already has a report — the
      // idempotency guarantee moves from the DB's old single-column @unique
      // to this explicit check, since (orderItemId, memberBranchLabTestId) is
      // now the composite unique key.
      let memberTests = await this.panelMemberBranchLabTests(
        tx,
        orderItem.branchLabPanelId,
      );
      // Scope to the one member test the accepted sample actually serves —
      // each panel member has its own independent OrderSample, so creating
      // reports for the other members here would be premature (their own
      // sample hasn't been accepted yet).
      if (onlyMemberLabTestId) {
        memberTests = memberTests.filter(
          (m) => m.sourceLabTestId === onlyMemberLabTestId,
        );
      }
      for (const member of memberTests) {
        if (existingMemberIds.has(member.id)) continue;
        const departmentId = await this.resolveReportDepartmentId(
          tx,
          tenantId,
          member.departmentId,
          member.sourceLabTestId,
        );
        await createOne(member.sourceLabTestId, member.id, departmentId);
      }
      return;
    }

    // Non-panel item (a standalone test, or a `direct` free-text entry):
    // unchanged behaviour — exactly one report, memberBranchLabTestId null.
    if (existingMemberIds.has(null)) return;
    const labTestId = orderItem.branchLabTest?.sourceLabTestId ?? null;
    const departmentId = await this.resolveReportDepartmentId(
      tx,
      tenantId,
      orderItem.branchLabTest?.departmentId ?? null,
      labTestId,
    );
    await createOne(labTestId, null, departmentId);
  }

  // ── Worklist ────────────────────────────────────────────────────────────

  private requireBranch(branchId: string | null): string {
    if (!branchId) throw new ActiveBranchRequiredException();
    return branchId;
  }

  /**
   * Apply a branch scope to a list `where`. A single branch with every status
   * keeps the plain `branchId` equality (the shape the own-branch worklist has
   * always used). Several branches — or a branch with a restricted status set —
   * become an OR of per-branch rules, so each branch contributes only the
   * statuses ITS permissions grant (permissions are never merged across
   * branches). A scope with no usable rule matches nothing.
   */
  private applyBranchScope(
    where: Prisma.LabReportWhereInput,
    scope: WorklistBranchScope,
  ): void {
    const usable = usableRules(scope);
    if (usable.length === 0) {
      where.branchId = { in: [] };
      return;
    }
    const [only] = usable;
    if (
      usable.length === 1 &&
      only &&
      only.statuses === 'ALL' &&
      !only.senderLinked
    ) {
      where.branchId = only.branchId;
      return;
    }
    // One rule per branch: the reports it holds (and, when it has sent samples
    // that were accepted elsewhere, those too), each limited to the statuses
    // ITS permissions grant — never merged across branches.
    where.AND = [{ OR: usable.map(ruleWhere) }];
  }

  /**
   * The panel-member test entries a worklist request depends on (see `MemberEntryMatches`). A panel member's report
   * has no test on its order line, so a name search or a Lab Test filter reaches it through `memberBranchLabTestId` -
   * by ITS OWN test entry (the same rule Accession applies to a panel's samples):
   *  - search: the member entries whose name contains the search text (the name the row shows, `attachMemberTestNames`);
   *  - testFilter: the entries of the Lab Test filter's test (the entry or any price-list copy of it).
   * (Department visibility and the Department filter are not resolved here: they compare `LabReport.departmentId`.)
   * First one lookup of the member entries that appear on reports in the caller's branches, then one small query per
   * condition that applies (run together). Call once per request and pass the result to every `buildListWhere` of it.
   *
   * @param tenantId the lab's tenant
   * @param scope the branches (and statuses) the request covers
   * @param filters the worklist filters of the request
   */
  private async resolveMemberEntryMatches(
    tenantId: string,
    scope: WorklistBranchScope,
    filters: ListLabReportsDto,
  ): Promise<MemberEntryMatches> {
    const typed = filters.search?.trim();
    const needsMembers = !!typed || !!filters.branchLabTestId;
    const lookups = await this.resolveWorklistLookups(tenantId, scope, filters);
    if (!needsMembers) {
      return Object.keys(lookups).length > 0
        ? { ...NO_MEMBER_MATCHES, ...lookups }
        : NO_MEMBER_MATCHES;
    }
    const reportedWhere: Prisma.LabReportWhereInput = {
      tenantId,
      deletedAt: null,
      memberBranchLabTestId: { not: null },
    };
    this.applyBranchScope(reportedWhere, scope);
    const reported = await this.prisma.labReport.findMany({
      where: reportedWhere,
      distinct: ['memberBranchLabTestId'],
      select: { memberBranchLabTestId: true },
    });
    const memberIds = reported
      .map((r) => r.memberBranchLabTestId)
      .filter((id): id is string => id !== null);
    const idsOf = async (
      where: Prisma.BranchLabTestWhereInput,
    ): Promise<string[]> =>
      (
        await this.prisma.branchLabTest.findMany({
          where: { deletedAt: null, ...where },
          select: { id: true },
        })
      ).map((e) => e.id);
    const [search, testFilter] = await Promise.all([
      memberIds.length > 0 && typed
        ? idsOf({
            id: { in: memberIds },
            testName: { contains: escapeLike(typed), mode: 'insensitive' },
          })
        : [],
      filters.branchLabTestId
        ? idsOf({
            tenantId,
            OR: [
              { id: filters.branchLabTestId },
              { sourceLabTestId: filters.branchLabTestId },
            ],
          })
        : [],
    ]);
    return { search, testFilter, ...lookups };
  }

  /**
   * The worklist filters that need a lookup before the list query can be built (see `MemberEntryMatches`):
   *  - Category / Sub-category: the tests in that classification, by the same rule as the Accession lists;
   *  - Order Status: the orders whose overall status is the one asked for (`deriveReportStatus`, as in the Order
   *    Console). Only orders that have a report in the caller's branches (and, when a date range is set, whose
   *    order date is in it) are examined, so the scan stays as small as the screen.
   * A filter that is not set adds nothing, so a request without them does no extra query.
   *
   * @param tenantId the lab's tenant
   * @param scope the branches (and statuses) the request covers
   * @param filters the worklist filters of the request
   */
  private async resolveWorklistLookups(
    tenantId: string,
    scope: WorklistBranchScope,
    filters: ListLabReportsDto,
  ): Promise<
    Pick<
      MemberEntryMatches,
      | 'classificationLabTestIds'
      | 'orderStatusOrderIds'
      | 'orderStatusExcludedOrderIds'
      | 'externalPartnerNames'
    >
  > {
    const lookups: Pick<
      MemberEntryMatches,
      | 'classificationLabTestIds'
      | 'orderStatusOrderIds'
      | 'orderStatusExcludedOrderIds'
      | 'externalPartnerNames'
    > = {};
    const externalName = filters.externalCenterName?.trim();
    if (externalName) {
      lookups.externalPartnerNames = await this.storedExternalPartnerNames(
        tenantId,
        externalName,
      );
    }
    if (filters.categoryId || filters.subCategoryId) {
      lookups.classificationLabTestIds = await labTestIdsInClassification(
        this.prisma,
        tenantId,
        filters.categoryId,
        filters.subCategoryId,
      );
    }
    if (filters.orderStatus) {
      const reportScope: Prisma.LabReportWhereInput = {
        tenantId,
        deletedAt: null,
      };
      this.applyBranchScope(reportScope, scope);
      // The same date rule as the list (collection date, else order date), so the order's "has a report in this
      // range" agrees with the rows the list shows.
      const date = reportDateWhere(
        filters.dateFrom,
        filters.dateTo,
        scope.timeZone,
      );
      const { matching, other } = await splitOrdersByOrderStatus(
        this.prisma,
        tenantId,
        {
          items: {
            some: {
              deletedAt: null,
              labReports: {
                some: date ? { AND: [reportScope, date] } : reportScope,
              },
            },
          },
        },
        filters.orderStatus,
      );
      // One database query takes at most 32,767 values in a list. Send whichever half of the candidate orders is
      // smaller (as "is one of" or "is none of"); only when both exceed the limit is the range too wide.
      if (matching.length <= MAX_ORDER_ID_LIST) {
        lookups.orderStatusOrderIds = matching;
      } else if (other.length <= MAX_ORDER_ID_LIST) {
        lookups.orderStatusExcludedOrderIds = other;
      } else {
        throw new WorklistOrderStatusRangeTooWideException(
          matching.length + other.length,
        );
      }
    }
    return lookups;
  }

  /**
   * The partner names AS STORED on the tenant's live EXTERNAL transfers that the chosen External Ref. Center
   * stands for: same name ignoring letter case, edge spaces and accent encoding (`normalizePartnerName`). The
   * report filter then compares these stored values exactly, so `%`, `_` and `\` in a name stay plain characters.
   *
   * @param tenantId the lab's tenant
   * @param name the partner name the filter was given (already trimmed)
   */
  private async storedExternalPartnerNames(
    tenantId: string,
    name: string,
  ): Promise<string[]> {
    const wanted = normalizePartnerName(name);
    const groups = await this.prisma.sampleTransfer.groupBy({
      by: ['externalPartnerName'],
      where: {
        tenantId,
        deletedAt: null,
        kind: TransferKind.EXTERNAL,
        externalPartnerName: { not: null },
      },
    });
    return groups
      .map((g) => g.externalPartnerName)
      .filter(
        (stored): stored is string =>
          stored !== null && normalizePartnerName(stored) === wanted,
      );
  }

  private buildListWhere(
    tenantId: string,
    scope: WorklistBranchScope,
    filters: ListLabReportsDto,
    scopeIds: string[],
    members: MemberEntryMatches = NO_MEMBER_MATCHES,
  ): Prisma.LabReportWhereInput {
    const where: Prisma.LabReportWhereInput = {
      tenantId,
      deletedAt: null,
    };
    this.applyBranchScope(where, scope);

    if (filters.status) where.status = filters.status;
    // Rules that are an "either / or" on the report, ANDed below.
    const reportAnd: Prisma.LabReportWhereInput[] = [];
    if (filters.urgent) reportAnd.push(urgentWhere());
    if (filters.source === 'IN_HOUSE')
      reportAnd.push({ NOT: outsourcedWhere() });
    if (filters.source === 'OUTSOURCE') reportAnd.push(outsourcedWhere());
    // Standalone "Outsource" checkbox (distinct from the source pill above):
    // the superset `isReferral` signal — outsourced-out PLUS samples accepted
    // into this branch via an INTERNAL transfer (/accession/referral-orders) or
    // forwarded on an accepted EXTERNAL/OUTSOURCE transfer. A plain equality on
    // the denormalized flag; see LabReport.isReferral.
    if (filters.outsource) {
      reportAnd.push({ OR: [{ isReferral: true }, outsourcedWhere()] });
    }
    // Explicit "Department" dropdown filter: match the report's OWN denormalized
    // department directly (same column the visibility scope uses). Previously this
    // joined through orderItem.branchLabTest.departmentId, which is null for panel
    // order items, so filtering by a department never returned panel-member reports
    // in that department.
    if (filters.departmentId) where.departmentId = filters.departmentId;
    // Category / Sub-category: the report's own test (`labTestId` is the master test's id for a standalone test AND
    // for a panel member) is one of the tests in that classification. An empty list matches no report.
    if (members.classificationLabTestIds) {
      where.labTestId = { in: members.classificationLabTestIds };
    }

    const orderItem: Prisma.OrderItemWhereInput = {};
    // The "Lab Test"/"Lab Panel" filter's id may be either a specific
    // BranchLabTest/BranchLabPanel.id or that row's sourceLabTestId/
    // sourceLabPanelId — the same master test/panel is copied into every
    // pricing list as its own row, and the Reporting dropdown (getOptions)
    // sends the shared source id so one filter selection matches the test/
    // panel regardless of which list's copy a given order actually used.
    // A panel member's report has no test on its order line (the line is the panel), so a Lab Test filter
    // also matches it through its member entry; `reportAnd` collects those report-level alternatives (and the
    // sample-based rules: collection date, Outsource / Internal / External Ref. Center). The
    // Department filter (`where.departmentId`, above) is ANDed on the report itself, so it needs no handling here.
    if (filters.branchLabTestId) {
      const branchLabTestWhere: Prisma.BranchLabTestWhereInput = {
        OR: [
          { id: filters.branchLabTestId },
          { sourceLabTestId: filters.branchLabTestId },
        ],
      };
      if (members.testFilter.length > 0) {
        reportAnd.push({
          OR: [
            { orderItem: { branchLabTest: branchLabTestWhere } },
            { memberBranchLabTestId: { in: members.testFilter } },
          ],
        });
      } else {
        orderItem.branchLabTest = branchLabTestWhere;
      }
    }
    if (filters.branchLabPanelId) {
      orderItem.branchLabPanel = {
        OR: [
          { id: filters.branchLabPanelId },
          { sourceLabPanelId: filters.branchLabPanelId },
        ],
      };
    }
    if (filters.orderId) {
      orderItem.orderId = filters.orderId;
    }
    if (filters.sampleStatus) {
      orderItem.orderSampleTests = {
        some: { sample: { status: filters.sampleStatus }, deletedAt: null },
      };
    }
    // Order-level filters, joined through OrderItem.order.
    const order: Prisma.OrderWhereInput = {};
    // The date filter is the day the report's sample was COLLECTED (falling back to the order date when nothing
    // was collected yet) - see `reportDateWhere`; not the report's own `createdAt`, which is stamped when the
    // sample is accepted and can be days later. It is a rule on the report (samples), so it is ANDed below,
    // not put on the order. Outsource Center and Internal / External Ref. Center are sample rules too.
    if (filters.referredByDoctorId) {
      order.referredByDoctorId = filters.referredByDoctorId;
    }
    if (filters.referralPanelId) {
      order.referralPanelId = filters.referralPanelId;
    }
    const sampleRules = [
      reportDateWhere(filters.dateFrom, filters.dateTo, scope.timeZone),
      filters.outsourceCenterId
        ? outsourceCenterWhere(filters.outsourceCenterId)
        : undefined,
      filters.internalCenterId
        ? internalCenterWhere(filters.internalCenterId)
        : undefined,
      members.externalPartnerNames
        ? externalCenterWhere(members.externalPartnerNames)
        : undefined,
    ];
    for (const rule of sampleRules) {
      if (rule) reportAnd.push(rule);
    }
    // Order Status: the order is one of those whose overall status is the one asked for (resolved up front), or -
    // when that list would be too long - not one of the other candidate orders.
    if (members.orderStatusOrderIds) {
      order.id = { in: members.orderStatusOrderIds };
    } else if (members.orderStatusExcludedOrderIds) {
      order.id = { notIn: members.orderStatusExcludedOrderIds };
    }
    if (filters.homeCollection) {
      order.diagnostics = { is: { isHomeVisit: true } };
    }
    if (filters.patientId) {
      order.patientId = filters.patientId;
    }
    if (Object.keys(order).length > 0) orderItem.order = order;

    // Search bar (LABORATORY.docx §1.1 element 4): Patient Name, Order ID, Test
    // Name, Ref Panel, and the Sample Barcode (the Barcode column the row shows).
    // Spans both OrderItem-level fields (Test Name, via the
    // branch lab test/panel snapshot; Barcode, via the order line's samples) and Order-level fields (Order ID, Patient
    // Name, Ref Panel) — combined as a top-level OR so a hit on any one field
    // matches, independent of the other orderItem/order filters above (which
    // still apply as an AND alongside this, via Prisma's implicit top-level AND).
    // The text is trimmed first (a scanner or a stray space around a barcode / order id must not make it match
    // nothing), a blank search is no search, and `%`, `_` and `\` are matched as typed (Prisma hands `contains`
    // to LIKE as it is, so an unescaped `%` would match every row).
    const typedSearch = filters.search?.trim();
    if (typedSearch) {
      const search = escapeLike(typedSearch);
      // Bug fix: a full-name search (e.g. "Hiroshi Tanaka") never matched
      // anything, because firstName/lastName were only ever checked against
      // the whole search string independently — neither field alone
      // contains a two-word string. Splitting on whitespace and requiring
      // every word to be found somewhere across first/middle/last name (in
      // any order) fixes full-name search without changing single-word
      // search behavior at all (a 1-word split is just the original check).
      const searchWords = typedSearch
        .split(/\s+/)
        .filter(Boolean)
        .map(escapeLike);
      const patientNameMatchesEveryWord: Prisma.PatientWhereInput = {
        AND: searchWords.map((word) => ({
          OR: [
            { firstName: { contains: word, mode: 'insensitive' as const } },
            { middleName: { contains: word, mode: 'insensitive' as const } },
            { lastName: { contains: word, mode: 'insensitive' as const } },
          ],
        })),
      };
      const searchOrderItemOr: Prisma.OrderItemWhereInput[] = [
        {
          branchLabTest: {
            is: { testName: { contains: search, mode: 'insensitive' } },
          },
        },
        {
          branchLabPanel: {
            is: { panelName: { contains: search, mode: 'insensitive' } },
          },
        },
        // The Barcode column: the barcode of any live sample linked to this order
        // line. One barcode is shared by every sample of a grouping bucket, so a
        // scanned tube lists every test on it. Same case-insensitive "contains" as
        // the Accession search; the same link the Sample Status filter above uses.
        {
          orderSampleTests: {
            some: {
              deletedAt: null,
              sample: { barcode: { contains: search, mode: 'insensitive' } },
            },
          },
        },
        {
          order: {
            is: {
              OR: [
                { orderCode: { contains: search, mode: 'insensitive' } },
                { patient: patientNameMatchesEveryWord },
                {
                  referralPanel: {
                    is: { name: { contains: search, mode: 'insensitive' } },
                  },
                },
              ],
            },
          },
        },
      ];
      if (members.search.length > 0) {
        // A panel member's report has no test on its order line, so its name is matched through its own member
        // entry; the order-line fields (patient, order id, barcode ...) apply to it as to every report.
        reportAnd.push({
          OR: [
            { orderItem: { OR: searchOrderItemOr } },
            { memberBranchLabTestId: { in: members.search } },
          ],
        });
      } else {
        orderItem.OR = searchOrderItemOr;
      }
    }
    if (reportAnd.length > 0) {
      const existing = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      where.AND = [...existing, ...reportAnd];
    }
    where.orderItem = orderItem;
    // Department visibility scope (mandatory, not a user filter): a report is
    // visible when its test/panel's department is unassigned (NULL → everyone) or
    // one of the caller's mapped departments - the department of the setup the
    // branch that is LOOKING uses (see `applyDepartmentScope`). Applied before
    // pagination/counts.
    this.applyDepartmentScope(where, scope, scopeIds);

    // B2B Referral Panel isolation: constrain reports to the panel's orders
    // (nested via orderItem.order). Runs last so it merges with any filters above.
    applyB2bLabReportScope(where, getReferralPanelId());

    // Source pill (ALL/IN_HOUSE/OUTSOURCE) is wired above via LabReport.isOutsourced.
    // Home Collection is wired above via OrderDiagnostics.isHomeVisit (a
    // booking-level flag on the whole Order, joined through OrderItem.order).
    // TAT alert pills are explicitly out of scope per LABORATORY.docx.
    return where;
  }

  /**
   * Department visibility, per branch (each branch applies ITS OWN department for the
   * test): for the reports a branch HOLDS, the department of the entry that branch
   * works the test with - the order line's own entry until the report was sent to it,
   * then the entry it chose on Accept (`LabReport.performingBranchLabTestId`); for the
   * reports it only SENT (the sender view), the order line's entry. Unassigned
   * (NULL department) entries are visible to all; a user with no department sees only
   * those. ANDed with the branch scope, so a row must pass both.
   */
  private applyDepartmentScope(
    where: Prisma.LabReportWhereInput,
    scope: WorklistBranchScope,
    scopeIds: string[],
  ): void {
    const rules = usableRules(scope);
    if (rules.length === 0) return; // the branch scope already matches nothing
    // The report's OWN denormalized department (stamped at creation from the
    // test's own department — the panel MEMBER test's for a panel-member report,
    // the standalone test's otherwise; mirrors OrderSample.departmentId). Filtered
    // directly on the report, NOT joined through orderItem.branchLabTest /
    // branchLabPanel: that join resolved a panel member to the PANEL's single
    // department and hid it from the member test's own department. A report is
    // visible when its department is unassigned (NULL → everyone) or one of the
    // caller's; a user with NO department is UNRESTRICTED — they see every
    // report regardless of department (an empty `{}` fragment adds no
    // constraint), mirroring the Accession In-House rule
    // (`OrderSampleService.departmentScopeForSamples`).
    const lineOk: Prisma.LabReportWhereInput =
      scopeIds.length > 0
        ? { OR: [{ departmentId: null }, { departmentId: { in: scopeIds } }] }
        : {};
    const entryOk: Prisma.BranchLabTestWhereInput =
      scopeIds.length > 0
        ? { OR: [{ departmentId: null }, { departmentId: { in: scopeIds } }] }
        : {};
    const heldOk: Prisma.LabReportWhereInput = {
      OR: [
        { performingBranchLabTestId: null, ...lineOk },
        {
          performingBranchLabTestId: { not: null },
          performingEntry: { is: entryOk },
        },
      ],
    };
    const perBranch = rules.map(
      (rule): Prisma.LabReportWhereInput =>
        rule.senderLinked
          ? {
              OR: [
                { branchId: rule.branchId, ...heldOk },
                { branchId: { not: rule.branchId }, ...lineOk },
              ],
            }
          : { branchId: rule.branchId, ...heldOk },
    );
    const and = where.AND;
    where.AND = [
      ...(Array.isArray(and) ? and : and ? [and] : []),
      { OR: perBranch },
    ];
  }

  /**
   * The Reporting Worklist page.
   * @param scope the branches (and per-branch visible statuses) this request
   *   covers — resolved by the controller from the caller's branch + Technician-
   *   module access (see `TechnicianBranchAccessService.resolveScope`)
   * @param viewerBranchId the caller's active branch: the screen shows that branch's own sample
   *   in the Barcode and Sample Status columns, so sorting by them reads the same one
   */
  async findAll(
    tenantId: string,
    scope: WorklistBranchScope,
    filters: ListLabReportsDto,
    personId: string,
    viewerBranchId?: string | null,
  ) {
    const scopeIds = await this.userDepartmentScope.resolveDepartmentIds(
      tenantId,
      personId,
    );
    const members = await this.resolveMemberEntryMatches(
      tenantId,
      scope,
      filters,
    );
    const where = this.buildListWhere(
      tenantId,
      scope,
      filters,
      scopeIds,
      members,
    );
    const page = filters.page ?? 1;
    const limit = filters.limit ?? 25;

    // Worklist order matches the Accession worklist: newest first by when the
    // order's newest sample was created (see `sortWorklistMatches`). Prisma can't
    // order by a to-many aggregate, so the page is picked in two steps.
    // With `sortBy`, that order is only the tie-break under the chosen column.
    const { pageIds, total } = await this.pageWorklistReportIds(
      tenantId,
      scope,
      where,
      page,
      limit,
      filters.sortBy && {
        sortBy: filters.sortBy,
        dir: filters.sortOrder ?? 'asc',
        viewerBranchId: viewerBranchId ?? null,
      },
    );
    const rows = await this.fetchWorklistRowsInOrder(tenantId, pageIds);

    let worklistRows = rows.map(toWorklistRow);
    worklistRows = await this.attachBranchNames(tenantId, worklistRows);
    worklistRows = await this.attachDepartmentNames(tenantId, worklistRows);
    worklistRows = await this.attachMemberTestNames(worklistRows);
    worklistRows = await this.attachResultTypes(worklistRows);
    worklistRows = await this.attachSampleStatuses(tenantId, worklistRows);
    worklistRows = await this.attachProvisionalInfo(tenantId, worklistRows);
    worklistRows = await this.attachNoteCounts(tenantId, worklistRows);
    worklistRows = await this.attachDisplayBranch(
      tenantId,
      scope,
      worklistRows,
    );
    worklistRows = await this.attachReturnedByReceiver(tenantId, worklistRows);
    worklistRows = await this.attachOutsourceSentBack(tenantId, worklistRows);
    worklistRows = await this.attachAccessMode(tenantId, scope, worklistRows);
    worklistRows = await this.attachLockedByNames(worklistRows);

    // Analytical-TAT band per row (SRS §6.2/§8): frozen snapshot for approved
    // reports, live compute for in-flight ones — batched over the whole page.
    // `computeBandsForReports` reads ONE branch's calendar/timezone, so rows of
    // different branches (an "All Branches" page) are computed per branch.
    const tatByReport = new Map<string, WorklistTat>();
    for (const [rowBranchId, branchRows] of rowsByHoldingBranch(scope, rows)) {
      const bands = await this.tatService.computeBandsForReports(
        tenantId,
        rowBranchId,
        branchRows,
      );
      for (const [reportId, tat] of bands) tatByReport.set(reportId, tat);
    }
    worklistRows = worklistRows.map((r) => ({
      ...r,
      tat: tatByReport.get(r.id) ?? null,
    }));
    worklistRows = await this.attachMultiStepProcess(worklistRows);

    // `data` (not `rows`) — ResponseInterceptor.isPaginated() only lifts
    // total/page/limit into the envelope's `meta` block when the array field
    // is literally named `data` (every other paginated list endpoint in this
    // codebase already follows this; this one didn't, so `GET /lab-reports`
    // was returning a non-standard envelope with no `meta.total/page/limit`).
    return { data: worklistRows, total, page, limit };
  }

  /**
   * One worklist page of report ids, in worklist order, plus the total number of
   * matching reports. Fetches only ids + the two timestamps the ordering needs
   * for every report that passed the filters, ranks them with
   * {@link sortWorklistMatches}, and slices the page — the full rows are loaded
   * afterwards for that page only ({@link fetchWorklistRowsInOrder}).
   * @param scope the branches this request covers. A report is ranked by its
   *   order's newest sample at the report's OWN branch (a transferred copy at
   *   another branch must not push this branch's rows up or down), so an "All
   *   Branches" page ranks each branch's rows against that branch's samples.
   * @param sort the column to sort by; the order above then only separates equal rows
   */
  private async pageWorklistReportIds(
    tenantId: string,
    scope: WorklistBranchScope,
    where: Prisma.LabReportWhereInput,
    page: number,
    limit: number,
    sort?: WorklistSort,
  ): Promise<{ pageIds: string[]; total: number }> {
    const found = await this.prisma.labReport.findMany({
      where,
      select: {
        id: true,
        createdAt: true,
        branchId: true,
        orderItem: {
          select: { orderId: true, order: { select: { createdAt: true } } },
        },
      },
    });
    // The ordering util keys its lookup on `orderId`; here that key is
    // `<branchId>:<orderId>`, so one order's reports at different branches are
    // ranked (and kept together) per branch.
    const fallbackBranchId = scope.rules[0]?.branchId ?? '';
    const rankKey = (branchId: string | null, orderId: string): string =>
      `${branchId ?? fallbackBranchId}:${orderId}`;
    const matches: WorklistMatch[] = found.map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      orderId: rankKey(r.branchId, r.orderItem.orderId),
      orderCreatedAt: r.orderItem.order.createdAt,
    }));
    const orderIdsByBranch = new Map<string, Set<string>>();
    for (const r of found) {
      const branchId = r.branchId ?? fallbackBranchId;
      if (!branchId) continue;
      const set = orderIdsByBranch.get(branchId) ?? new Set<string>();
      set.add(r.orderItem.orderId);
      orderIdsByBranch.set(branchId, set);
    }
    const latestSampleByOrder = new Map<string, Date>();
    for (const [branchId, orderIds] of orderIdsByBranch) {
      const latest = await this.latestSampleCreatedByOrder(tenantId, branchId, [
        ...orderIds,
      ]);
      for (const [orderId, createdAt] of latest) {
        latestSampleByOrder.set(rankKey(branchId, orderId), createdAt);
      }
    }
    const newestFirst = sortWorklistMatches(matches, latestSampleByOrder).map(
      (m) => m.id,
    );
    const ordered = sort
      ? rankReportIds(
          newestFirst,
          await this.worklistSortValues(tenantId, scope, newestFirst, sort),
          sort.dir,
        )
      : newestFirst;
    const start = (page - 1) * limit;
    return {
      pageIds: ordered.slice(start, start + limit),
      total: ordered.length,
    };
  }

  /**
   * What each report shows in the sorted column. Uses the same resolvers as the page itself
   * (`attach*`, the TAT computation), so a row is always ranked by the value the user sees.
   * Read in chunks so a wide date range never exceeds the database's bind-parameter limit.
   */
  private async worklistSortValues(
    tenantId: string,
    scope: WorklistBranchScope,
    ids: string[],
    sort: WorklistSort,
  ): Promise<Map<string, WorklistSortValue[]>> {
    const values = new Map<string, WorklistSortValue[]>();
    const CHUNK = 5000;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const reports = await this.prisma.labReport.findMany({
        where: { id: { in: ids.slice(i, i + CHUNK) }, tenantId },
        select: WORKLIST_SORT_SELECT,
      });
      const chunk = await this.sortValuesOfReports(
        tenantId,
        scope,
        reports,
        sort,
      );
      for (const [id, shown] of chunk) values.set(id, shown);
    }
    return values;
  }

  /** One chunk of {@link worklistSortValues}: `[report id, the value(s) its cell shows]`. */
  private async sortValuesOfReports(
    tenantId: string,
    scope: WorklistBranchScope,
    reports: WorklistSortRow[],
    { sortBy, viewerBranchId }: WorklistSort,
  ): Promise<Array<[string, WorklistSortValue[]]>> {
    const each = (
      read: (r: WorklistSortRow) => WorklistSortValue,
    ): Array<[string, WorklistSortValue[]]> =>
      reports.map((r) => [r.id, [read(r)]]);

    switch (sortBy) {
      case 'orderCode':
        return each((r) => r.orderItem.order.orderCode);
      case 'orderDate':
        return each((r) => r.orderItem.order.orderDate.getTime());
      case 'patientName':
        return each((r) => personName(r.orderItem.order.patient));
      case 'referredBy':
        return each((r) => personName(r.orderItem.order.referredByDoctor));
      case 'referralPanel':
        return each((r) => r.orderItem.order.referralPanel?.name ?? null);
      case 'reportStatus':
        return each((r) => reportStatusRank(r.status));
      case 'department': {
        const rows = await this.attachDepartmentNames(
          tenantId,
          reports.map((r) => ({
            id: r.id,
            departmentId: worklistDepartmentId(r),
            department: null as LabReportWorklistRow['department'],
          })),
        );
        return rows.map((r) => [r.id, [r.department?.name ?? null]]);
      }
      case 'testName': {
        const rows = await this.attachMemberTestNames(
          reports.map((r) => ({
            id: r.id,
            memberBranchLabTestId: r.memberBranchLabTestId,
            test: worklistTest(r),
          })),
        );
        return rows.map((r) => [r.id, [r.test?.name ?? null]]);
      }
      case 'barcode':
      case 'sampleStatus': {
        const rows = await this.attachSampleStatuses(
          tenantId,
          reports.map(toSampleRow),
        );
        return rows.map((r) => [
          r.id,
          viewerSampleIndexes(r.sampleBranchIds, viewerBranchId).map((i) =>
            sortBy === 'barcode'
              ? (r.sampleBarcodes[i] ?? null)
              : sampleStatusRank(r.sampleStatuses[i]!),
          ),
        ]);
      }
      case 'branch': {
        const named = await this.attachBranchNames(
          tenantId,
          reports.map(toSampleRow),
        );
        const rows = await this.attachDisplayBranch(
          tenantId,
          scope,
          await this.attachSampleStatuses(tenantId, named),
        );
        return rows.map((r) => [
          r.id,
          [r.displayBranch?.name ?? r.branch?.name ?? null],
        ]);
      }
      case 'tat': {
        const out: Array<[string, WorklistSortValue[]]> = [];
        for (const [branchId, rows] of rowsByHoldingBranch(scope, reports)) {
          const tats = await this.tatService.computeExactForReports(
            tenantId,
            branchId,
            rows,
          );
          for (const [id, { netMinutes, maxTatMinutes }] of tats) {
            // time left, as the TAT Time column shows it (an overdue report shows 0; the longest
            // overdue leads)
            const left =
              netMinutes === null || maxTatMinutes === null
                ? null
                : maxTatMinutes - netMinutes;
            out.push([id, [left]]);
          }
        }
        return out;
      }
    }
  }

  /**
   * `orderId → newest live sample's createdAt` at the given branch, for the
   * orders in view. Queried in chunks so a large worklist never exceeds the
   * database's bind-parameter limit.
   */
  private async latestSampleCreatedByOrder(
    tenantId: string,
    branchId: string,
    orderIds: string[],
  ): Promise<Map<string, Date>> {
    const latest = new Map<string, Date>();
    const CHUNK = 5000;
    for (let i = 0; i < orderIds.length; i += CHUNK) {
      const groups = await this.prisma.orderSample.groupBy({
        by: ['orderId'],
        where: {
          tenantId,
          branchId,
          deletedAt: null,
          orderId: { in: orderIds.slice(i, i + CHUNK) },
        },
        _max: { createdAt: true },
      });
      for (const g of groups) {
        if (g._max.createdAt) latest.set(g.orderId, g._max.createdAt);
      }
    }
    return latest;
  }

  /** Load the full worklist rows for `ids`, returned in exactly that order. */
  private async fetchWorklistRowsInOrder(
    tenantId: string,
    ids: string[],
  ): Promise<LabReportListRow[]> {
    if (ids.length === 0) return [];
    const fetched = await this.prisma.labReport.findMany({
      where: { id: { in: ids }, tenantId },
      include: LAB_REPORT_LIST_INCLUDE,
    });
    const byId = new Map(fetched.map((r) => [r.id, r]));
    return ids
      .map((id) => byId.get(id))
      .filter((r): r is LabReportListRow => r !== undefined);
  }

  /**
   * Resolves the Branch column (LABORATORY.docx §1.2) with one batched lookup
   * per page instead of a per-row query. `branchId` is a logical ref (no
   * Prisma relation — `Branch` has none anywhere in this codebase today), so
   * this mirrors `getOptions`'s existing plain-lookup pattern rather than
   * adding the schema's first real Branch relation.
   */
  private async attachBranchNames<
    T extends Pick<LabReportWorklistRow, 'branchId' | 'branch'>,
  >(tenantId: string, rows: T[]): Promise<T[]> {
    const branchIds = [
      ...new Set(
        rows.map((r) => r.branchId).filter((id): id is string => id !== null),
      ),
    ];
    if (branchIds.length === 0) return rows;

    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, tenantId, deletedAt: null },
      select: { id: true, name: true },
    });
    const nameById = new Map(branches.map((b) => [b.id, b.name]));

    return rows.map((row) => ({
      ...row,
      branch:
        row.branchId && nameById.has(row.branchId)
          ? { id: row.branchId, name: nameById.get(row.branchId)! }
          : null,
    }));
  }

  /**
   * Resolves the Department column (LABORATORY.docx §1.2) the same way as
   * `attachBranchNames` — one batched lookup per page. `BranchLabTest.
   * departmentId`/`BranchLabPanel.departmentId` are logical refs (nullable,
   * no Prisma relation) — no different from `branchId`'s treatment above.
   * Replaces the frontend's prior string-matching-on-test-name workaround.
   */
  private async attachDepartmentNames<
    T extends Pick<LabReportWorklistRow, 'departmentId' | 'department'>,
  >(tenantId: string, rows: T[]): Promise<T[]> {
    const departmentIds = [
      ...new Set(
        rows
          .map((r) => r.departmentId)
          .filter((id): id is string => id !== null),
      ),
    ];
    if (departmentIds.length === 0) return rows;

    const departments = await this.prisma.department.findMany({
      where: { id: { in: departmentIds }, tenantId, deletedAt: null },
      select: { id: true, name: true },
    });
    const nameById = new Map(departments.map((d) => [d.id, d.name]));

    return rows.map((row) => ({
      ...row,
      department:
        row.departmentId && nameById.has(row.departmentId)
          ? { id: row.departmentId, name: nameById.get(row.departmentId)! }
          : null,
    }));
  }

  /**
   * Fills in `test.name` (and, incidentally, keeps `test.kind: 'TEST'`) for a
   * panel-member row — `toWorklistRow` can only stamp a placeholder empty
   * name for `memberBranchLabTestId`, since resolving it to a real
   * `BranchLabTest.testName` needs an actual query (a logical ref, no Prisma
   * relation — same treatment as `attachBranchNames`/`attachDepartmentNames`
   * above). No-op for every non-panel-member row (the common case).
   */
  private async attachMemberTestNames<
    T extends Pick<LabReportWorklistRow, 'memberBranchLabTestId' | 'test'>,
  >(rows: T[]): Promise<T[]> {
    const memberIds = [
      ...new Set(
        rows
          .map((r) => r.memberBranchLabTestId)
          .filter((id): id is string => id !== null),
      ),
    ];
    if (memberIds.length === 0) return rows;

    const branchLabTests = await this.prisma.branchLabTest.findMany({
      where: { id: { in: memberIds }, deletedAt: null },
      select: { id: true, testName: true },
    });
    const nameById = new Map(branchLabTests.map((t) => [t.id, t.testName]));

    return rows.map((row) => {
      if (!row.memberBranchLabTestId || !row.test) return row;
      const name = nameById.get(row.memberBranchLabTestId);
      if (name === undefined) return row;
      return { ...row, test: { ...row.test, name } };
    });
  }

  /**
   * Resolves this report's department/category/sub-category used to pick the
   * Approve modal's signatory candidates, without needing the report's full
   * detail payload — used by `getSignatoryCandidatesInternal`.
   *
   * Resolution priority:
   * 1. `performingEntry` — once the report was sent to another branch, THAT
   *    branch's Lab Test List entry decides department / category.
   * 2. `memberBranchLabTestId` — a panel-member report (one `LabReport` per
   *    member test) classifies by the MEMBER test's own department, NOT the
   *    panel line's single department. When a panel sits in one department but
   *    a member test sits in another, the signatories must come from the member
   *    test's department (the panel is "broken into tests" for reporting). The
   *    department is read from the denormalized `LabReport.departmentId` — the
   *    same member-test department the Reporting worklist's visibility scope
   *    uses — so signatories and visibility always agree; category /
   *    sub-category have no denormalized column, so they are read live from the
   *    member's own `BranchLabTest`.
   * 3. Otherwise the order line's `branchLabTest` (standalone test) or
   *    `branchLabPanel` (a grandfathered pre-breakdown panel report, whose
   *    `memberBranchLabTestId` is null). `BranchLabPanel` has no `subCategoryId`
   *    column, so such a panel report's `subCategoryId` is always null.
   */
  private async resolveReportClassificationIds(
    id: string,
    tenantId: string,
    branchId: string,
  ): Promise<{
    departmentId: string | null;
    categoryId: string | null;
    subCategoryId: string | null;
    report: { branchId: string | null };
  }> {
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId, deletedAt: null },
      select: {
        branchId: true,
        // which panel member test this report is for (null = non-panel or an
        // old-style grandfathered panel report) and that member's denormalized
        // department
        memberBranchLabTestId: true,
        departmentId: true,
        // the entry the holding branch works the test with (null = the order line's)
        performingEntry: {
          select: {
            departmentId: true,
            categoryId: true,
            subCategoryId: true,
          },
        },
        orderItem: {
          select: {
            branchLabTest: {
              select: {
                departmentId: true,
                categoryId: true,
                subCategoryId: true,
              },
            },
            branchLabPanel: {
              select: { departmentId: true, categoryId: true },
            },
          },
        },
      },
    });
    if (!report) throw new LabReportNotFoundException(id);
    // Approval signatories follow the HOLDING branch's own setup: once the report was
    // sent to another branch, that branch's entry decides department / category.
    if (report.performingEntry) {
      return {
        departmentId: report.performingEntry.departmentId,
        categoryId: report.performingEntry.categoryId,
        subCategoryId: report.performingEntry.subCategoryId,
        report: { branchId: report.branchId },
      };
    }
    // Panel-member report: classify by the member test, not the panel line, so
    // a panel and its member tests belonging to different departments each pick
    // signatories from their own department.
    if (report.memberBranchLabTestId) {
      const member = await this.prisma.branchLabTest.findFirst({
        where: {
          id: report.memberBranchLabTestId,
          tenantId,
          deletedAt: null,
        },
        select: { departmentId: true, categoryId: true, subCategoryId: true },
      });
      return {
        // prefer the denormalized member-test department (branch-entry-first
        // with source-test fallback, resolved at report creation); fall back to
        // the member's live department if, for an older report, it was never
        // stamped.
        departmentId: report.departmentId ?? member?.departmentId ?? null,
        categoryId: member?.categoryId ?? null,
        subCategoryId: member?.subCategoryId ?? null,
        report: { branchId: report.branchId },
      };
    }
    return {
      departmentId:
        report.orderItem.branchLabTest?.departmentId ??
        report.orderItem.branchLabPanel?.departmentId ??
        null,
      categoryId:
        report.orderItem.branchLabTest?.categoryId ??
        report.orderItem.branchLabPanel?.categoryId ??
        null,
      subCategoryId: report.orderItem.branchLabTest?.subCategoryId ?? null,
      report: { branchId: report.branchId },
    };
  }

  /**
   * Resolves the up-to-3 signatory candidates for a report's Approve modal
   * (LABORATORY.docx "Signatory Authority Selection - Approval Pop-up
   * Logic"). Which classification axis governs the lookup — Department,
   * Category, or Sub-Category — is driven by the branch's
   * `TechnicianSetting.signatoryBasis` ("Signatory Depends Based On" in
   * Technician Settings → Laboratory Permissions); this resolves the report's
   * id for that axis (via `resolveReportClassificationIds`) and queries the
   * matching person-mapping table (`DepartmentPersonMapping` /
   * `CategoryPersonMapping` / `SubCategoryPersonMapping` — field-for-field
   * identical for this purpose: `personId`, `type`, `branchId`,
   * `isSignatory`, `priority`), filtered to `isSignatory: true`, scoped to
   * this report's branch or tenant-wide (`branchId: null`), excluding
   * `EXTERNAL_REFERRAL` (a referral source signing a lab report doesn't fit
   * clinical sign-off practice), sorted by `priority` ascending and capped at
   * 3. When two mappings tie on the same priority, a branch-specific row
   * wins over a tenant-wide one; if still tied, the earliest-created row
   * wins (the `createdAt asc` secondary order below). Each candidate's
   * display name is resolved from `Person` (type USER) or `Doctor` (type
   * CONSULTANT_DOCTOR/REPORTING_DOCTOR) — a soft-deleted underlying record
   * leaves the candidate in the list with `resolvable: false` rather than
   * silently dropping it (dropping would shift a later slot into its place
   * without explanation).
   *
   * Shared by `GET /lab-reports/:id/signatory-candidates` (frontend fetch
   * when the Approve modal opens) and `approve()`'s own re-validation of
   * whatever the client actually submits.
   */
  private async getSignatoryCandidatesInternal(
    id: string,
    tenantId: string,
    branchId: string,
  ): Promise<LabReportSignatoryCandidatesResponse> {
    const [{ departmentId, categoryId, subCategoryId, report }, settings] =
      await Promise.all([
        this.resolveReportClassificationIds(id, tenantId, branchId),
        this.technicianSettingsService.getForBranch(tenantId, branchId),
      ]);

    const basis = settings.signatoryBasis;
    const classificationId =
      basis === 'category'
        ? categoryId
        : basis === 'subCategory'
          ? subCategoryId
          : departmentId;
    // Report the axis actually used back to the caller as `departmentId` for
    // backward compatibility with the response shape — callers only ever
    // used this field to know "is there a governing classification at all",
    // never specifically the department id.
    if (!classificationId) return { departmentId: null, candidates: [] };

    const mappingWhere = {
      tenantId,
      isSignatory: true,
      deletedAt: null,
      type: {
        in: [
          'USER',
          'CONSULTANT_DOCTOR',
          'REPORTING_DOCTOR',
        ] as PersonMappingType[],
      },
      OR: [{ branchId: report.branchId }, { branchId: null }],
    };
    const mappings =
      basis === 'category'
        ? await this.prisma.categoryPersonMapping.findMany({
            where: { ...mappingWhere, categoryId: classificationId },
            orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
          })
        : basis === 'subCategory'
          ? await this.prisma.subCategoryPersonMapping.findMany({
              where: { ...mappingWhere, subCategoryId: classificationId },
              orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
            })
          : await this.prisma.departmentPersonMapping.findMany({
              where: { ...mappingWhere, departmentId: classificationId },
              orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
            });

    // One winner per priority number: prefer branch-specific over tenant-wide;
    // `createdAt asc` above already breaks any remaining tie deterministically.
    const byPriority = new Map<number, (typeof mappings)[number]>();
    for (const m of mappings) {
      const existing = byPriority.get(m.priority);
      if (!existing || (existing.branchId === null && m.branchId !== null)) {
        byPriority.set(m.priority, m);
      }
    }
    const winners = [...byPriority.values()]
      .sort((a, b) => a.priority - b.priority)
      .slice(0, 3);

    const userIds = winners
      .filter((m) => m.type === 'USER')
      .map((m) => m.personId);
    const doctorIds = winners
      .filter(
        (m) => m.type === 'CONSULTANT_DOCTOR' || m.type === 'REPORTING_DOCTOR',
      )
      .map((m) => m.personId);

    const [persons, doctors] = await Promise.all([
      userIds.length
        ? this.prisma.person.findMany({
            where: { id: { in: userIds }, deletedAt: null },
            select: {
              id: true,
              firstName: true,
              middleName: true,
              lastName: true,
              designation: true,
            },
          })
        : Promise.resolve([]),
      doctorIds.length
        ? this.prisma.doctor.findMany({
            where: { id: { in: doctorIds }, tenantId, deletedAt: null },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              signatoryDesignation: true,
              registrationCouncil: true,
            },
          })
        : Promise.resolve([]),
    ]);
    const personById = new Map(persons.map((p) => [p.id, p]));
    const doctorById = new Map(doctors.map((d) => [d.id, d]));

    const candidates: LabReportSignatoryCandidate[] = winners.map(
      (m, index) => {
        if (m.type === 'USER') {
          const p = personById.get(m.personId);
          return {
            slot: (index + 1) as 1 | 2 | 3,
            priority: m.priority,
            personId: m.personId,
            type: 'USER',
            displayName: p
              ? fullName([p.firstName, p.middleName, p.lastName])
              : '(Unavailable)',
            designation: p?.designation ?? null,
            resolvable: Boolean(p),
          };
        }
        const d = doctorById.get(m.personId);
        return {
          slot: (index + 1) as 1 | 2 | 3,
          priority: m.priority,
          personId: m.personId,
          type: m.type as 'CONSULTANT_DOCTOR' | 'REPORTING_DOCTOR',
          displayName: d
            ? fullName([d.firstName, d.lastName])
            : '(Unavailable)',
          designation:
            d?.signatoryDesignation ?? d?.registrationCouncil ?? null,
          resolvable: Boolean(d),
        };
      },
    );

    return { departmentId: classificationId, candidates };
  }

  async getSignatoryCandidates(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<LabReportSignatoryCandidatesResponse> {
    const activeBranchId = this.requireBranch(branchId);
    return this.getSignatoryCandidatesInternal(id, tenantId, activeBranchId);
  }

  /**
   * Resolves the Test Name column's result-type suffix (LABORATORY.docx §1.2 —
   * "Urea — Quantitative", "HIV — Qualitative"). `ResultType` lives on
   * `LabTestResultParam`, one row per parameter of a `LabTest` — a
   * single-parameter test (Urea, HIV — the doc's own examples) has exactly one
   * unambiguous type, but a multi-parameter test (e.g. CBC: Hemoglobin/WBC/
   * Platelets, each with its own type) has no single well-defined type for the
   * test as a whole. Rather than guess one parameter's type, this only sets
   * `test.resultType` when the test has exactly one (non-deleted) param;
   * otherwise it's left null and the column shows the bare test name.
   * `labTestId` is a logical ref (no Prisma relation, per `resolveReferenceRange`
   * above), so this is a plain batched lookup, same shape as the Branch/
   * Department resolvers.
   */
  private async attachResultTypes(
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    const labTestIds = [
      ...new Set(
        rows.map((r) => r.labTestId).filter((id): id is string => id !== null),
      ),
    ];
    if (labTestIds.length === 0) return rows;

    const params = await this.prisma.labTestResultParam.findMany({
      where: { labTestId: { in: labTestIds }, deletedAt: null },
      select: { labTestId: true, resultType: true },
    });

    const paramsByLabTest = new Map<string, (typeof params)[number][]>();
    for (const param of params) {
      const existing = paramsByLabTest.get(param.labTestId);
      if (existing) existing.push(param);
      else paramsByLabTest.set(param.labTestId, [param]);
    }

    return rows.map((row) => {
      if (!row.test || row.test.kind !== 'TEST' || !row.labTestId) return row;
      const testParams = paramsByLabTest.get(row.labTestId);
      const resultType =
        testParams && testParams.length === 1
          ? testParams[0]!.resultType
          : null;
      return { ...row, test: { ...row.test, resultType } };
    });
  }

  /**
   * Resolves the real Accession sample-lifecycle status (and sample id, for
   * the Sample Overview action — ACCESSION.docx §A.10.4/§B.9's already-built
   * `GET /accession/samples/:id`, reused as-is rather than duplicated here)
   * for the worklist's Sample Status column, plus the sample's barcode for
   * the worklist's Barcode column — the client's requirement that
   * "the technician should be able to see all the statuses from both
   * modules" (view-only; this attaches no permission to change them —
   * enforcement is a separate, not-yet-built piece; see the module's own
   * tracking notes). An `OrderItem` can be linked to more than one
   * `OrderSample` (a test needing both a blood tube and a urine cup —
   * see `OrderSampleService.generateForOrderInTx`'s per-sample-type
   * grouping), so `sampleStatuses`/`sampleIds` are index-paired arrays (one
   * entry per distinct sample), not a single picked value — deduped on the
   * (sampleId, status) pair so two different samples sharing a status don't
   * silently drop one id. One batched query per page, same shape as the
   * other `attach*` resolvers above.
   *
   * Since the per-member-test breakdown, several rows can share one
   * `orderItemId` (a panel's member tests, each its own `LabReport`) — a plain
   * `orderItemId`-only lookup would then attach EVERY member test's samples to
   * EVERY row (e.g. a 2-member panel showing "ACCEPTED, ACCEPTED" on both
   * rows instead of one status each). Scoped by `(orderItemId, labTestId)`
   * instead: `OrderSampleTest.labTestId` and `LabReport.labTestId` are both
   * the tenant-master `LabTest.id` (see `OrderSampleService.collectTestUnits`'s
   * `sourceLabTestId` snapshot), so they line up 1:1 per member test. A
   * non-panel or grandfathered-panel row still gets every sample for its
   * `orderItemId` (its `labTestId` is either the item's own single test, or
   * null for a grandfathered panel — in both cases every linked sample is
   * legitimately "this row's", same as before this change).
   */
  /**
   * Marks each row `full` (the caller can work on it at the branch holding it, and
   * it is not locked) or `view` (look and print only). The holder is workable when
   * it is one of the selected branches, or the caller's OWN branch (a report sent
   * by the selected branch that now sits at the caller's home branch — see
   * {@link canWorkAtHolder}). A report listed only because the caller's branch
   * SENT it stays `view` for a user whose own branch is the sender, and a report
   * the holder has sent on is `view` for everyone. The frontend renders `view`
   * rows without actions; every write is still judged by the server at the
   * report's own branch, so this flag grants nothing.
   */
  private async attachAccessMode<
    T extends { id: string; branchId: string | null },
  >(
    tenantId: string,
    scope: WorklistBranchScope,
    rows: T[],
  ): Promise<Array<T & { accessMode: 'full' | 'view' }>> {
    const workable = (r: T): boolean => canWorkAtHolder(scope, r.branchId);
    const heldBranches = [
      ...new Set(
        rows
          .filter(workable)
          .map((r) => r.branchId)
          .filter((b): b is string => !!b),
      ),
    ];
    const lockedIds = new Set<string>();
    for (const branchId of heldBranches) {
      const ids = await findSentOutReportIds(this.prisma, tenantId, branchId);
      ids.forEach((id) => lockedIds.add(id));
    }
    return rows.map((r) => ({
      ...r,
      accessMode: workable(r) && !lockedIds.has(r.id) ? 'full' : 'view',
    }));
  }

  /**
   * Order / Sample / Tech note counts per row (the icons beside the Report Status
   * badge). Counted the way `findNotes` lists them, so a row's count always equals
   * what its hover card and the Notes dialogs show: every live report of the
   * row's order in the branch that holds the row's report (`siblingReportIds`).
   * One query for the whole page.
   */
  private async attachNoteCounts(
    tenantId: string,
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    const orderIds = [
      ...new Set(
        rows.map((r) => r.order?.id).filter((id): id is string => Boolean(id)),
      ),
    ];
    if (orderIds.length === 0) {
      return rows.map((r) => ({ ...r, noteCounts: emptyNoteCounts() }));
    }

    const notes = await this.prisma.labReportNote.findMany({
      where: {
        ...labReportNotesForOrdersWhere(tenantId, orderIds),
        // Includes the row's "Technician Notes" (UPDATE_STATUS), counted as Tech.
        category: { in: listedNoteCategories() },
      },
      select: {
        category: true,
        labReport: {
          select: { branchId: true, orderItem: { select: { orderId: true } } },
        },
      },
    });
    const countsByKey = new Map<string, NoteCounts>();
    for (const n of notes) {
      const key = `${n.labReport.orderItem.orderId}|${n.labReport.branchId ?? ''}`;
      const counts = countsByKey.get(key) ?? emptyNoteCounts();
      const shownAs =
        n.category === LabReportNoteCategory.UPDATE_STATUS
          ? LabReportNoteCategory.TECH
          : n.category;
      if (shownAs in counts) counts[shownAs as keyof NoteCounts] += 1;
      countsByKey.set(key, counts);
    }
    return rows.map((r) => ({
      ...r,
      noteCounts: r.order
        ? {
            ...(countsByKey.get(`${r.order.id}|${r.branchId ?? ''}`) ??
              emptyNoteCounts()),
          }
        : emptyNoteCounts(),
    }));
  }

  /**
   * CR-04: tells each row whether a Provisional Report may be released for it (the test's "Allow
   * Provisional Report" switch, see {@link provisionalAllowedFor}), whether a released copy is live and
   * how many updates were released, so the screen shows "Release Provisional" only where it can work.
   * One batched lookup per page.
   */
  private async attachProvisionalInfo(
    tenantId: string,
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    if (rows.length === 0) return rows;
    const reports = await this.prisma.labReport.findMany({
      where: { id: { in: rows.map((r) => r.id) }, tenantId },
      select: {
        id: true,
        memberBranchLabTestId: true,
        lastReleasedVersionId: true,
        provisionalCount: true,
        performingEntry: {
          select: { allowProvisionalReport: true, sourceLabTestId: true },
        },
        orderItem: {
          select: {
            branchLabPanelId: true,
            branchLabTest: {
              select: { allowProvisionalReport: true, sourceLabTestId: true },
            },
          },
        },
      },
    });
    const memberIds = [
      ...new Set(
        reports
          .filter((r) => !r.performingEntry && r.memberBranchLabTestId)
          .map((r) => r.memberBranchLabTestId as string),
      ),
    ];
    const members = memberIds.length
      ? await this.prisma.branchLabTest.findMany({
          where: { id: { in: memberIds } },
          select: {
            id: true,
            allowProvisionalReport: true,
            sourceLabTestId: true,
          },
        })
      : [];
    const memberById = new Map(members.map((m) => [m.id, m]));
    const byId = new Map(reports.map((r) => [r.id, r]));
    // Time of each report's latest release (Export All); only reports that ever released one need it.
    const releasedIds = reports
      .filter((r) => r.provisionalCount > 0)
      .map((r) => r.id);
    const lastRelease = releasedIds.length
      ? await this.prisma.labReportVersion.groupBy({
          by: ['labReportId'],
          where: {
            labReportId: { in: releasedIds },
            tenantId,
            deletedAt: null,
          },
          _max: { releasedAt: true },
        })
      : [];
    const lastReleaseById = new Map(
      lastRelease.map((g) => [g.labReportId, g._max.releasedAt]),
    );
    const master = await this.masterProvisionalFlags(tenantId, [
      ...reports.flatMap((r) => [r.performingEntry, r.orderItem.branchLabTest]),
      ...members,
    ]);
    return rows.map((row) => {
      const r = byId.get(row.id);
      if (!r) return row;
      return {
        ...row,
        provisionalAllowed: provisionalAllowedFor({
          performingEntry: resolveEntrySwitch(r.performingEntry, master),
          memberEntry: resolveEntrySwitch(
            r.memberBranchLabTestId
              ? memberById.get(r.memberBranchLabTestId)
              : null,
            master,
          ),
          hasMemberTest: !!r.memberBranchLabTestId,
          isPanelLine: !!r.orderItem.branchLabPanelId,
          lineEntry: resolveEntrySwitch(r.orderItem.branchLabTest, master),
        }),
        hasLiveProvisional: r.lastReleasedVersionId != null,
        provisionalCount: r.provisionalCount,
        lastProvisionalReleasedAt: lastReleaseById.get(r.id) ?? null,
      };
    });
  }

  private async attachSampleStatuses<
    T extends Pick<
      LabReportWorklistRow,
      | 'orderItemId'
      | 'memberBranchLabTestId'
      | 'labTestId'
      | 'sampleIds'
      | 'sampleStatuses'
      | 'sampleBarcodes'
      | 'sampleBranchIds'
    >,
  >(tenantId: string, rows: T[]): Promise<T[]> {
    const orderItemIds = [...new Set(rows.map((r) => r.orderItemId))];
    if (orderItemIds.length === 0) return rows;

    const sampleTests = await this.prisma.orderSampleTest.findMany({
      where: { orderItemId: { in: orderItemIds }, tenantId, deletedAt: null },
      select: {
        orderItemId: true,
        labTestId: true,
        sample: {
          select: { id: true, status: true, barcode: true, branchId: true },
        },
      },
    });

    // Group by orderItemId first (every sample of the item — the fallback for
    // a non-panel/grandfathered row), and separately by
    // (orderItemId, labTestId) for the precise per-member-test scoping.
    type SampleInfo = {
      status: SampleStatus;
      barcode: string | null;
      branchId: string | null;
    };
    const byOrderItem = new Map<string, Map<string, SampleInfo>>();
    const byOrderItemAndTest = new Map<string, Map<string, SampleInfo>>();
    for (const { orderItemId, labTestId, sample } of sampleTests) {
      const info: SampleInfo = {
        status: sample.status,
        barcode: sample.barcode,
        branchId: sample.branchId,
      };
      const item =
        byOrderItem.get(orderItemId) ?? new Map<string, SampleInfo>();
      item.set(sample.id, info);
      byOrderItem.set(orderItemId, item);

      if (labTestId) {
        const key = `${orderItemId}:${labTestId}`;
        const scoped =
          byOrderItemAndTest.get(key) ?? new Map<string, SampleInfo>();
        scoped.set(sample.id, info);
        byOrderItemAndTest.set(key, scoped);
      }
    }

    return rows.map((row) => {
      const bySampleId =
        row.memberBranchLabTestId && row.labTestId
          ? byOrderItemAndTest.get(`${row.orderItemId}:${row.labTestId}`)
          : byOrderItem.get(row.orderItemId);
      const entries = bySampleId ? [...bySampleId.entries()] : [];
      return {
        ...row,
        sampleIds: entries.map(([sampleId]) => sampleId),
        sampleStatuses: entries.map(([, info]) => info.status),
        sampleBarcodes: entries.map(([, info]) => info.barcode),
        sampleBranchIds: entries.map(([, info]) => info.branchId),
      };
    });
  }

  /**
   * Marks each row whose report the receiving branch has sent back: the holder
   * branch's own live sample is still Sent and its latest INTERNAL transfer is
   * closed as REPEAT or REJECTED by the receiving branch (see
   * {@link findReceiverReturns}). The report is already reset and back at the
   * sender but stays view-only until the sender decides (Repeat / Error /
   * Retrieve), so the screen can say so instead of "sent to another branch". Needs
   * the sample columns, so it runs after {@link attachSampleStatuses}; one batched
   * transfer lookup per page.
   */
  private async attachReturnedByReceiver(
    tenantId: string,
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    const sentIdsOf = (row: LabReportWorklistRow): string[] =>
      row.sampleIds.filter(
        (id, i) =>
          row.sampleStatuses[i] === SampleStatus.SENT_INTERNAL &&
          row.sampleBranchIds[i] === row.branchId,
      );
    const sentIds = rows.flatMap(sentIdsOf);
    if (sentIds.length === 0) return rows;
    const returns = await findReceiverReturns(this.prisma, tenantId, sentIds);
    if (returns.size === 0) return rows;
    return rows.map((row) => {
      const back = sentIdsOf(row)
        .map((id) => returns.get(id))
        .find((r) => r !== undefined);
      return { ...row, returnedByReceiver: back ?? null };
    });
  }

  /**
   * Marks each row whose report waits on an outsourced sample the outside lab sent back ("Outsourced – Repeated"): the
   * holder branch's samples are all waiting (before Accept / cancelled) or OUTSOURCED, and every outsourced one has its
   * newest outsource transfer closed as Repeat / Rejected. The same rule as `isReportAwaitingSample`, so the screen shows
   * the report view-only exactly when the server refuses the write. Needs the sample columns, so it runs after
   * {@link attachSampleStatuses}; one batched transfer lookup per page.
   */
  private async attachOutsourceSentBack(
    tenantId: string,
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    const heldIdsOf = (row: LabReportWorklistRow): string[] =>
      row.sampleIds.filter((_, i) => row.sampleBranchIds[i] === row.branchId);
    const outsourcedIdsOf = (row: LabReportWorklistRow): string[] =>
      row.sampleIds.filter(
        (id, i) =>
          row.sampleStatuses[i] === SampleStatus.OUTSOURCED &&
          row.sampleBranchIds[i] === row.branchId,
      );
    const candidates = rows.flatMap(outsourcedIdsOf);
    if (candidates.length === 0) return rows;
    const sentBack = await findOutsourceSentBackSampleIds(
      this.prisma,
      tenantId,
      candidates,
    );
    if (sentBack.size === 0) return rows;
    return rows.map((row) => {
      const outsourced = outsourcedIdsOf(row);
      if (outsourced.length === 0) return row;
      // Not locked: a validated result or Error Reported keeps its way forward (Error Reported -> Re-run), the same rule as
      // `isReportAwaitingSample`.
      if (OUTSOURCE_SENT_BACK_UNLOCKED_STATUSES.includes(row.status))
        return row;
      const allWaiting = heldIdsOf(row).every((id) => {
        const i = row.sampleIds.indexOf(id);
        const status = row.sampleStatuses[i]!;
        return (
          AWAITING_SAMPLE_STATUSES.includes(status) ||
          status === SampleStatus.OUTSOURCED
        );
      });
      const back = allWaiting && outsourced.every((id) => sentBack.has(id));
      return back ? { ...row, outsourceSentBack: true } : row;
    });
  }

  /**
   * Resolves the Branch column for the CALLER (see {@link pickDisplayBranchId}). The
   * report is one row held by one branch (`branch`), but after an internal transfer
   * each branch has its own sample: the sender its original, each receiver a copy made
   * by the transfer. The column shows where the caller's own sample came from — the
   * branch that SENT the copy, or the caller's own branch for an original — so a branch
   * that received the report sees who sent it (A -> B -> C: B sees A, C sees B). Needs
   * the sample columns, so it runs after {@link attachSampleStatuses}. Two batched
   * lookups per page (the linked samples, then the transfers that created the copies)
   * and one for the names; a row whose samples none of the caller's branches holds
   * keeps `displayBranch` null and the screen shows `branch`.
   * @param scope the branches this request covers (the caller's "own" branches)
   * @param rows the page's rows, with `sampleIds` already attached
   */
  private async attachDisplayBranch<
    T extends Pick<
      LabReportWorklistRow,
      'sampleIds' | 'branchId' | 'displayBranch'
    >,
  >(tenantId: string, scope: WorklistBranchScope, rows: T[]): Promise<T[]> {
    const sampleIds = [...new Set(rows.flatMap((r) => r.sampleIds))];
    if (sampleIds.length === 0) return rows;

    const samples = await this.prisma.orderSample.findMany({
      where: { id: { in: sampleIds }, tenantId, deletedAt: null },
      select: {
        id: true,
        branchId: true,
        createdAt: true,
        sourceTransferId: true,
      },
    });
    const transferIds = [
      ...new Set(
        samples
          .map((s) => s.sourceTransferId)
          .filter((id): id is string => id !== null),
      ),
    ];
    const transfers =
      transferIds.length === 0
        ? []
        : await this.prisma.sampleTransfer.findMany({
            where: { id: { in: transferIds }, tenantId },
            select: { id: true, branchId: true },
          });
    const senderByTransfer = new Map(transfers.map((t) => [t.id, t.branchId]));
    const infoBySample = new Map(
      samples.map((s) => [
        s.id,
        {
          branchId: s.branchId,
          createdAt: s.createdAt,
          senderBranchId: s.sourceTransferId
            ? (senderByTransfer.get(s.sourceTransferId) ?? null)
            : null,
        },
      ]),
    );

    const viewerBranchIds = new Set(scope.rules.map((r) => r.branchId));
    const idByRow = rows.map((row) =>
      pickDisplayBranchId(
        row.sampleIds.flatMap((id) => {
          const info = infoBySample.get(id);
          return info ? [info] : [];
        }),
        viewerBranchIds,
        row.branchId,
      ),
    );
    const branchIds = [
      ...new Set(idByRow.filter((id): id is string => id !== null)),
    ];
    if (branchIds.length === 0) return rows;

    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, tenantId, deletedAt: null },
      select: { id: true, name: true },
    });
    const nameById = new Map(branches.map((b) => [b.id, b.name]));
    return rows.map((row, i) => {
      const id = idByRow[i] ?? null;
      const name = id ? nameById.get(id) : undefined;
      return { ...row, displayBranch: id && name ? { id, name } : null };
    });
  }

  /**
   * Resolves which tests (if any) are assigned to a multi-step process and
   * which stage they're at (LABORATORY.docx §5.7), for list views like Order
   * Overview that need this at a glance without opening each report's own
   * detail. `MultiStepTestProcess.labReportId` is unique per report, so this
   * is a direct one-query batched lookup — no per-sample fan-out like
   * `attachSampleStatuses`, since a report has at most one multi-step
   * process row. Null for the overwhelming majority of tests, which are
   * never assigned to one.
   */
  private async attachMultiStepProcess(
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    const reportIds = [...new Set(rows.map((r) => r.id))];
    if (reportIds.length === 0) return rows;

    const processes = await this.prisma.multiStepTestProcess.findMany({
      where: { labReportId: { in: reportIds }, deletedAt: null },
      select: { labReportId: true, processType: true, currentStage: true },
    });
    const byReportId = new Map(processes.map((p) => [p.labReportId, p]));

    return rows.map((row) => {
      const process = byReportId.get(row.id);
      return {
        ...row,
        multiStepProcessType: process?.processType ?? null,
        multiStepStage: process?.currentStage ?? null,
      };
    });
  }

  async getCounts(
    tenantId: string,
    scope: WorklistBranchScope,
    filters: ListLabReportsDto,
    personId: string,
  ): Promise<LabReportStatusCounts> {
    const scopeIds = await this.userDepartmentScope.resolveDepartmentIds(
      tenantId,
      personId,
    );
    // The panel members the search / Lab Test filter point at, resolved once for every count below.
    const members = await this.resolveMemberEntryMatches(
      tenantId,
      scope,
      filters,
    );
    const baseWhere = this.buildListWhere(
      tenantId,
      scope,
      { ...filters, status: undefined },
      scopeIds,
      members,
    );

    const statuses = Object.values(LabReportStatus);
    const counts = await Promise.all(
      statuses.map((status) =>
        this.prisma.labReport.count({ where: { ...baseWhere, status } }),
      ),
    );
    const all = await this.prisma.labReport.count({ where: baseWhere });

    const byStatus = Object.fromEntries(
      statuses.map((s, i) => [s, counts[i]]),
    ) as Record<LabReportStatus, number>;

    // Source pill counts (ALL/IN_HOUSE/OUTSOURCE) — same idea as the status
    // counts above: strip the source-related filters (the pill itself, which
    // sets isOutsourced, plus the standalone "Outsource" checkbox, which sets
    // the wider isReferral) so the In-House/Outsource split reflects every
    // OTHER active filter, not whichever source pill/checkbox is selected now.
    const sourceBaseWhere = this.buildListWhere(
      tenantId,
      scope,
      {
        ...filters,
        status: undefined,
        source: undefined,
        outsource: undefined,
      },
      scopeIds,
      members,
    );
    const [inHouse, outsource] = await Promise.all([
      this.prisma.labReport.count({
        where: andAlso(sourceBaseWhere, { NOT: outsourcedWhere() }),
      }),
      this.prisma.labReport.count({
        where: andAlso(sourceBaseWhere, outsourcedWhere()),
      }),
    ]);

    return {
      all,
      pending: byStatus.PENDING,
      partialPending: byStatus.PARTIAL_PENDING,
      saved: byStatus.SAVED,
      validationPending: byStatus.VALIDATION_PENDING,
      resultDone: byStatus.RESULT_DONE,
      provisional: byStatus.PROVISIONAL,
      approved: byStatus.APPROVED,
      published: byStatus.PUBLISHED,
      errorReported: byStatus.ERROR_REPORTED,
      resultRejected: byStatus.RESULT_REJECTED,
      bySource: { inHouse, outsource },
    };
  }

  /**
   * TAT analytics for the reports the worklist's **Approved** tab counts: the same
   * filters, branch scope and department scope as `getCounts` (status forced to
   * Approved), so `total` equals that tab's number. A Published or Error Reported
   * report is no longer "Approved", so it is not counted here either. Cancelled
   * orders stay out of the analytics, as before.
   */
  async getTatSummary(
    tenantId: string,
    scope: WorklistBranchScope,
    filters: ListLabReportsDto,
    personId: string,
  ): Promise<TatSummary> {
    const scopeIds = await this.userDepartmentScope.resolveDepartmentIds(
      tenantId,
      personId,
    );
    const members = await this.resolveMemberEntryMatches(
      tenantId,
      scope,
      filters,
    );
    const where = this.buildListWhere(
      tenantId,
      scope,
      { ...filters, status: LabReportStatus.APPROVED },
      scopeIds,
      members,
    );
    const existingAnd = where.AND
      ? Array.isArray(where.AND)
        ? where.AND
        : [where.AND]
      : [];
    where.AND = [
      ...existingAnd,
      { orderItem: { order: { status: { not: OrderStatus.CANCELLED } } } },
    ];
    return this.tatService.summarize(where);
  }

  /**
   * Everything the Reporting Worklist's filter row needs in one call
   * (LABORATORY.docx §3.1) — real tenant/branch-scoped lookups for
   * Branches/Ref By/Panels/Departments, plus the two static lists
   * (`sampleStatuses`/`reportStatuses`). Lab Test/Lab Panel are deliberately
   * NOT included here — a tenant can have thousands of active tests across
   * its pricing lists, so those two are their own paginated/searchable
   * endpoints (`getLabTestOptions`/`getLabPanelOptions` below) rather than one
   * more array in an unpaginated combined payload.
   */
  async getOptions(
    tenantId: string,
    branchId: string | null,
  ): Promise<LabReportOptions> {
    this.requireBranch(branchId);

    const [branches, referredByDoctors, referralPanels, departments] =
      await Promise.all([
        this.prisma.branch.findMany({
          where: { tenantId, deletedAt: null },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
        this.prisma.referralDoctor.findMany({
          where: { tenantId, deletedAt: null },
          select: { id: true, firstName: true, lastName: true },
          orderBy: { firstName: 'asc' },
        }),
        this.prisma.referralPanel.findMany({
          where: { tenantId, deletedAt: null },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
        this.prisma.department.findMany({
          where: { tenantId, deletedAt: null },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
      ]);

    return {
      branches: branches.map((b) => ({ id: b.id, name: b.name })),
      referredByDoctors: referredByDoctors.map((d) => ({
        id: d.id,
        name: [d.firstName, d.lastName].filter(Boolean).join(' '),
      })),
      referralPanels: referralPanels.map((p) => ({ id: p.id, name: p.name })),
      departments: departments.map((d) => ({ id: d.id, name: d.name })),
      sampleStatuses: Object.values(SampleStatus),
      reportStatuses: Object.values(LabReportStatus),
    };
  }

  /**
   * Paginated, searchable **Lab Test** options for the Reporting Worklist's
   * filter row (`GET /lab-reports/lab-test-options`) — the same underlying
   * data `getOptions()` used to embed unpaginated, split out because a tenant
   * can have thousands of active `BranchLabTest` rows.
   *
   * The same master test is copied into every pricing list as its own
   * `BranchLabTest` row (one row per list), so without dedup the same test
   * would show once per list it's been imported into. Dedup happens in two
   * passes: first a lightweight id-only fetch (active, search) to compute the
   * true deduped set + total count and pick out this page's representative row
   * ids; then a second fetch for just those rows' display names.
   *
   * The dropdown is NOT filtered by the caller's departments - the same as
   * Accession's. It is a catalogue of the branch's tests; who may see a report is
   * decided by the worklist itself (the department stamped on the report), so a
   * test whose department was edited after its reports were made can never
   * disagree with those reports. Choosing a test the user has no department for
   * simply lists nothing. Dedup key is `sourceLabTestId ?? id` — a branch-only row
   * with no source (hand-created, never imported from Master Data) has
   * nothing to share, so it's simply its own group of one. The returned `id`
   * is the shared source id (or the row's own id when there's no source), so
   * `buildListWhere`'s OR match (`id` OR `sourceLabTestId` = filter value)
   * finds every list's copy when this value is used as a filter.
   */
  async getLabTestOptions(
    tenantId: string,
    branchId: string | null,
    query: { search?: string; page?: number; limit?: number },
  ): Promise<PaginatedResult<LabReportOption>> {
    const activeBranchId = this.requireBranch(branchId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const term = query.search?.trim();

    const rows = await this.prisma.branchLabTest.findMany({
      where: {
        tenantId,
        branchId: activeBranchId,
        isActive: true,
        deletedAt: null,
        // `%`, `_` and `\` are matched as typed (Prisma hands `contains` to LIKE as it is),
        // the same as the worklist search.
        ...(term
          ? { testName: { contains: escapeLike(term), mode: 'insensitive' } }
          : {}),
      },
      select: { id: true, testName: true, sourceLabTestId: true },
      orderBy: { testName: 'asc' },
    });

    const seen = new Set<string>();
    const deduped: typeof rows = [];
    for (const row of rows) {
      const key = row.sourceLabTestId ?? row.id;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(row);
    }

    const total = deduped.length;
    const start = (page - 1) * limit;
    const pageRows = deduped.slice(start, start + limit);

    return paginated(
      pageRows.map((t) => ({
        id: t.sourceLabTestId ?? t.id,
        name: t.testName,
      })),
      total,
      page,
      limit,
    );
  }

  /**
   * Paginated, searchable **Lab Panel** options for the Reporting Worklist's
   * filter row (`GET /lab-reports/lab-panel-options`) — mirrors
   * {@link getLabTestOptions} exactly (same list-per-pricing-list dedup
   * reasoning, same `sourceLabPanelId ?? id` dedup/return key), for
   * `BranchLabPanel` instead of `BranchLabTest`. Like the Lab Test dropdown it is
   * NOT filtered by the caller's departments (the same as Accession's): the
   * worklist decides who may see which report, so a panel the user has no
   * department for simply lists nothing.
   */
  async getLabPanelOptions(
    tenantId: string,
    branchId: string | null,
    query: { search?: string; page?: number; limit?: number },
  ): Promise<PaginatedResult<LabReportOption>> {
    const activeBranchId = this.requireBranch(branchId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const term = query.search?.trim();

    const rows = await this.prisma.branchLabPanel.findMany({
      where: {
        tenantId,
        branchId: activeBranchId,
        isActive: true,
        deletedAt: null,
        ...(term
          ? { panelName: { contains: escapeLike(term), mode: 'insensitive' } }
          : {}),
      },
      select: { id: true, panelName: true, sourceLabPanelId: true },
      orderBy: { panelName: 'asc' },
    });

    const seen = new Set<string>();
    const deduped: typeof rows = [];
    for (const row of rows) {
      const key = row.sourceLabPanelId ?? row.id;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(row);
    }

    const total = deduped.length;
    const start = (page - 1) * limit;
    const pageRows = deduped.slice(start, start + limit);

    return paginated(
      pageRows.map((p) => ({
        id: p.sourceLabPanelId ?? p.id,
        name: p.panelName,
      })),
      total,
      page,
      limit,
    );
  }

  /**
   * Paginated, searchable **External Ref. Center** options for the Reporting Worklist's filter row
   * (`GET /lab-reports/external-center-options`): the partner labs samples were forwarded to on an EXTERNAL
   * transfer. A partner has no master record (the name is typed in Accession), so the options are the distinct
   * names in use. Names that differ only in upper / lower case or in surrounding spaces are one option (the
   * filter ignores case too). The returned `id` is the name itself - what the `externalCenterName` filter takes.
   * Tenant-wide, like the other referral options: a partner name is not branch data.
   *
   * @param tenantId the lab's tenant
   * @param query `search` (partner name contains, case-insensitive) and `page` / `limit`
   */
  async getExternalCenterOptions(
    tenantId: string,
    query: { search?: string; page?: number; limit?: number },
  ): Promise<PaginatedResult<LabReportOption>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const term = query.search?.trim();
    const groups = await this.prisma.sampleTransfer.groupBy({
      by: ['externalPartnerName'],
      where: {
        tenantId,
        deletedAt: null,
        kind: TransferKind.EXTERNAL,
        externalPartnerName: {
          not: null,
          ...(term
            ? { contains: escapeLike(term), mode: 'insensitive' as const }
            : {}),
        },
      },
      orderBy: { externalPartnerName: 'asc' },
    });
    const names = new Map<string, string>();
    for (const g of groups) {
      const name = g.externalPartnerName?.trim();
      if (name && !names.has(normalizePartnerName(name))) {
        names.set(normalizePartnerName(name), name);
      }
    }
    const all = [...names.values()];
    const start = (page - 1) * limit;
    return paginated(
      all.slice(start, start + limit).map((name) => ({ id: name, name })),
      all.length,
      page,
      limit,
    );
  }

  /** Raw nested shape (`report.orderItem.order.patient`, etc.) — used
   * internally by callers that need the full Prisma relation tree, e.g.
   * `buildPrintContext`'s PDF variables. HTTP callers should use
   * `findByIdForApi` instead, which flattens this into the same flat
   * branch/order/patient shape the list endpoint returns. */
  async findById(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<LabReportDetailWithContent> {
    const activeBranchId = this.requireBranch(branchId);
    return this.loadReportDetail(id, tenantId, activeBranchId);
  }

  /**
   * Whether `branchId` may print the WHOLE order - every report on it, whichever
   * branch currently holds it - rather than only its own reports: true only for
   * the branch that owns the order (`orders.branch_id`). Any other branch (a
   * receiving branch, or an unrelated one) keeps the branch-scoped behaviour, so
   * a branch never prints tests it did not handle and cannot reach an order it
   * has nothing to do with. An unknown order or one with no branch is `false`.
   */
  private async canPrintWholeOrder(
    orderId: string,
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: { branchId: true },
    });
    return order?.branchId === branchId;
  }

  /** Whether `branchId` owns the order this report belongs to (see {@link canPrintWholeOrder}). */
  /**
   * B2B Referral Panel isolation for order-level report actions (Print All, share):
   * a panel session may only act on an order billed to its own panel. A no-op for
   * every non-B2B session. An unknown order is refused the same way, so a panel
   * cannot tell "not mine" from "does not exist".
   * @param tenantId tenant scope
   * @param orderId the order whose reports are being printed / shared
   * @throws ReferralPanelAccessDeniedException when the order is another panel's
   */
  private async assertOrderInActivePanel(
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const panelId = getReferralPanelId();
    if (!panelId) return;
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: { id: true, referralPanelId: true },
    });
    if (!order || order.referralPanelId !== panelId) {
      throw new ReferralPanelAccessDeniedException('order', orderId);
    }
  }

  /**
   * B2B Referral Panel isolation for single-report actions (Print Report): the
   * report must trace (orderItem → order) to the session's own panel. A no-op for
   * every non-B2B session.
   * @param tenantId tenant scope
   * @param reportId the report being printed
   * @throws ReferralPanelAccessDeniedException when the report is another panel's
   */
  private async assertReportInActivePanel(
    tenantId: string,
    reportId: string,
  ): Promise<void> {
    const panelId = getReferralPanelId();
    if (!panelId) return;
    const report = await this.prisma.labReport.findFirst({
      where: { id: reportId, tenantId, deletedAt: null },
      select: {
        id: true,
        orderItem: { select: { order: { select: { referralPanelId: true } } } },
      },
    });
    if (!report) {
      throw new ReferralPanelAccessDeniedException('lab-report', reportId);
    }
    assertLabReportPanelOwnership(report, panelId);
  }

  /**
   * A B2B Referral Panel prints only finished reports (Approved / Published).
   * A no-op for every non-B2B session, so lab staff can still print unfinished
   * reports as "Result pending".
   * @param tenantId tenant scope
   * @param reportId the report being printed
   * @throws LabReportPrintNotApprovedForPanelException for a B2B session when the report is not Approved / Published
   */
  private async assertReportPrintableForPanel(
    tenantId: string,
    reportId: string,
  ): Promise<void> {
    if (!getReferralPanelId()) return;
    const report = await this.prisma.labReport.findFirst({
      where: { id: reportId, tenantId, deletedAt: null },
      select: { status: true, lastReleasedVersionId: true },
    });
    if (!report || !isReportPrintableForB2b(report)) {
      throw new LabReportPrintNotApprovedForPanelException(reportId);
    }
  }

  /**
   * Printing a cancelled order's report is refused (see
   * {@link LabReportPrintOrderCancelledException}).
   * @throws LabReportPrintOrderCancelledException if the report's order is cancelled
   */
  private async assertReportOrderNotCancelledForPrint(
    tenantId: string,
    reportId: string,
  ): Promise<void> {
    const cancelled = await this.prisma.labReport.findFirst({
      where: {
        id: reportId,
        tenantId,
        deletedAt: null,
        orderItem: { order: { status: OrderStatus.CANCELLED } },
      },
      select: { id: true },
    });
    if (cancelled) throw new LabReportPrintOrderCancelledException(reportId);
  }

  /**
   * Printing the report of a test that was removed from its order is refused (see
   * {@link LabReportPrintItemRemovedException}). Whole-order prints leave such
   * reports out instead (see {@link printAllForOrder}).
   * @throws LabReportPrintItemRemovedException if the report's test was removed
   */
  private async assertReportItemNotRemovedForPrint(
    tenantId: string,
    reportId: string,
  ): Promise<void> {
    const removed = await this.prisma.labReport.findFirst({
      where: {
        id: reportId,
        tenantId,
        deletedAt: null,
        orderItem: { deletedAt: { not: null } },
      },
      select: { id: true },
    });
    if (removed) throw new LabReportPrintItemRemovedException(reportId);
  }

  /**
   * Same refusal for the whole-order print.
   * @throws LabReportPrintOrderCancelledException if the order is cancelled
   */
  private async assertOrderNotCancelledForPrint(
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const cancelled = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, status: OrderStatus.CANCELLED },
      select: { id: true },
    });
    if (cancelled) throw new LabReportPrintOrderCancelledException(orderId);
  }

  private async ownsReportsOrder(
    reportId: string,
    tenantId: string,
    branchId: string,
  ): Promise<boolean> {
    const report = await this.prisma.labReport.findFirst({
      where: { id: reportId, tenantId, deletedAt: null },
      select: { orderItem: { select: { orderId: true } } },
    });
    if (!report) return false;
    return this.canPrintWholeOrder(
      report.orderItem.orderId,
      tenantId,
      branchId,
    );
  }

  /**
   * The shared loader behind {@link findById} and the order-owner print-all path.
   * `branchId` scopes the lookup to that branch and applies the "sent out" rule
   * (a report the branch has sent elsewhere behaves as not found). `null` means
   * ANY branch of the tenant - used ONLY by the order-owner's print-all
   * (see {@link canPrintWholeOrder}); the caller must have authorised it, and the
   * sent-out rule is skipped because the owner prints everything on its order.
   * The B2B referral-panel ownership check always applies.
   */
  private async loadReportDetail(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<LabReportDetailWithContent> {
    const report = await this.prisma.labReport.findFirst({
      where: {
        id,
        tenantId,
        ...(branchId ? { branchId } : {}),
        deletedAt: null,
      },
      include: LAB_REPORT_DETAIL_INCLUDE,
    });
    if (!report) throw new LabReportNotFoundException(id);
    // B2B Referral Panel isolation: block reading another panel's report by id.
    assertLabReportPanelOwnership(report, getReferralPanelId());

    // W3/W4: a FINISHED report shows what was frozen when it was validated. Read only while the report is printable
    // (a record left on an unfinished report is never shown). No record = not frozen (an old report): the master
    // texts apply and the response says so.
    const frozen = isReportPrintable(report.status)
      ? await loadFrozenContent(this.prisma, tenantId, id)
      : null;
    const [contentSections, resultParams, overallResultRows, parameterNotes] =
      await Promise.all([
        this.getContentSections(
          tenantId,
          report.labTestId,
          {
            usefulFor: report.usefulFor,
            interpretationOfResults: report.interpretationOfResults,
            limitations: report.limitations,
            remarks: report.remarks,
            references: report.references,
          },
          frozen,
        ),
        this.getResultParams(
          report.labTestId,
          report.orderItem.branchLabPanelId,
        ),
        // No LabTest-level fallback for Overall Result (unlike contentSections
        // above) — one row per result parameter that has a template/content
        // applied, from the dedicated per-parameter table (not columns on this
        // report itself — see LabReportOverallResult's model doc comment).
        this.prisma.labReportOverallResult.findMany({
          where: { labReportId: id, tenantId, deletedAt: null },
          select: { resultParamId: true, templateId: true, content: true },
        }),
        // The technician's own Note text for this report, per parameter. A
        // parameter without a live row inherits its configured Note.
        this.prisma.labReportParameterNote.findMany({
          where: { labReportId: id, tenantId, deletedAt: null },
          select: { resultParamId: true, content: true },
        }),
      ]);
    const overallResults: LabReportOverallResult[] = overallResultRows;
    return {
      ...report,
      contentSections,
      // W3/W4: whether the texts above and the test name below were frozen at validation. `false` for every
      // report finished before the freeze existed (never back-filled): those still follow Master Data.
      contentFrozen: frozen !== null,
      contentFrozenAt: frozen ? frozen.frozenAt.toISOString() : null,
      frozenTestName: frozen ? (frozen.testName ?? '') : null,
      overallResults,
      parameterNotes,
      // W8: fingerprint of the LIVE definition (made before removed parameters are added back for display), sent back by the
      // screen on Save so a definition change while it was open is caught instead of silently recalculating typed values.
      definitionFingerprint: definitionFingerprint(resultParams),
      // Follow-up to W4: a FINISHED report's parameter rows (name, group, order, configured Note) come from the frozen
      // snapshot, as the printout does; an unfinished report and a reading with no snapshot keep the live parameter.
      resultParams: this.overlayFinishedParams(
        report,
        await this.withRemovedResultParams(report, resultParams),
      ),
    };
  }

  /**
   * Show a finished report's parameters as they were when it was validated (see `overlayFrozenParams`). Does nothing
   * while the report is not printable.
   */
  private overlayFinishedParams(
    report: {
      status: LabReportStatus;
      labTestId: string | null;
      resultValues: Array<{ resultParamId: string; printSnapshot: unknown }>;
    },
    params: LabReportResultParam[],
  ): LabReportResultParam[] {
    if (!isReportPrintable(report.status)) return params;
    return overlayFrozenParams(params, report.resultValues, {
      sortByFrozenOrder: report.labTestId !== null,
    });
  }

  /**
   * A parameter removed from the test since a result was saved on this report (or the whole test deleted) must still show that
   * saved result on screen, on a FINISHED report (shown from what was frozen when it was validated, as print already is) and,
   * since W1, on an UNFINISHED one too, so a technician never loses sight of a value that is stored on the report. Adds the
   * soft-deleted parameters of this report's OWN test that have a saved result on THIS report, each marked `isRemoved`, in
   * Master Data order. Costs one query, and only when a saved result has no live parameter.
   * Only the DISPLAY list grows: entry, save and submit still validate against the live parameters (a removed one is read-only on
   * an unfinished report and a request that names it is refused, `InvalidResultParamException`).
   */
  private async withRemovedResultParams(
    report: {
      tenantId: string;
      status: LabReportStatus;
      labTestId: string | null;
      resultValues: Array<{ resultParamId: string }>;
    },
    live: LabReportResultParam[],
  ): Promise<LabReportResultParam[]> {
    if (!report.labTestId) return live;
    const liveIds = new Set(live.map((p) => p.id));
    const missing = [
      ...new Set(report.resultValues.map((v) => v.resultParamId)),
    ].filter((id) => !liveIds.has(id));
    if (missing.length === 0) return live;
    const removed = await this.prisma.labTestResultParam.findMany({
      where: {
        id: { in: missing },
        labTestId: report.labTestId,
        tenantId: report.tenantId,
        deletedAt: { not: null },
      },
      select: RESULT_PARAM_SELECT,
    });
    // Defensive: a parameter already in the live list is never listed a second time.
    const extra = removed.filter((p) => !liveIds.has(p.id));
    if (extra.length === 0) return live;
    return [...live, ...extra.map((p) => ({ ...p, isRemoved: true }))].sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }

  /**
   * Resolve `lockedBy` (a `Person.id`) to a display name for locked rows: one
   * batched lookup, and none at all when nothing in the page is locked.
   */
  private async attachLockedByNames(
    rows: LabReportWorklistRow[],
  ): Promise<LabReportWorklistRow[]> {
    const lockedIds = rows.map((r) => r.lockedBy).filter((v) => !!v);
    if (lockedIds.length === 0) return rows;
    const names = await resolveActorNames(this.prisma, lockedIds);
    return rows.map((r) =>
      r.lockedBy ? { ...r, lockedByName: names.get(r.lockedBy) ?? null } : r,
    );
  }

  /**
   * Add `analyzerName` to each value an analyzer filled (`enteredBy` is then the analyzer's
   * id): one batched lookup, none when no value came from an analyzer. The screen shows the
   * name when it asks whether to overwrite the analyzer's result. A name that cannot be
   * found is `null`.
   */
  private async attachAnalyzerNames<
    T extends { source: ResultValueSource; enteredBy: string | null },
  >(
    tenantId: string,
    values: T[],
  ): Promise<Array<T & { analyzerName: string | null }>> {
    const ids = [
      ...new Set(
        values
          .filter((v) => v.source === ResultValueSource.ADAPTER && v.enteredBy)
          .map((v) => v.enteredBy as string),
      ),
    ];
    const adapters = ids.length
      ? await this.prisma.labAdapter.findMany({
          where: { id: { in: ids }, tenantId },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(adapters.map((a) => [a.id, a.name]));
    return values.map((v) => ({
      ...v,
      analyzerName:
        v.source === ResultValueSource.ADAPTER && v.enteredBy
          ? (nameById.get(v.enteredBy) ?? null)
          : null,
    }));
  }

  /**
   * Add `rangeLimits` to each stored value: the reference limits and Critical Min / Critical
   * Max of the range the value was saved with (`referenceRangeId`), so the Technician screens
   * can colour it (blue / amber / red) the moment the report opens. One batched lookup, none
   * when no value has a range. Same join as print and the Trend Report: by id, without a
   * `deletedAt` filter, so a value keeps the range it was entered against. `null` when the
   * value has no range, or its id is a Semi-Quantitative / Qualitative reference VALUE (those
   * have no numeric bounds).
   *
   * @param values the report's stored result values
   * @returns the same values, each with `rangeLimits`
   */
  private async attachRangeLimits<
    T extends { referenceRangeId: string | null },
  >(values: T[]): Promise<Array<T & { rangeLimits: RangeLimits | null }>> {
    const ids = [
      ...new Set(
        values
          .map((v) => v.referenceRangeId)
          .filter((rid): rid is string => rid != null),
      ),
    ];
    const ranges = ids.length
      ? await this.prisma.labTestReferenceRange.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            lowerLimit: true,
            upperLimit: true,
            criticalMin: true,
            criticalMax: true,
          },
        })
      : [];
    const limitsById = new Map(ranges.map((r) => [r.id, toRangeLimits(r)]));
    return values.map((v) => ({
      ...v,
      rangeLimits: v.referenceRangeId
        ? (limitsById.get(v.referenceRangeId) ?? null)
        : null,
    }));
  }

  /**
   * Flattens `findById`'s raw nested tree into the same flat branch/
   * department/order/patient/referredByDoctor/referralPanel/test shape the
   * list endpoint (`findAll` -> `toWorklistRow` + attach* resolvers) already
   * returns, for `GET /lab-reports/:id`'s HTTP response. The frontend's
   * `ApiLabReportDetail` type expects these as flat top-level fields
   * (matching `ApiLabReportRow`), not nested three levels deep under
   * `orderItem.order.patient`. Without this, the endpoint silently returned
   * patient/order/branch/department/etc. as `undefined` (present nowhere in
   * the raw include tree at those flat key paths), so Report View's Patient
   * Details/Order ID/Reporting Date always rendered blank while
   * resultParams/contentSections (already flat, added explicitly in
   * `findById`) worked fine — the bug went unnoticed since no other
   * `useLabReport` consumer reads `.patient`/`.order` from this endpoint.
   */
  async findByIdForApi(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<LabReportDetailApiResponse> {
    const report = await this.findById(id, tenantId, branchId);

    let worklistRow = (
      await this.attachSampleStatuses(tenantId, [toWorklistRow(report)])
    )[0]!;
    worklistRow = (await this.attachBranchNames(tenantId, [worklistRow]))[0]!;
    worklistRow = (
      await this.attachDepartmentNames(tenantId, [worklistRow])
    )[0]!;
    worklistRow = (await this.attachMemberTestNames([worklistRow]))[0]!;
    worklistRow = (await this.attachResultTypes([worklistRow]))[0]!;
    worklistRow = (
      await this.attachProvisionalInfo(tenantId, [worklistRow])
    )[0]!;
    worklistRow = (await this.attachMultiStepProcess([worklistRow]))[0]!;
    worklistRow = (await this.attachLockedByNames([worklistRow]))[0]!;

    return {
      ...worklistRow,
      resultValues: await this.attachRangeLimits(
        await this.attachAnalyzerNames(tenantId, report.resultValues),
      ),
      notes: report.notes,
      attachments: report.attachments,
      multiStepProcess: report.multiStepProcess,
      contentSections: report.contentSections,
      contentFrozen: report.contentFrozen,
      contentFrozenAt: report.contentFrozenAt,
      frozenTestName: report.frozenTestName,
      notesPrint: await this.resolveNotesPrint(tenantId, report),
      unprintedGroups: report.unprintedGroups,
      staleUnprintedGroups: await this.staleGroupSelectionsOf(
        this.prisma,
        tenantId,
        id,
      ),
      overallResults: report.overallResults,
      parameterNotes: report.parameterNotes,
      definitionFingerprint: report.definitionFingerprint,
      resultParams: report.resultParams,
    };
  }

  /**
   * `GET /lab-reports/:id` for a signed-in user: the report as {@link findByIdForApi} returns it, but only when the
   * user may see it by department - the same rule the worklist applies (a row is visible when its department is
   * unassigned or one of the user's departments; the department is the one the row shows - the one stamped on the
   * report when it was created; a user with NO department is unrestricted, like the worklist and Accession In-House,
   * so every row they are listed can be opened). A report the user may not see behaves as not found, like one that
   * does not exist.
   * Only this read route checks it: {@link findByIdForApi} also answers every save / submit, which must not fail
   * after the write.
   *
   * @param id the report id
   * @param tenantId the lab's tenant
   * @param branchId the caller's active branch
   * @param personId the calling user, whose departments decide
   * @throws LabReportNotFoundException when the report is missing, belongs to another branch, or is outside the user's departments
   */
  async findByIdForViewer(
    id: string,
    tenantId: string,
    branchId: string | null,
    personId: string,
  ): Promise<LabReportDetailApiResponse> {
    const detail = await this.findByIdForApi(id, tenantId, branchId);
    const scopeIds = await this.userDepartmentScope.resolveDepartmentIds(
      tenantId,
      personId,
    );
    // No department assigned = unrestricted (the worklist adds no department condition for such a user).
    if (scopeIds.length === 0) return detail;
    if (
      detail.departmentId !== null &&
      !scopeIds.includes(detail.departmentId)
    ) {
      throw new LabReportNotFoundException(id);
    }
    return detail;
  }

  /**
   * Which Notes sections print on a report. The checkboxes are always offered
   * (`enabled`) for a test or a panel report. The branch setting only sets the
   * DEFAULT until someone chooses: the Lab Panel switch for a report on a panel
   * order line, the Lab Test switch for a single test, read from the branch that
   * HOLDS the report; ON = every section prints, OFF = none prints. Once a choice
   * is saved (`hasChosenNotePrint`) it is that choice. A free-text line has no
   * Notes, so it offers nothing.
   * @param shared per-print cache of the settings already read, so a Print All
   *   reads each branch's switches once instead of once per report
   */
  private async resolveNotesPrint(
    tenantId: string,
    report: {
      branchId: string | null;
      excludedNoteSections: string[];
      hasChosenNotePrint: boolean;
      orderItem: {
        branchLabPanelId: string | null;
        branchLabTestId: string | null;
      };
    },
    shared?: NotesSwitchCache,
  ): Promise<LabReportNotesPrint> {
    const kind = reportKindOfItem(report.orderItem);
    // A free-text line has no Notes, so no setting applies (and none is read).
    if (kind === 'DIRECT') {
      return { enabled: false, isPanelMember: false, excludedSections: [] };
    }
    const switches = await this.notesSwitchesFor(
      tenantId,
      report.branchId,
      shared,
    );
    const selectedByDefault = notesSelectableFor(kind, switches);
    return {
      enabled: true,
      isPanelMember: kind === 'PANEL',
      excludedSections: [
        ...excludedSectionsToApply(
          selectedByDefault,
          report.hasChosenNotePrint,
          report.excludedNoteSections,
        ),
      ],
    };
  }

  /** The branch's notes-print switches, read once per print through `shared`. */
  private notesSwitchesFor(
    tenantId: string,
    branchId: string | null,
    shared?: NotesSwitchCache,
  ): Promise<NotesPrintSwitches> {
    if (!branchId) return Promise.resolve({ ...DEFAULT_NOTES_PRINT_SWITCHES });
    const cached = shared?.get(branchId);
    if (cached) return cached;
    const pending = this.technicianSettingsService.getNotesPrintSwitches(
      tenantId,
      branchId,
    );
    shared?.set(branchId, pending);
    return pending;
  }

  /**
   * Resolve the Test Entry screen's content sections (LABORATORY.docx §4.5):
   * each field is the report's OWN override (if a technician has saved one)
   * falling back to the linked `LabTest`'s configured default otherwise.
   * `labTestId` is a logical ref (no Prisma relation) so the master lookup is
   * a separate query, not an `include`. All-null when the report has no
   * override saved AND no linked `LabTest` (a panel item, a direct/free-text
   * entry, or a branch-only test with no tenant catalogue source).
   * W3: with a `frozen` record (a finished report validated after W3) the texts come from it instead, the
   * report's own override still winning, and the master is not read at all.
   */
  private async getContentSections(
    tenantId: string,
    labTestId: string | null,
    reportOverrides: {
      usefulFor: string | null;
      interpretationOfResults: string | null;
      limitations: string | null;
      remarks: string | null;
      references: string | null;
    },
    frozen: FrozenContentRecord | null = null,
  ): Promise<LabReportContentSections> {
    // A frozen report never looks at the master: its own override wins, then what was frozen (null stays empty).
    if (frozen) return resolveFrozenSections(reportOverrides, frozen);
    // `LabTest.tenantId` is nullable (NULL for SITE_ADMIN global templates).
    // The id is already the specific tenant-owned row resolved from
    // BranchLabTest.sourceLabTestId at report-creation time, so match on id
    // alone rather than risk excluding it with an overly strict tenant filter.
    const labTest = labTestId
      ? await this.prisma.labTest.findFirst({
          where: { id: labTestId, deletedAt: null },
          select: {
            usefulFor: true,
            interpretationOfResults: true,
            limitations: true,
            remarks: true,
            references: true,
          },
        })
      : null;

    return {
      usefulFor: reportOverrides.usefulFor ?? labTest?.usefulFor ?? null,
      interpretation:
        reportOverrides.interpretationOfResults ??
        labTest?.interpretationOfResults ??
        null,
      limitations: reportOverrides.limitations ?? labTest?.limitations ?? null,
      remarks: reportOverrides.remarks ?? labTest?.remarks ?? null,
      references: reportOverrides.references ?? labTest?.references ?? null,
    };
  }

  /**
   * Persists a technician's edit to "Useful For"/"Interpretation" — gated
   * per-field by the branch's `TechnicianSetting.is<Field>Editable` toggles
   * (all 5 default false; LABORATORY.docx §4.5 describes these sections as
   * normally read-only, Admin-configured content). Writes go to THIS
   * `LabReport` row's own columns only — never to the shared `LabTest`
   * master `getContentSections` falls back to — so an edit here affects only
   * this one report, not every other order of the same test. Silently
   * no-ops a field that's present in the DTO but whose setting is off,
   * rather than rejecting the whole request — lets the frontend send all 5
   * fields unconditionally without needing to know which are currently
   * allowed.
   *
   * Only while the report is Pending, Partial Pending or Saved (same rule as a
   * parameter Note): a report that was submitted or has moved on is refused, since
   * an edit after approval would silently change every later print.
   * @throws LabReportParameterNoteNotEditableException when the report is past Saved
   */
  async updateContentSections(
    id: string,
    tenantId: string,
    branchId: string | null,
    dto: UpdateContentSectionsDto,
  ): Promise<LabReportContentSections> {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertParameterNoteEditable(id, report.status);

    const settings = await this.technicianSettingsService.getForBranch(
      tenantId,
      activeBranchId,
    );
    const patch: {
      usefulFor?: string;
      interpretationOfResults?: string;
      limitations?: string;
      remarks?: string;
      references?: string;
    } = {};
    if (settings.isUsefulForEditable && dto.usefulFor !== undefined) {
      patch.usefulFor = dto.usefulFor;
    }
    if (settings.isInterpretationEditable && dto.interpretation !== undefined) {
      patch.interpretationOfResults = dto.interpretation;
    }
    if (settings.isLimitationsEditable && dto.limitations !== undefined) {
      patch.limitations = dto.limitations;
    }
    if (settings.isRemarksEditable && dto.remarks !== undefined) {
      patch.remarks = dto.remarks;
    }
    if (settings.isReferencesEditable && dto.references !== undefined) {
      patch.references = dto.references;
    }

    if (Object.keys(patch).length > 0) {
      await this.updateNotesWhileEditable(tenantId, report, patch);
    }

    const updated = await this.prisma.labReport.findFirstOrThrow({
      where: { id: report.id },
      select: {
        labTestId: true,
        usefulFor: true,
        interpretationOfResults: true,
        limitations: true,
        remarks: true,
        references: true,
      },
    });
    return this.getContentSections(tenantId, updated.labTestId, {
      usefulFor: updated.usefulFor,
      interpretationOfResults: updated.interpretationOfResults,
      limitations: updated.limitations,
      remarks: updated.remarks,
      references: updated.references,
    });
  }

  /**
   * Save which Notes sections to LEAVE OUT of this report's printed version (the
   * checkbox beside each section on the report). The list replaces the stored one;
   * a section not in it prints. From the first save the report has a choice of its
   * own (`hasChosenNotePrint`), so the branch setting no longer decides its default.
   * It never changes what the screen shows, only the printed and shared PDF.
   *
   * Same write rules as editing the notes (a locked, sent-out or cancelled report
   * is refused, and so is one past Saved: only while the report is Pending, Partial
   * Pending or Saved), but no permission key. It works whether the matching
   * Technician setting (Lab Test / Lab Panel) is ON or OFF, because that setting
   * only sets the default. A free-text line has no Notes: nothing is saved and the
   * current state comes back unchanged.
   * @returns the report's resulting notes-print state
   */
  async updateNotePrintSections(
    id: string,
    tenantId: string,
    branchId: string | null,
    dto: UpdateNotePrintSectionsDto,
  ): Promise<LabReportNotesPrint> {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertParameterNoteEditable(id, report.status);
    const orderItem = await this.prisma.orderItem.findFirst({
      where: { id: report.orderItemId, tenantId },
      select: { branchLabPanelId: true, branchLabTestId: true },
    });
    const item = orderItem ?? { branchLabPanelId: null, branchLabTestId: null };

    const current = await this.resolveNotesPrint(tenantId, {
      branchId: report.branchId,
      excludedNoteSections: report.excludedNoteSections,
      hasChosenNotePrint: report.hasChosenNotePrint,
      orderItem: item,
    });
    if (!current.enabled) return current;

    const excludedNoteSections = normaliseNoteSections(dto.excludedSections);
    await this.updateNotesWhileEditable(tenantId, report, {
      excludedNoteSections,
      hasChosenNotePrint: true,
    });
    return { ...current, excludedSections: excludedNoteSections };
  }

  /**
   * Writes the Notes columns of one report (the five section texts and/or the Print choice) only while the report
   * is still Pending, Partial Pending or Saved. The status is read again after the report row is locked, so a
   * Submit that commits in between is not overwritten.
   */
  private async updateNotesWhileEditable(
    tenantId: string,
    report: { id: string; status: string },
    data: Prisma.LabReportUpdateInput,
  ): Promise<void> {
    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, report.id);
      const fresh = await tx.labReport.findFirst({
        where: { id: report.id, tenantId, deletedAt: null },
        select: { status: true },
      });
      this.assertParameterNoteEditable(
        report.id,
        fresh?.status ?? report.status,
      );
      await tx.labReport.update({ where: { id: report.id }, data });
    });
  }

  /**
   * Apply an Overall Result template to ONE result parameter on a report, or
   * edit that parameter's already-applied content in place — see
   * `UpdateOverallResultDto`'s doc comment for how the two actions are
   * distinguished. Each parameter holds its own independent applied result
   * (`LabReportOverallResult`, keyed by `(labReportId, resultParamId)`) — this
   * never touches any other parameter's row on the same report. Gated by
   * `TechnicianSetting.isOverallResultEditable` (default false); a no-op
   * (returns this parameter's current, unchanged overall result) when the
   * toggle is off, same "silently ignore rather than reject" convention as
   * `updateContentSections`.
   * @param resultParamId which result parameter this applies to — MUST be one
   *   of this report's own result parameters (validated via
   *   `assertResultParamBelongsToReport`, added 2026-09-22 after a smoke test
   *   found any arbitrary UUID would silently create its own orphaned row
   *   with no corresponding entry in `resultParams`, unlike every other
   *   logical-ref id in this schema, which is always at least scoped to a
   *   real relationship even without an FK)
   * @throws OverallResultTemplateNotFoundException if `templateId` doesn't
   *   resolve to an active template in this tenant
   * @throws ValidationException if neither, or both, of `templateId`/`content`
   *   are sent — exactly one is required, or if `resultParamId` doesn't
   *   belong to this report's test
   */
  async updateOverallResult(
    id: string,
    tenantId: string,
    branchId: string | null,
    resultParamId: string,
    dto: UpdateOverallResultDto,
  ): Promise<LabReportOverallResult> {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    await this.assertResultParamBelongsToReport(report, resultParamId);

    const settings = await this.technicianSettingsService.getForBranch(
      tenantId,
      activeBranchId,
    );
    const existing = await this.prisma.labReportOverallResult.findUnique({
      where: {
        labReportId_resultParamId: { labReportId: report.id, resultParamId },
        deletedAt: null,
      },
      select: { templateId: true, content: true },
    });
    if (!settings.isOverallResultEditable) {
      return {
        resultParamId,
        templateId: existing?.templateId ?? null,
        content: existing?.content ?? null,
      };
    }

    // Locked once the result is validated: the Overall Result prints, and a finished report must not change.
    this.assertOverallResultEditable(id, report.status);

    if (dto.templateId === undefined && dto.content === undefined) {
      throw new ValidationException(
        'Either templateId (to apply a template) or content (to edit) is required',
      );
    }
    if (dto.templateId !== undefined && dto.content !== undefined) {
      throw new ValidationException(
        'Send only one of templateId (to apply a template) or content (to edit), not both',
      );
    }

    let templateId = existing?.templateId ?? null;
    let content = existing?.content ?? null;
    if (dto.templateId !== undefined) {
      // Apply: resolve the template server-side — never trust client-supplied
      // content for what a named template currently contains.
      const template = await this.overallResultTemplateService.findById(
        dto.templateId,
        tenantId,
      );
      templateId = template.id;
      content = template.content;
    } else if (dto.content !== undefined) {
      // Edit: leave templateId untouched so the UI still shows which
      // template this parameter started from.
      content = dto.content;
    }

    // Written under the report's row lock with the status read AGAIN: a Submit + Validate that commits between the
    // check above and this write must not be followed by a change to a report whose print is already frozen.
    const updated = await this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      const fresh = await tx.labReport.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { status: true },
      });
      this.assertOverallResultEditable(id, fresh?.status ?? report.status);
      return tx.labReportOverallResult.upsert({
        where: {
          labReportId_resultParamId: { labReportId: report.id, resultParamId },
        },
        create: {
          tenantId,
          labReportId: report.id,
          resultParamId,
          templateId,
          content,
        },
        // `deletedAt: null` revives a row a repeat soft-deleted.
        update: { templateId, content, deletedAt: null },
        select: { templateId: true, content: true },
      });
    });
    return {
      resultParamId,
      templateId: updated.templateId,
      content: updated.content,
    };
  }

  /**
   * Save the technician's own text for ONE result parameter's Note on this report. The parameter's configured
   * Note (`LabTestResultParam.notes`) is only the default shown until this is saved; this never writes back to
   * it, so no other report of the same test changes. An empty `content` is stored as is: it means "no note on
   * this report", and the default does not come back.
   *
   * Same rule as the result values: only while the report is Pending, Partial Pending or Saved. A report that was
   * submitted or has moved on is refused (`Edit Report` sends it back to Saved when a change is really needed),
   * because an edit after approval would silently change every later print. The status is read again after the
   * report row is locked, so a Submit that commits in between is not overwritten. A locked, sent-out or cancelled
   * report is refused as for every other write. No technician setting gates it: the `LAB_EDIT_REPORT`
   * permission on the route is the only gate.
   * @param resultParamId which result parameter — MUST be one of this report's own parameters
   * @throws LabReportParameterNoteNotEditableException when the report is past Saved
   * @throws ValidationException when `resultParamId` is not one of this report's parameters
   */
  async updateParameterNote(
    id: string,
    tenantId: string,
    branchId: string | null,
    resultParamId: string,
    dto: UpdateParameterNoteDto,
  ): Promise<LabReportParameterNote> {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertParameterNoteEditable(id, report.status);
    await this.assertResultParamBelongsToReport(report, resultParamId);

    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      const fresh = await tx.labReport.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { status: true },
      });
      this.assertParameterNoteEditable(id, fresh?.status ?? report.status);
      await tx.labReportParameterNote.upsert({
        where: {
          labReportId_resultParamId: { labReportId: report.id, resultParamId },
        },
        create: {
          tenantId,
          labReportId: report.id,
          resultParamId,
          content: dto.content,
        },
        // `deletedAt: null` revives a row a repeat soft-deleted.
        update: { content: dto.content, deletedAt: null },
      });
    });
    return { resultParamId, content: dto.content };
  }

  /** Refuses an Overall Result write unless the report is still Pending, Partial Pending or Saved. */
  private assertOverallResultEditable(id: string, status: string): void {
    if (
      !(LAB_REPORT_RESULT_EDIT_STATUSES as readonly string[]).includes(status)
    ) {
      throw new LabReportOverallResultNotEditableException(id, status);
    }
  }

  /**
   * Refuses a note write unless the report is still Pending, Partial Pending or Saved. Used for a parameter Note,
   * the five Notes-section texts and the Print choice alike.
   */
  private assertParameterNoteEditable(id: string, status: string): void {
    if (
      !(LAB_REPORT_RESULT_EDIT_STATUSES as readonly string[]).includes(status)
    ) {
      throw new LabReportParameterNoteNotEditableException(id, status);
    }
  }

  /**
   * Resolve the Test Entry screen's result-entry grid *row definitions*
   * (LABORATORY.docx §4.3) from `LabTestResultParam` — what parameters this
   * test has, independent of whether any value has been entered yet (a
   * brand-new `PENDING` report has zero `LabReportResultValue` rows, so the
   * grid can't be built from those alone). `labTestId` is a logical ref (no
   * Prisma relation), same treatment as `getContentSections`. Empty array
   * when there's no linked LabTest (panel/direct/branch-only test).
   */
  /**
   * Resolve a report's result-parameter definitions. `LabReport.labTestId` is
   * now populated for every new-style report — a non-panel report via
   * `OrderItem.branchLabTestId`, and (since the per-member-test breakdown)
   * a panel-member report via its own `memberBranchLabTestId` — so the
   * `if (labTestId) ...` branch below covers both cases identically to a
   * standalone test.
   *
   * The `branchLabPanelId` fallback below only still fires for a
   * **grandfathered** report: one created before the per-member-test
   * breakdown shipped, where `labTestId` was never set for a panel (per the
   * `LabReport` model's own doc comment) and the whole panel's parameters
   * were flattened into one report. It walks `BranchLabPanel` -> its
   * constituent `BranchLabPanelTest`s -> `BranchLabTest.sourceLabTestId` to
   * collect every member test's params (concatenated in the panel's own test
   * `sortOrder`, per test). Kept, not removed, so those older reports keep
   * rendering correctly in the Report View modal and Print/Download (both
   * driven by this list, not by `resultValues` directly) — new panel reports
   * never reach this branch.
   */
  private async getResultParams(
    labTestId: string | null,
    branchLabPanelId?: string | null,
    db: ParamReader = this.prisma,
  ): Promise<LabReportResultParam[]> {
    if (labTestId) return this.fetchResultParams(labTestId, db);
    if (!branchLabPanelId) return [];

    // `BranchLabPanelTest.branchLabTestId` is a raw FK (no Prisma relation
    // field on the model) — resolve the member `BranchLabTest`s separately.
    const panelTests = await db.branchLabPanelTest.findMany({
      where: { branchLabPanelId, deletedAt: null },
      select: { branchLabTestId: true },
      orderBy: { sortOrder: 'asc' },
    });
    const branchLabTestIds = panelTests.map((t) => t.branchLabTestId);
    if (branchLabTestIds.length === 0) return [];

    const branchLabTests = await db.branchLabTest.findMany({
      where: { id: { in: branchLabTestIds } },
      select: { id: true, sourceLabTestId: true },
    });
    const sourceLabTestIdById = new Map(
      branchLabTests.map((t) => [t.id, t.sourceLabTestId]),
    );
    const sourceLabTestIds = branchLabTestIds
      .map((id) => sourceLabTestIdById.get(id))
      .filter((id): id is string => id != null);
    if (sourceLabTestIds.length === 0) return [];

    const paramsByTest = await Promise.all(
      sourceLabTestIds.map((id) => this.fetchResultParams(id, db)),
    );
    return paramsByTest.flat();
  }

  private async fetchResultParams(
    labTestId: string,
    db: ParamReader = this.prisma,
  ): Promise<LabReportResultParam[]> {
    return db.labTestResultParam.findMany({
      where: { labTestId, deletedAt: null },
      select: RESULT_PARAM_SELECT,
      // Test Entry must list parameters in the SAME order the admin configured
      // them in Master Data's "Add Result" section — i.e. the catalogue's
      // `sortOrder` (persisted from that grid's row order, and also what the
      // Master Data read and Print/Download both use). `createdAt` is only a
      // deterministic tie-breaker for grandfathered rows whose `sortOrder` is
      // still the default 0.
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * First step of a write transaction: lock the report row, then re-check that
   * its sample is not sent out. The up-front `requireReport` check runs before
   * the transaction, so on its own it can lose a race with a Send that commits in
   * between; Send locks the same row, so whichever transaction comes second waits
   * and then sees the other's result. Reads are unaffected.
   * @throws LabReportSentOutException when the sample was sent in the meantime
   */
  private async lockReportForWrite(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM lab_reports WHERE id = ${reportId} AND tenant_id = ${tenantId} FOR UPDATE`;
    await assertReportWritable(tx, tenantId, reportId);
  }

  /**
   * The report as seen by the active branch, ready to be worked on. Two separate
   * gates apply to writes (the default):
   *  - the write locks: refused while the report's sample is sent to another
   *    branch (view-only until received or returned), its order is cancelled,
   *    its test was removed from the order, or its sample is not accepted yet.
   *    `forRead` skips only these.
   *  - the technician's own Lock: a locked report is refused (409) unless
   *    `allowLocked` is set - which only READ paths use (e.g. the notes tabs, which
   *    the Test Entry popup loads when it opens a locked test so it can be unlocked).
   */
  private async requireReport(
    id: string,
    tenantId: string,
    branchId: string,
    opts: {
      forRead?: boolean;
      allowAwaitingSample?: boolean;
      allowLocked?: boolean;
    } = {},
  ) {
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId, deletedAt: null },
    });
    if (!report) throw new LabReportNotFoundException(id);
    if (!opts.forRead) {
      // A cancelled order's report is no longer worked on; a sent-out one is
      // view-only. Both are write locks, so reads (forRead) skip them.
      await assertReportWritable(this.prisma, tenantId, id, {
        allowAwaitingSample: opts.allowAwaitingSample,
      });
    }
    if (report.isLocked && !opts.allowLocked) {
      throw new LabReportLockedException(id);
    }

    // Safety net (see LabReportSampleMissingException's own doc comment for
    // why this should never fire for a genuine report, and what it guards
    // against when it does).
    const hasSample = await this.prisma.orderSampleTest.findFirst({
      where: { orderItemId: report.orderItemId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!hasSample) throw new LabReportSampleMissingException(id);

    return report;
  }

  /**
   * Guard for `updateOverallResult`: confirm `resultParamId` is actually one
   * of this report's own result parameters (reuses `getResultParams`, the
   * same lookup `findById` uses to build the Test Entry grid — handles both
   * a direct `labTestId` and a panel-member report resolved via
   * `orderItem.branchLabPanelId`). Without this, any arbitrary UUID would
   * silently create its own row in `LabReportOverallResult` with no
   * corresponding parameter to attach it to (found via smoke test,
   * 2026-09-22) — every other logical-ref id in this schema is still scoped
   * to a real relationship even without an FK; this one wasn't.
   * @throws ValidationException if `resultParamId` doesn't belong to this
   *   report's test/panel
   */
  private async assertResultParamBelongsToReport(
    report: { id: string; labTestId: string | null; orderItemId: string },
    resultParamId: string,
  ): Promise<void> {
    const orderItem = await this.prisma.orderItem.findUnique({
      where: { id: report.orderItemId },
      select: { branchLabPanelId: true },
    });
    const params = await this.getResultParams(
      report.labTestId,
      orderItem?.branchLabPanelId,
    );
    if (!params.some((p) => p.id === resultParamId)) {
      throw new ValidationException(
        `resultParamId does not belong to this report's test`,
      );
    }
  }

  /**
   * The report's stored ticks, and per live parameter of its test the group name it prints under: the name frozen on its reading
   * when it has a print look (a validated report), otherwise the live name. `null` when the report has no row.
   *
   * @param db the client to read with (a transaction, or the service client)
   * @param tenantId the tenant that owns the report
   * @param id the report
   * @param onlyWithTicks stop early, with no parameters, when nothing is unticked (the common case: no extra queries)
   */
  private async readGroupNames(
    db: GroupCheckReader,
    tenantId: string,
    id: string,
    onlyWithTicks: boolean,
  ): Promise<{
    ticks: string[];
    params: Array<{
      paramId: string;
      live: string | null;
      frozen: string | null;
    }>;
  } | null> {
    const report = await db.labReport.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { unprintedGroups: true, labTestId: true, orderItemId: true },
    });
    if (!report) return null;
    const ticks = report.unprintedGroups ?? [];
    if (onlyWithTicks && ticks.length === 0) return { ticks, params: [] };
    const orderItem = await db.orderItem.findUnique({
      where: { id: report.orderItemId },
      select: { branchLabPanelId: true },
    });
    const params = await this.getResultParams(
      report.labTestId,
      orderItem?.branchLabPanelId ?? null,
      db,
    );
    const readings = await db.labReportResultValue.findMany({
      where: { labReportId: id, tenantId, deletedAt: null },
      select: { resultParamId: true, printSnapshot: true },
    });
    const frozenByParam = new Map(
      readings.map((r) => [
        r.resultParamId,
        parseResultPrintSnapshot(r.printSnapshot)?.group ?? null,
      ]),
    );
    return {
      ticks,
      params: params.map((p) => ({
        paramId: p.id,
        live: p.groupName ?? null,
        frozen: frozenByParam.get(p.id) ?? null,
      })),
    };
  }

  /**
   * The unticked groups of a report that match none of the group names it prints under (CR-04 v4.0 group tick box): the group was
   * renamed or removed in Master Data after it was unticked, so the tick hides nothing.
   *
   * @param db the client to read with
   * @param tenantId the tenant that owns the report
   * @param id the report
   * @returns the unmatched names; empty when every tick still matches a group
   */
  private async staleGroupSelectionsOf(
    db: GroupCheckReader,
    tenantId: string,
    id: string,
  ): Promise<string[]> {
    const state = await this.readGroupNames(db, tenantId, id, true);
    if (!state || state.ticks.length === 0) return [];
    return staleGroupSelections(
      state.ticks,
      state.params.map((p) => p.frozen ?? p.live),
    );
  }

  /**
   * @throws LabReportStaleGroupSelectionException when a stored tick matches no group of the report any more
   */
  private async assertNoStaleGroupSelection(
    db: GroupCheckReader,
    tenantId: string,
    id: string,
  ): Promise<void> {
    const stale = await this.staleGroupSelectionsOf(db, tenantId, id);
    if (stale.length > 0)
      throw new LabReportStaleGroupSelectionException(id, stale);
  }

  /**
   * Update Results freezes a changed reading again with today's group name. Refuse when that name is not the one the reading was
   * released under, because the corrected reading would print in a second group next to its unchanged neighbours.
   *
   * @param db the client to read with (the correction's transaction)
   * @param tenantId the tenant that owns the report
   * @param id the report
   * @param changedReadingIds the readings (value rows) that will be frozen again
   * @throws LabReportGroupRenamedException when one of them sits in a group renamed since the release
   */
  private async assertNoGroupRenamedSinceReleased(
    db: GroupCheckReader,
    tenantId: string,
    id: string,
    changedReadingIds: readonly string[],
    before: ReadonlyArray<{
      resultParamId: string;
      observed1: string | null;
      observed2: string | null;
    }>,
    overriddenParamIds: ReadonlySet<string>,
  ): Promise<Map<string, string>> {
    const keep = new Map<string, string>();
    if (changedReadingIds.length === 0) return keep;
    const state = await this.readGroupNames(db, tenantId, id, false);
    if (!state) return keep;
    const changed = await db.labReportResultValue.findMany({
      where: { id: { in: [...changedReadingIds] }, tenantId },
      select: {
        id: true,
        resultParamId: true,
        observed1: true,
        observed2: true,
      },
    });
    const changedParams = new Set(changed.map((r) => r.resultParamId));
    // A first value on an empty parameter of a renamed group has no frozen name of its own (D-06).
    const adopted = adoptRenamedGroups(state.params);
    const renames = groupRenamesSinceFrozen(
      state.params
        .filter((p) => changedParams.has(p.paramId))
        .map((p) => ({
          paramId: p.paramId,
          frozen: p.frozen ?? adopted.get(p.paramId)?.from ?? null,
          live: p.live,
        })),
    );
    if (renames.length === 0) return keep;
    const renamed = new Map(renames.map((r) => [r.paramId, r.from]));
    const params = await db.labTestResultParam.findMany({
      where: { id: { in: [...renamed.keys()] } },
      select: { id: true, parameterType: true, calculationFormula: true },
    });
    const calculated = new Set(
      params
        .filter(
          (p) =>
            p.parameterType === 'CALCULATED' || !!p.calculationFormula?.trim(),
        )
        .map((p) => p.id),
    );
    const blank = (r?: {
      observed1: string | null;
      observed2: string | null;
    }) => !r?.observed1?.trim() && !r?.observed2?.trim();
    const wasByParam = new Map(before.map((r) => [r.resultParamId, r]));
    const typed = new Set(
      changed
        .filter((r) => renamed.has(r.resultParamId))
        .filter(
          (r) =>
            // Worked out by the system, or blank before and after: nothing the technician typed.
            !(
              calculated.has(r.resultParamId) &&
              !overriddenParamIds.has(r.resultParamId)
            ) && !(blank(r) && blank(wasByParam.get(r.resultParamId))),
        )
        .map((r) => r.resultParamId),
    );
    if (typed.size > 0)
      throw new LabReportGroupRenamedException(
        id,
        renames.filter((r) => typed.has(r.paramId)),
      );
    for (const r of changed) {
      const from = renamed.get(r.resultParamId);
      if (from !== undefined) keep.set(r.id, from);
    }
    return keep;
  }

  /**
   * Shared by `save()` and `submit()` (LABORATORY.docx §2.2's transition
   * matrix names both triggers "Technician enters results -> Save/Submit" —
   * neither transition is meant to be reachable from a completely empty
   * result grid). `upsertResultValues` itself allows every field to be
   * blank (a `LabReportResultValue` row can exist with `resultParamId` only,
   * e.g. right after Sync resolves a reference range but before an
   * observed value is typed), so this is the one place that actually
   * checks for a real entered value. Threshold is "at least one real
   * value" across however many parameters the test has — not "every
   * parameter filled in" — so genuine partial progress on a multi-parameter
   * test across several Save clicks stays allowed.
   *
   * Additional condition (not a replacement): a report with no real observed
   * value is still allowed through if at least one file has been uploaded via
   * File+ (`LabReportAttachment` — images/documents/other, attached through
   * `ReportAttachments`). This lets a technician proceed on tests whose result
   * is itself an attached file/image rather than a typed value, while a report
   * with neither a value nor an attachment is still blocked exactly as before.
   *
   * Only a value on a parameter that is still in the test counts. A value kept on a
   * parameter removed since then stays stored and visible (read-only) but is not a
   * current result, so it does not satisfy this rule on its own.
   */
  private async requireAtLeastOneResultValue(
    id: string,
    tenantId: string,
  ): Promise<void> {
    // A reading made only of spaces, tabs or line breaks is not a result (an analyzer can send one):
    // the screen already treats it as empty, so the server must too.
    const readings = await this.prisma.labReportResultValue.findMany({
      where: {
        labReportId: id,
        tenantId,
        deletedAt: null,
        OR: [
          { observed1: { not: null }, NOT: { observed1: '' } },
          { observed2: { not: null }, NOT: { observed2: '' } },
        ],
      },
      select: { resultParamId: true, observed1: true, observed2: true },
    });
    // The print counts a value typed only in Observed 2, so this rule must too.
    const real = readings.filter(
      (r) =>
        (r.observed1 ?? '').trim() !== '' || (r.observed2 ?? '').trim() !== '',
    );
    if (real.length > 0) {
      // Only a value on a parameter that is STILL in the test counts. A value saved on a parameter that was removed since
      // stays stored (and is shown read-only), but it is not a current result: a report whose only value is one of those is
      // treated as empty here, exactly as the technician screen does, so it cannot be Saved or Submitted as a result.
      const liveParams = await this.prisma.labTestResultParam.findMany({
        where: {
          id: { in: [...new Set(real.map((r) => r.resultParamId))] },
          deletedAt: null,
        },
        select: { id: true, groupName: true },
      });
      if (liveParams.length > 0) {
        // CR-04 v4.0 group tick box: a value in an unticked group is not printed, so it does not make the report ready either.
        const ticks = await this.prisma.labReport.findFirst({
          where: { id, tenantId, deletedAt: null },
          select: { unprintedGroups: true },
        });
        const liveIds = new Set(liveParams.map((p) => p.id));
        const groupOf = new Map(liveParams.map((p) => [p.id, p.groupName]));
        const inPrinted = hasValueInPrintedGroup(
          real
            .filter((r) => liveIds.has(r.resultParamId))
            .map((r) => ({
              group: groupOf.get(r.resultParamId),
              observed1: r.observed1,
              observed2: r.observed2,
            })),
          ticks?.unprintedGroups ?? [],
        );
        if (inPrinted) return;
        const hasFile = await this.prisma.labReportAttachment.findFirst({
          where: { labReportId: id, tenantId, deletedAt: null },
          select: { id: true },
        });
        if (!hasFile) throw new LabReportNoValueInPrintedGroupException(id);
        return;
      }
    }

    const hasAttachment = await this.prisma.labReportAttachment.findFirst({
      where: { labReportId: id, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!hasAttachment) throw new LabReportResultsRequiredException(id);
  }

  /**
   * The lab's IANA time zone (for example `Asia/Kolkata`), remembered per tenant for
   * {@link LabReportService.TIMEZONE_CACHE_MS} so a save does not read the tenant every time.
   *
   * @param tenantId the lab's tenant
   */
  private async labTimezone(tenantId: string): Promise<string> {
    const now = Date.now();
    const hit = this.timezoneCache.get(tenantId);
    if (hit && now - hit.readAt < LabReportService.TIMEZONE_CACHE_MS) {
      return hit.timezone;
    }
    const { timezone } = await this.tenantService.getLocale(tenantId);
    this.timezoneCache.set(tenantId, { timezone, readAt: now });
    return timezone;
  }

  /**
   * A Re-run is possible only from Result Done, Result Rejected or Error Reported.
   * @throws LabReportRerunNotAllowedException for any other status
   */
  private assertRerunAllowed(id: string, status: LabReportStatus): void {
    const allowed = LAB_REPORT_ALLOWED_FROM.reRun;
    if (!(allowed as readonly LabReportStatus[]).includes(status)) {
      throw new LabReportRerunNotAllowedException(id, status, allowed);
    }
  }

  private assertTransition(
    action: LabReportTransitionAction,
    currentStatus: LabReportStatus,
  ) {
    const allowed = LAB_REPORT_ALLOWED_FROM[action];
    if (!(allowed as readonly LabReportStatus[]).includes(currentStatus)) {
      throw new InvalidLabReportTransitionException(
        action,
        currentStatus,
        allowed,
      );
    }
  }

  /**
   * The second half of a status change made by a person (W7): the transition was checked on a read made BEFORE the row lock, so
   * a Submit / Validate / Edit Report from another tab or another user may have committed in between. Look again, now that the
   * lock is held, and refuse with the usual "not allowed from this status" error instead of applying the change on top of
   * theirs (`validate` has always done this; the other transitions now do too). Reads only; call it right after
   * `lockReportForWrite`.
   * @returns the status found under the lock (undefined if the row is gone), for a caller that records it in the history
   * @throws InvalidLabReportTransitionException when the report's status no longer allows the action
   * @throws LabReportRerunRequiredException when a new sample was assigned and the test was not re-run yet
   */
  private async assertTransitionUnderLock(
    tx: Prisma.TransactionClient,
    id: string,
    action: LabReportTransitionAction,
  ): Promise<LabReportStatus | undefined> {
    const locked = await tx.labReport.findUnique({
      where: { id },
      select: { status: true, rerunRequiredAt: true },
    });
    if (locked) this.assertTransition(action, locked.status);
    if (locked?.rerunRequiredAt) throw new LabReportRerunRequiredException(id);
    return locked?.status;
  }

  private async recordHistory(
    tx: Prisma.TransactionClient,
    tenantId: string,
    labReportId: string,
    fromStatus: LabReportStatus | null,
    toStatus: LabReportStatus,
    action: string,
    actorId: string,
    notes?: string,
  ) {
    await tx.labReportHistory.create({
      data: {
        tenantId,
        labReportId,
        fromStatus,
        toStatus,
        action,
        notes,
        actorId,
      },
    });
  }

  /**
   * Public entry point for the 5 special worklist services (Re-Run, Critical
   * Alert, Out of Range, Delta Check, Scheduled Test) to record their own
   * raise/status-update actions into the same Audit Trail as the main report
   * transitions — required by LABORATORY.docx §5.11 ("the complete history
   * of the order/report — every action, status change...") and §8.1-8.5
   * (each worklist explicitly lists "Audit Trail" as an available action).
   *
   * Each worklist has its own status vocabulary (`ReRunStatus`,
   * `AlertReviewStatus`, `ScheduledTestStatus`) distinct from `LabReportStatus`, so
   * `fromStatus`/`toStatus` (strictly typed to `LabReportStatus` in the
   * schema) can't literally hold those values — instead the worklist's own
   * transition is folded into `action`/`notes` as free text, and
   * `toStatus`/`fromStatus` are both set to the report's real current status
   * (unchanged by this call), since no actual `LabReport` status change
   * happened here.
   */
  async recordWorklistHistory(
    tenantId: string,
    labReportId: string,
    action: string,
    actorId: string,
    notes?: string,
  ): Promise<void> {
    const report = await this.prisma.labReport.findFirst({
      where: { id: labReportId, tenantId, deletedAt: null },
      select: { status: true },
    });
    if (!report) return;
    await this.prisma.withTenant(tenantId, (tx) =>
      this.recordHistory(
        tx,
        tenantId,
        labReportId,
        report.status,
        report.status,
        action,
        actorId,
        notes,
      ),
    );
  }

  /** The "Re-Run requested" history line, written inside the reset's own transaction. */
  async recordRerunRequestedInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    labReportId: string,
    actorId: string,
    notes?: string,
  ): Promise<void> {
    await this.recordHistory(
      tx,
      tenantId,
      labReportId,
      LabReportStatus.PENDING,
      LabReportStatus.PENDING,
      're_run_requested',
      actorId,
      notes,
    );
  }

  // ── Test Entry: result values + reference-range resolution ────────────────

  /**
   * Whether a report in `status` accepts a result write. A normal save: Pending, Partial Pending or Saved. A correction
   * ("Update Results", CR-04 v4.0): Provisionally Approved and nothing else.
   */
  private resultsEditableIn(status: string, correction: boolean): boolean {
    if (correction) return status === LabReportStatus.PROVISIONAL;
    return (LAB_REPORT_RESULT_EDIT_STATUSES as readonly string[]).includes(
      status,
    );
  }

  /**
   * Save the technician's entered values (and, per value, their Default / Highlight /
   * Not Highlight choice) for a report that is still editable.
   *
   * @param options.canChangeAbnormalStyle whether the caller holds the "Change abnormal
   *   style" permission. Without it a Highlight may only use the style derived from the
   *   parameter's own style; any other style is refused (403).
   * @throws AbnormalStyleChangeNotAllowedException a Highlight style the caller may not pick
   * @throws ValidationException a "…and High Low" style sent as a Highlight style
   */
  async upsertResultValues(
    id: string,
    tenantId: string,
    branchId: string | null,
    dto: UpsertResultValuesDto,
    actorId: string,
    options: ResultSaveOptions = {
      canChangeAbnormalStyle: false,
    },
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    const correction = options.provisionalCorrection;

    // Values are only editable before the report is submitted: a stale screen (or any other client) must not change
    // the result of a report that has already moved on. Refused before anything is read or written. The ONE exception is
    // "Update Results" (CR-04 v4.0), which corrects a Provisionally Approved report in place and is refused in any other status.
    if (!this.resultsEditableIn(report.status, !!correction)) {
      throw correction
        ? new LabReportUpdateResultsNotAllowedException(id, report.status)
        : new LabReportResultsNotEditableException(id, report.status);
    }

    // A screen sends only the rows it changed, so the list may be empty when a group tick is saved; a body with nothing at all
    // to change is refused. (Update Results checks this itself, because it may carry only notes.) The one exception is a body
    // that carries the screen's definition fingerprint: it is a "check only" (see the fingerprint check below) and writes nothing.
    const nothingToChange =
      !correction && dto.values.length === 0 && !carriesGroupTicks(dto);
    if (nothingToChange && dto.definitionFingerprint === undefined) {
      throw new LabReportNothingToChangeException(id);
    }

    // Reject any submitted resultParamId that isn't actually one of this
    // report's own parameters (e.g. a stray/mistaken id from a different lab
    // test) — without this, the upsert below would silently create a
    // LabReportResultValue row for an unrelated test's parameter.
    const orderItem = await this.prisma.orderItem.findUnique({
      where: { id: report.orderItemId },
      select: { branchLabPanelId: true },
    });
    const resultParams = await this.getResultParams(
      report.labTestId,
      orderItem?.branchLabPanelId ?? null,
    );
    // W8, early check: a screen that was loaded before the test's definition changed gets the friendly conflict (and can keep
    // what it typed), not the plain 422 below for a parameter that no longer exists. Checked again under the lock further down.
    if (
      dto.definitionFingerprint !== undefined &&
      dto.definitionFingerprint !== definitionFingerprint(resultParams)
    ) {
      throw new LabReportDefinitionChangedException(id);
    }
    // A check-only request (nothing to write): the screen is not out of date, so there is nothing more to do.
    if (nothingToChange)
      return this.findByIdForApi(id, tenantId, activeBranchId);
    const validParamIds = new Set(resultParams.map((p) => p.id));
    const paramNameById = new Map(
      resultParams.map((p) => [p.id, p.parameterName]),
    );
    for (const value of dto.values) {
      if (!validParamIds.has(value.resultParamId)) {
        throw new InvalidResultParamException(id, value.resultParamId);
      }
    }

    // A saved reference range must be one of THAT parameter's own ranges: the Trend Report and the
    // printout flag a result against the range saved with it, so another parameter's range (a stray
    // or tampered id) would show a wrong Low/High. Only a range that exists and belongs to a
    // different parameter is refused (a range replaced in Master Data since the screen loaded is
    // only soft-deleted and still passes). No query when no range id is sent.
    const sentRangeIds = [
      ...new Set(
        dto.values
          .map((v) => v.referenceRangeId?.trim())
          .filter((rangeId): rangeId is string => !!rangeId),
      ),
    ];
    if (sentRangeIds.length > 0) {
      const sentRanges = await this.prisma.labTestReferenceRange.findMany({
        where: { id: { in: sentRangeIds } },
        select: { id: true, paramId: true },
      });
      const paramOfRange = new Map(sentRanges.map((r) => [r.id, r.paramId]));
      for (const value of dto.values) {
        const rangeId = value.referenceRangeId?.trim();
        if (!rangeId) continue;
        const owner = paramOfRange.get(rangeId);
        if (owner !== undefined && owner !== value.resultParamId) {
          throw new InvalidReferenceRangeException(
            id,
            value.resultParamId,
            rangeId,
          );
        }
      }
    }

    // A Highlight may only use a BASIC style (a "…and High Low" style is Quantitative-only and
    // set on the parameter, never chosen here); and without the "Change abnormal style"
    // permission the only styles allowed are the one derived from the parameter's own style
    // (what the locked dropdown shows) and the one ALREADY saved on that row (a colleague with
    // the permission chose it; re-saving the row must not be refused). Checked for every value
    // before anything is written.
    const paramStyleById = new Map(
      resultParams.map((p) => [p.id, p.abnormalFlagLogic]),
    );
    const styleCandidates: { resultParamId: string; style: AbnormalFlag }[] =
      [];
    for (const value of dto.values) {
      // No style sent — undefined or an explicit null (the DTO lets null through) — means "use the
      // parameter's own style", which anyone may do, so there is nothing to check.
      if (
        value.flagOption !== ResultFlagOption.HIGHLIGHT ||
        !value.highlightLogic
      ) {
        continue;
      }
      if (isHighLowStyle(value.highlightLogic)) {
        throw new ValidationException(
          `"${ABNORMAL_FLAG_LABELS[value.highlightLogic]}" cannot be used to highlight a result`,
          { resultParamId: value.resultParamId },
        );
      }
      const derived = baseStyleOf(
        paramStyleById.get(value.resultParamId) ?? HIGHLIGHT_FALLBACK_STYLE,
      );
      if (!options.canChangeAbnormalStyle && value.highlightLogic !== derived) {
        styleCandidates.push({
          resultParamId: value.resultParamId,
          style: value.highlightLogic,
        });
      }
    }
    if (styleCandidates.length > 0) {
      const alreadySaved = await this.prisma.labReportResultValue.findMany({
        where: {
          labReportId: id,
          tenantId,
          deletedAt: null,
          resultParamId: { in: styleCandidates.map((c) => c.resultParamId) },
          flagOption: ResultFlagOption.HIGHLIGHT,
        },
        select: { resultParamId: true, highlightLogic: true },
      });
      const unchanged = new Set(
        alreadySaved.map((s) => `${s.resultParamId}:${s.highlightLogic}`),
      );
      const styleNotAllowed = styleCandidates
        .filter((c) => !unchanged.has(`${c.resultParamId}:${c.style}`))
        .map((c) => c.resultParamId);
      if (styleNotAllowed.length > 0) {
        throw new AbnormalStyleChangeNotAllowedException(styleNotAllowed);
      }
    }

    // The lab's time zone, to write "when the analyzer sent it" in the Audit Trail. Read here,
    // outside the transaction below: a query made from inside it would not carry the tenant.
    const timezone = await this.labTimezone(tenantId);

    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // The status above was read BEFORE the lock. A Submit + Validate may have committed in between, and a value
      // written now would change a report whose print is already frozen: look again under the lock.
      const fresh = await tx.labReport.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { status: true, validatedAt: true, unprintedGroups: true },
      });
      const statusNow = fresh?.status ?? report.status;
      if (!this.resultsEditableIn(statusNow, !!correction)) {
        throw correction
          ? new LabReportUpdateResultsNotAllowedException(id, statusNow)
          : new LabReportResultsNotEditableException(id, statusNow);
      }
      // W8, the authoritative check: the definition as it is NOW, under the lock and before anything is written. The early check
      // above used a read made before the lock; a definition change that committed since is caught here. Nothing was written yet,
      // so the 409 leaves the report exactly as it was.
      if (dto.definitionFingerprint !== undefined) {
        // Read through `tx`, NOT `this.prisma`: inside `withTenant` the app's own client is a different connection with no
        // tenant set, and under row-level security it would see no parameters at all and refuse every Save.
        const liveNow = await this.getResultParams(
          report.labTestId,
          orderItem?.branchLabPanelId ?? null,
          tx,
        );
        if (dto.definitionFingerprint !== definitionFingerprint(liveNow)) {
          throw new LabReportDefinitionChangedException(id);
        }
      }
      const now = new Date();

      // The group tick box (CR-04 v4.0): the whole choice is saved with the values, under the same lock. Nothing is written when
      // the list is omitted (an older client) or has not changed.
      let groupTickLine: string | null = null;
      let ticksNow: string[] = fresh?.unprintedGroups ?? [];
      // The groups that were unchecked when this save began (the Check box lock looks at these, see below).
      const ticksBefore: string[] = [...ticksNow];
      if (
        dto.unprintedGroups !== undefined ||
        dto.untickGroups !== undefined ||
        dto.tickGroups !== undefined
      ) {
        // The whole list (an older client) replaces the choice; the changes of a screen (`tickGroups`, then `untickGroups`) are
        // applied to what is stored NOW, under the lock, so a colleague's change made since the screen loaded is kept.
        let next =
          dto.unprintedGroups !== undefined
            ? normaliseGroupNames(dto.unprintedGroups)
            : ticksNow;
        if (dto.tickGroups !== undefined || dto.untickGroups !== undefined) {
          const ticked = new Set(normaliseGroupNames(dto.tickGroups));
          next = normaliseGroupNames([
            ...next.filter((g) => !ticked.has(g)),
            ...normaliseGroupNames(dto.untickGroups),
          ]);
        }
        const before = new Set(ticksNow);
        const same =
          next.length === before.size && next.every((g) => before.has(g));
        if (!same) {
          await tx.labReport.update({
            where: { id },
            data: { unprintedGroups: next },
          });
          groupTickLine = describeGroupTickChange(ticksNow, next);
          ticksNow = next;
        }
      }

      // A report validated before (it was reopened with Edit Report) says something to whoever already received it: what
      // it said must stay provable. Keep the readings as they are now; the changes are written to the Audit Trail below.
      const wasValidated = !!fresh?.validatedAt || !!correction;
      const readingsBefore = wasValidated
        ? await tx.labReportResultValue.findMany({
            where: { labReportId: id, tenantId, deletedAt: null },
            select: AUDITED_READING_SELECT,
          })
        : [];
      // A correction also needs how each reading PRINTS before and after, to refresh only the frozen look of what changed.
      const printBefore = correction
        ? await tx.labReportResultValue.findMany({
            where: { labReportId: id, tenantId, deletedAt: null },
            select: PRINT_READING_SELECT,
          })
        : [];

      // What is stored today for these parameters (deleted rows included: the unique key
      // ignores deletedAt) decides, per value, whether it is an analyzer's value the
      // technician left alone, one they overwrote, or an ordinary save.
      const storedValues = await tx.labReportResultValue.findMany({
        where: {
          labReportId: id,
          tenantId,
          resultParamId: { in: dto.values.map((v) => v.resultParamId) },
        },
      });
      const storedByParam = new Map(
        storedValues.map((s) => [s.resultParamId, s]),
      );
      const plan = dto.values.map((value) => {
        const stored = storedByParam.get(value.resultParamId);
        return { value, stored, ...classifyResultValueSave(stored, value) };
      });

      // A screen that is out of date for an analyzer value must not replace the newer
      // result: refuse the whole save before anything is written.
      const staleParamIds = plan
        .filter((p) => p.stale)
        .map((p) => p.value.resultParamId);
      if (staleParamIds.length > 0) {
        throw new LabReportValueChangedException(id, staleParamIds);
      }

      // The Check box (change of 2026-12-21): an unchecked group is locked, so a save that would change one of its values is
      // refused before anything is written (the whole save is rolled back). Only a group that was unchecked BEFORE this save, stays
      // unchecked, and is not checked by this save itself is locked: checking a group and editing it in one Save works, so does
      // typing in a group and unchecking it in the same Save (the typed values are kept, locked and not printed), and so does
      // "checked, edited, unchecked again" sent as both `tickGroups` and `untickGroups` (a screen that unlocked the group to edit
      // it and locked it again before saving). A screen that merely went stale sends no check, so its edit is still refused.
      // A value an analyzer sent is not a save and is kept.
      const checkedBySave = new Set(normaliseGroupNames(dto.tickGroups));
      const stillUnchecked = ticksBefore.filter(
        (g) =>
          !checkedBySave.has(groupKey(g)) &&
          ticksNow.some((n) => groupKey(n) === groupKey(g)),
      );
      const lockedGroups = valueChangesInUncheckedGroups(
        dto.values,
        new Map(storedValues.map((s) => [s.resultParamId, s])),
        new Map(
          resultParams.map((p) => [
            p.id,
            {
              groupName: p.groupName,
              calculated: p.parameterType === ParameterType.CALCULATED,
            },
          ]),
        ),
        stillUnchecked,
      );
      if (lockedGroups.length > 0) {
        throw new LabReportGroupNotCheckedException(id, lockedGroups);
      }

      for (const { value, stored, mode } of plan) {
        if (mode === 'keep-analyzer' || mode === 'overwrite-analyzer') {
          // A value an analyzer filled always stays the analyzer's record: source, analyzer id
          // (`enteredBy`) and time are never changed, whoever edits it. When the technician
          // left the number alone only the range, method and display text may be updated (and
          // the unit only when the analyzer sent none). When the technician changed the
          // number, the new number, unit and range are stored and the change (who, when, old
          // and new value) is written to the Audit Trail below.
          // The technician's Default / Highlight / Not Highlight choice is theirs, not part of
          // the analyzer's record, so it is saved on both paths (before, a Highlight chosen
          // on a machine's value was silently dropped here).
          const data =
            mode === 'overwrite-analyzer'
              ? {
                  observed1: value.observed1,
                  observed2: value.observed2,
                  unit: value.unit,
                  methodology: value.methodology,
                  referenceRangeId: value.referenceRangeId,
                  referenceDisplay: value.referenceDisplay,
                  ...flagChoiceData(value),
                }
              : {
                  methodology: value.methodology,
                  referenceRangeId: value.referenceRangeId,
                  referenceDisplay: value.referenceDisplay,
                  ...(stored?.unit == null ? { unit: value.unit } : {}),
                  ...flagChoiceData(value),
                };
          if (Object.values(data).some((v) => v !== undefined)) {
            await tx.labReportResultValue.update({
              where: {
                labReportId_resultParamId: {
                  labReportId: id,
                  resultParamId: value.resultParamId,
                },
              },
              data,
            });
          }
          continue;
        }
        await tx.labReportResultValue.upsert({
          where: {
            labReportId_resultParamId: {
              labReportId: id,
              resultParamId: value.resultParamId,
            },
          },
          create: {
            tenantId,
            labReportId: id,
            resultParamId: value.resultParamId,
            observed1: value.observed1,
            observed2: value.observed2,
            unit: value.unit,
            methodology: value.methodology,
            referenceRangeId: value.referenceRangeId,
            referenceDisplay: value.referenceDisplay,
            // The technician's Default / Highlight / Not Highlight choice (all result
            // types); a row created without one starts on DEFAULT.
            flagOption: value.flagOption ?? ResultFlagOption.DEFAULT,
            highlightLogic:
              value.flagOption === ResultFlagOption.HIGHLIGHT
                ? (value.highlightLogic ?? null)
                : null,
            source: ResultValueSource.MANUAL,
            enteredAt: now,
            enteredBy: actorId,
          },
          update: {
            observed1: value.observed1,
            observed2: value.observed2,
            unit: value.unit,
            methodology: value.methodology,
            referenceRangeId: value.referenceRangeId,
            referenceDisplay: value.referenceDisplay,
            // Omitted = leave the stored choice as it is.
            ...flagChoiceData(value),
            source: ResultValueSource.MANUAL,
            enteredAt: now,
            enteredBy: actorId,
            // The upsert's `where` matches by the labReportId+resultParamId
            // unique key regardless of deletedAt, so a slot that was ever
            // soft-deleted (e.g. by a Re-Run reset) would otherwise be
            // silently re-written while staying deletedAt-stamped — invisible
            // to every read path (LAB_REPORT_DETAIL_INCLUDE filters
            // deletedAt: null) even though the value was genuinely saved.
            deletedAt: null,
          },
        });
      }

      // Every analyzer value a technician edited leaves an Audit Trail entry: who (the entry's
      // actor), when (the entry's time), the old value, the new one, and when the analyzer sent
      // the value (the row's own `enteredAt`, which an edit never changes).
      const overwritten = plan.filter(
        (p) => p.mode === 'overwrite-analyzer' && p.stored,
      );
      if (overwritten.length > 0) {
        // A range the technician changed is named in the entry (old and new), so the history says WHICH ranges.
        const trimmed = (v: string | null | undefined): string =>
          (v ?? '').trim();
        const rangeChanged = (
          value: { referenceRangeId?: string },
          stored: { referenceRangeId?: string | null },
        ): boolean =>
          value.referenceRangeId !== undefined &&
          trimmed(value.referenceRangeId) !== trimmed(stored.referenceRangeId);
        const rangeIds = [
          ...new Set(
            overwritten.flatMap((p) =>
              p.stored && rangeChanged(p.value, p.stored)
                ? [
                    trimmed(p.stored.referenceRangeId),
                    trimmed(p.value.referenceRangeId),
                  ].filter(Boolean)
                : [],
            ),
          ),
        ];
        // Deleted ranges are included: the old range of an entry may have been removed since.
        const rangeRows = rangeIds.length
          ? await tx.labTestReferenceRange.findMany({
              where: { id: { in: rangeIds }, tenantId },
              select: {
                id: true,
                method: true,
                unit: true,
                displayOfReferenceRange: true,
                lowerLimit: true,
                upperLimit: true,
                labAdapterId: true,
              },
            })
          : [];
        const rangeById = new Map(rangeRows.map((r) => [r.id, r]));
        const adapterIds = [
          ...new Set([
            ...overwritten
              .map((p) => p.stored?.enteredBy)
              .filter((a): a is string => !!a),
            ...rangeRows
              .map((r) => r.labAdapterId)
              .filter((a): a is string => !!a),
          ]),
        ];
        const adapters = adapterIds.length
          ? await tx.labAdapter.findMany({
              where: { id: { in: adapterIds }, tenantId },
              select: { id: true, name: true },
            })
          : [];
        const adapterNameById = new Map(adapters.map((a) => [a.id, a.name]));
        const rangeLabel = (rangeId: string | null | undefined): string => {
          const rid = trimmed(rangeId);
          if (!rid) return '(no range)';
          const range = rangeById.get(rid);
          return range
            ? describeRangeForAudit(
                range,
                range.labAdapterId
                  ? adapterNameById.get(range.labAdapterId)
                  : undefined,
              )
            : '(a range that was removed)';
        };
        for (const { value, stored } of overwritten) {
          if (!stored) continue;
          await this.recordHistory(
            tx,
            tenantId,
            id,
            report.status,
            report.status,
            'ANALYZER_VALUE_OVERWRITTEN',
            actorId,
            describeAnalyzerOverwrite(
              paramNameById.get(value.resultParamId) ?? value.resultParamId,
              stored.enteredBy
                ? adapterNameById.get(stored.enteredBy)
                : undefined,
              stored,
              value,
              stored.enteredAt
                ? formatMomentForAudit(stored.enteredAt, timezone)
                : undefined,
              rangeChanged(value, stored)
                ? {
                    before: rangeLabel(stored.referenceRangeId),
                    after: rangeLabel(value.referenceRangeId),
                  }
                : undefined,
            ),
          );
        }
      }

      // Authoritative recompute of dynamic/calculated parameters. Any calculated
      // parameter NOT flagged as a manual override in this payload is re-derived
      // from its formula over the report's current values and stored with
      // source = CALCULATED (chains evaluate in dependency order).
      if (report.labTestId) {
        const overriddenParamIds = new Set(
          dto.values
            .filter((v) => v.isManualOverride)
            .map((v) => v.resultParamId),
        );
        await this.recomputeCalculatedValues(
          tx,
          id,
          tenantId,
          report.labTestId,
          overriddenParamIds,
          actorId,
          now,
        );
      }

      // One Audit Trail entry per parameter whose value, unit, range text or method changed on a report that had been
      // validated: who (the entry's actor), when (its time), what it said before and what it says now. An analyzer value
      // the technician overwrote already has its own entry above. A re-derived calculated value is a change too.
      // Update Results has no Submit step to catch it: refuse, before anything is kept, a correction that would leave the
      // paper without a single value in a printed group.
      if (correction) {
        await this.assertNoStaleGroupSelection(tx, tenantId, id);
        const stored = await tx.labReportResultValue.findMany({
          where: {
            labReportId: id,
            tenantId,
            deletedAt: null,
          },
          select: {
            resultParamId: true,
            observed1: true,
            observed2: true,
            printSnapshot: true,
          },
        });
        const groups = await tx.labTestResultParam.findMany({
          where: {
            id: { in: [...new Set(stored.map((r) => r.resultParamId))] },
            deletedAt: null,
          },
          select: { id: true, groupName: true },
        });
        const groupOf = new Map(groups.map((p) => [p.id, p.groupName]));
        // A released reading counts under the group it was released in, as it prints (D-06).
        const releasedGroupOf = new Map(
          stored.map((r) => [
            r.resultParamId,
            parseResultPrintSnapshot(r.printSnapshot)?.group,
          ]),
        );
        const inPrinted = hasValueInPrintedGroup(
          stored
            .filter((r) => groupOf.has(r.resultParamId))
            .map((r) => ({
              group:
                releasedGroupOf.get(r.resultParamId) ??
                groupOf.get(r.resultParamId),
              observed1: r.observed1,
              observed2: r.observed2,
            })),
          ticksNow,
        );
        if (!inPrinted) throw new LabReportNoValueInPrintedGroupException(id);
      }
      if (wasValidated) {
        const readingsAfter = await tx.labReportResultValue.findMany({
          where: { labReportId: id, tenantId, deletedAt: null },
          select: AUDITED_READING_SELECT,
        });
        const alreadyLogged = new Set(
          overwritten.map((p) => p.value.resultParamId),
        );
        const nameOf = (resultParamId: string) =>
          paramNameById.get(resultParamId) ?? resultParamId;
        const lines = collectEditsAfterValidation(
          readingsBefore,
          readingsAfter,
          nameOf,
          alreadyLogged,
          correction
            ? provisionalCorrectionWording(correction.versionNo)
            : undefined,
        );
        if (groupTickLine) lines.push(groupTickLine);
        if (correction) {
          const printAfter = await tx.labReportResultValue.findMany({
            where: { labReportId: id, tenantId, deletedAt: null },
            select: PRINT_READING_SELECT,
          });
          lines.push(
            ...collectPrintChoiceChanges(
              printBefore,
              printAfter,
              nameOf,
              correction.versionNo,
            ),
            // Parameter Notes and Overall Results are saved by the caller in this same transaction.
            ...(await correction.inTransaction(tx, nameOf)),
          );
          // What changed prints with a new look: drop ONLY the frozen look of the readings that changed and freeze them again
          // from the rules of today. A reading left alone keeps exactly the look it was validated with.
          const stale = readingsNeedingNewSnapshot(printBefore, printAfter);
          // A reading frozen again takes today's group name: refuse when that is not the name it was released under.
          const releasedNames = await this.assertNoGroupRenamedSinceReleased(
            tx,
            tenantId,
            id,
            stale,
            printBefore,
            new Set(
              dto.values
                .filter((v) => v.isManualOverride)
                .map((v) => v.resultParamId),
            ),
          );
          if (stale.length > 0) {
            await tx.$executeRaw`UPDATE lab_report_result_values SET print_snapshot = NULL WHERE tenant_id = ${tenantId} AND id = ANY(${stale}::text[])`;
          }
          await this.freezeReport(
            tx,
            tenantId,
            id,
            LabReportFreezeSource.RELEASE_PROVISIONAL,
            'keep',
          );
          // The fresh freeze took today's group name: put the released one back, so the reading stays where it printed.
          for (const [readingId, group] of releasedNames) {
            await tx.$executeRaw`UPDATE lab_report_result_values SET print_snapshot = jsonb_set(print_snapshot, '{group}', to_jsonb(${group}::text)) WHERE tenant_id = ${tenantId} AND id = ${readingId} AND print_snapshot IS NOT NULL`;
          }
        }
        for (const line of lines) {
          await this.recordHistory(
            tx,
            tenantId,
            id,
            statusNow,
            statusNow,
            correction
              ? PROVISIONAL_VERSION_UPDATED_ACTION
              : RESULT_EDITED_AFTER_VALIDATION_ACTION,
            actorId,
            line,
          );
        }
      }
    });

    // findByIdForApi (flat shape), not findById (raw nested) — this is an
    // HTTP response (PATCH .../:id/results), same reasoning as
    // LabReportController.findOne's fix (TECHNICIAN-REPORTING-GAPS.md,
    // "Report View... stayed blank" entry). Currently the frontend's
    // useUpsertResultValues ignores this response entirely, so this was
    // dormant/harmless — fixed anyway so a future consumer doesn't inherit
    // the same silent-blank-fields bug.
    return this.findByIdForApi(id, tenantId, activeBranchId);
  }

  /**
   * Clear Results (CR-04 v4.0): empty every value of ONE result group, whatever put it there (typed, default, analyzer or
   * calculated). Only while the values are editable (Pending, Partial Pending, Saved). Every parameter of the group ends with an
   * explicit EMPTY reading, so a configured default value does not come back on screen. A calculated value is worked out again
   * on the next Save while its inputs still have values; that is the formula, not a leftover. The group's Notes and Overall
   * Results are left alone. Each value that held something is written to the Audit Trail (old value to empty).
   *
   * @param id the report
   * @param tenantId the lab
   * @param branchId the active branch
   * @param dto the group to clear
   * @param actorId who clears it
   * @returns the report as the detail screen shows it
   */
  async clearGroupResults(
    id: string,
    tenantId: string,
    branchId: string | null,
    dto: ClearGroupResultsDto,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    if (!this.resultsEditableIn(report.status, false)) {
      throw new LabReportResultsNotEditableException(id, report.status);
    }
    const group = groupKey(dto.groupName);
    const orderItem = await this.prisma.orderItem.findUnique({
      where: { id: report.orderItemId },
      select: { branchLabPanelId: true },
    });
    const params = (
      await this.getResultParams(
        report.labTestId,
        orderItem?.branchLabPanelId ?? null,
      )
    ).filter((p) => groupKey(p.groupName) === group);
    if (group === '' || params.length === 0) {
      throw new LabReportGroupNotFoundException(id, dto.groupName);
    }
    const nameOf = new Map(params.map((p) => [p.id, p.parameterName]));

    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      const fresh = await tx.labReport.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { status: true, unprintedGroups: true },
      });
      const statusNow = fresh?.status ?? report.status;
      if (!this.resultsEditableIn(statusNow, false)) {
        throw new LabReportResultsNotEditableException(id, statusNow);
      }
      // An unchecked group is locked (the Check box, change of 2026-12-21): it is cleared only after it is checked again.
      if ((fresh?.unprintedGroups ?? []).some((g) => groupKey(g) === group)) {
        throw new LabReportGroupNotCheckedException(id, [group]);
      }
      const now = new Date();
      const ids = params.map((p) => p.id);
      const stored = await tx.labReportResultValue.findMany({
        where: {
          labReportId: id,
          tenantId,
          deletedAt: null,
          resultParamId: { in: ids },
        },
        select: { resultParamId: true, observed1: true, observed2: true },
      });
      await tx.labReportResultValue.updateMany({
        where: {
          labReportId: id,
          tenantId,
          deletedAt: null,
          resultParamId: { in: ids },
        },
        data: {
          observed1: '',
          observed2: '',
          flagOption: ResultFlagOption.DEFAULT,
          highlightLogic: null,
        },
      });
      // A parameter with no row yet gets an explicit empty one, so its default value is not shown again.
      const have = new Set(stored.map((r) => r.resultParamId));
      const missing = ids.filter((pid) => !have.has(pid));
      if (missing.length > 0) {
        await tx.labReportResultValue.createMany({
          data: missing.map((resultParamId) => ({
            tenantId,
            labReportId: id,
            resultParamId,
            observed1: '',
            observed2: '',
            source: ResultValueSource.MANUAL,
            enteredAt: now,
            enteredBy: actorId,
          })),
          skipDuplicates: true,
        });
      }
      // The frozen look of a cleared reading is stale; it is frozen again from what is entered next.
      await tx.$executeRaw`UPDATE lab_report_result_values SET print_snapshot = NULL WHERE tenant_id = ${tenantId} AND lab_report_id = ${id} AND result_param_id = ANY(${ids}::text[])`;
      const lines = stored
        .filter(
          (r) =>
            (r.observed1 ?? '').trim() !== '' ||
            (r.observed2 ?? '').trim() !== '',
        )
        .map((r) => {
          const was = [r.observed1, r.observed2]
            .filter((v) => (v ?? '').trim() !== '')
            .join(' / ');
          return `Cleared "${nameOf.get(r.resultParamId) ?? r.resultParamId}" in group "${group}": ${was} -> (empty)`;
        });
      if (lines.length === 0 && missing.length > 0) {
        // Parameters with no stored row only showed their default value; clearing them is a real change.
        lines.push(`Cleared group "${group}": it had no values`);
      }
      // Nothing stored and nothing created: a second Clear (or a double click) changed nothing, so it records nothing.
      for (const line of lines) {
        await this.recordHistory(
          tx,
          tenantId,
          id,
          statusNow,
          statusNow,
          RESULTS_CLEARED_ACTION,
          actorId,
          line,
        );
      }
    });
    return this.findByIdForApi(id, tenantId, activeBranchId);
  }

  /**
   * Re-derive every dynamic/calculated parameter of a report from its formula and persist the result with
   * `source = CALCULATED`. Runs inside the caller's tenant transaction, AFTER the incoming (measured/override) values
   * are saved. The logic lives in `recomputeCalculatedValues` (utils/recompute-calculated-values.ts) so a machine's
   * result (`EmiService.submitResult`) recalculates in exactly the same way; this keeps the method the save calls.
   *
   * @param tx the active tenant-scoped Prisma transaction client.
   * @param labReportId the report whose values are being (re)computed.
   * @param tenantId the tenant that owns the report.
   * @param labTestId the report's source lab test (defines the parameters/formulas).
   * @param overriddenParamIds parameter ids the technician manually overrode this save.
   * @param actorId the acting user (recorded as `enteredBy`).
   * @param now the timestamp to stamp on written rows.
   */
  private async recomputeCalculatedValues(
    tx: Prisma.TransactionClient,
    labReportId: string,
    tenantId: string,
    labTestId: string,
    overriddenParamIds: Set<string>,
    actorId: string,
    now: Date,
  ): Promise<void> {
    await recomputeCalculatedValues(
      tx,
      labReportId,
      tenantId,
      labTestId,
      overriddenParamIds,
      actorId,
      now,
    );
  }

  /**
   * The distinct methodologies actually configured for a parameter — i.e. every
   * `LabTestReferenceRange`/`LabTestReferenceValue.method` value on record for it,
   * plus the parameter's own default `method` if set. Backs the Methodology
   * dropdown on the Test Entry screen so its options come from what Admin
   * configured rather than a fixed guess, and so a technician's selection is
   * guaranteed to match a real reference-range row for `resolveReferenceRange`.
   */
  async listMethodsForParam(
    id: string,
    tenantId: string,
    branchId: string | null,
    query: ReferenceRangeMethodsQueryDto,
  ): Promise<{ methods: string[] }> {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId: activeBranchId, deletedAt: null },
    });
    if (!report) throw new LabReportNotFoundException(id);
    if (!report.labTestId) throw new LabTestCatalogueMissingException(id);

    const param = await this.prisma.labTestResultParam.findFirst({
      where: {
        id: query.resultParamId,
        labTestId: report.labTestId,
        deletedAt: null,
      },
    });
    if (!param) throw new LabTestCatalogueMissingException(id);

    const methods = new Set<string>();
    if (param.method) methods.add(param.method);

    // Bug fix: gated on QUALITATIVE only — SEMI_QUANTITATIVE also has no
    // LabTestReferenceRange rows (only LabTestReferenceValue, e.g. Protein/
    // Albumin's "Negative"), so it fell into the `else` branch below and
    // always came back empty, same root cause as resolveReferenceRange.
    if (
      param.resultType === 'QUALITATIVE' ||
      param.resultType === 'SEMI_QUANTITATIVE'
    ) {
      const values = await this.prisma.labTestReferenceValue.findMany({
        where: { paramId: param.id, deletedAt: null, method: { not: null } },
        select: { method: true },
      });
      for (const v of values) if (v.method) methods.add(v.method);
    } else {
      const ranges = await this.prisma.labTestReferenceRange.findMany({
        where: { paramId: param.id, deletedAt: null, method: { not: null } },
        select: { method: true },
      });
      for (const r of ranges) if (r.method) methods.add(r.method);
    }

    return { methods: [...methods] };
  }

  /**
   * The patient's exact birth date and the day their age is measured on — the day the
   * sample was collected (the earliest collection of this report's samples; the order
   * date when none is recorded; today when there is no order date) — so the range follows
   * the patient's REAL age that day. The birth date is the saved date of birth, or, for a
   * patient who only ever gave an age, the day the record was created minus that age.
   * `null` when the patient has neither (the caller falls back to the stored age).
   */
  private async exactPatientAge(
    report: {
      orderItemId: string;
      labTestId: string | null;
      memberBranchLabTestId: string | null;
      orderItem: { order: { orderDate?: Date | null } };
    },
    tenantId: string,
    patient: {
      dateOfBirth?: Date | null;
      age?: number | null;
      ageType?: AgeType | null;
      createdAt?: Date | null;
    },
  ): Promise<ExactAge | null> {
    const hasDob = !!patient.dateOfBirth;
    const hasAgeAndCreated =
      patient.age !== null && patient.age !== undefined && !!patient.createdAt;
    if (!hasDob && !hasAgeAndCreated) return null;

    const { timezone } = await this.tenantService.getLocale(tenantId);
    const links = await this.prisma.orderSampleTest.findMany({
      where: {
        tenantId,
        orderItemId: report.orderItemId,
        deletedAt: null,
        ...(report.memberBranchLabTestId && report.labTestId
          ? { labTestId: report.labTestId }
          : {}),
      },
      select: { sample: { select: { collectedAt: true } } },
    });
    const collected = links
      .map((l) => l.sample?.collectedAt ?? null)
      .filter((d): d is Date => d !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    const orderDate = report.orderItem.order.orderDate ?? null;
    const onDay = collected
      ? calendarDayIn(collected, timezone)
      : orderDate
        ? calendarDayIn(orderDate, 'UTC') // a DATE column: its UTC day is the day
        : calendarDayIn(new Date(), timezone);
    const dob = exactBirthDate(patient, onDay, timezone);
    return dob ? { dob, onDay } : null;
  }

  /**
   * Resolve the reference range/value for one result parameter given the
   * current methodology and the report's patient (age/gender), following
   * `LabTestResultParam.resultType` to decide which of
   * `LabTestReferenceRange`/`LabTestReferenceValue` to search. Backs the Test
   * Entry grid's "changing methodology swaps the reference range" behaviour
   * (LABORATORY.docx §4.3) — the frontend calls this, then re-submits the
   * result value with the resolved `referenceRangeId`/`referenceDisplay`.
   */
  async resolveReferenceRange(
    id: string,
    tenantId: string,
    branchId: string | null,
    query: ReferenceRangeQueryDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId: activeBranchId, deletedAt: null },
      include: {
        orderItem: { include: { order: { include: { patient: true } } } },
      },
    });
    if (!report) throw new LabReportNotFoundException(id);
    if (!report.labTestId) throw new LabTestCatalogueMissingException(id);

    const param = await this.prisma.labTestResultParam.findFirst({
      where: {
        id: query.resultParamId,
        labTestId: report.labTestId,
        deletedAt: null,
      },
    });
    if (!param) throw new LabTestCatalogueMissingException(id);

    const patient = report.orderItem.order.patient;
    const exactAge = await this.exactPatientAge(report, tenantId, patient);

    // Bug fix: this used to gate on QUALITATIVE only, so a SEMI_QUANTITATIVE
    // param (which also has no numeric LabTestReferenceRange — only a
    // LabTestReferenceValue "expected normal" label, e.g. "Negative" for
    // Protein/Albumin) fell through to the numeric-range branch below,
    // matched nothing, and silently resolved to null forever. Both non-
    // numeric result types share the same reference-value lookup.
    if (
      param.resultType === 'QUALITATIVE' ||
      param.resultType === 'SEMI_QUANTITATIVE'
    ) {
      const candidates = await this.prisma.labTestReferenceValue.findMany({
        where: {
          paramId: param.id,
          deletedAt: null,
          ...(query.methodology ? { method: query.methodology } : {}),
        },
      });
      // Only a band the patient's age CERTAINLY falls in is picked automatically
      // (calendar rule, same as master data): a stored age that straddles a band
      // edge ("1 Year" against "0-17 Months" / "18-23 Months") is not guessed.
      const match = sortRangesByAgeSpecificity(candidates).find(
        (c) =>
          genderMatches(c.gender, patient.gender) &&
          candidateAgeMatch(patient, c, exactAge) === 'match',
      );
      return match
        ? {
            referenceRangeId: match.id,
            referenceDisplay:
              match.displayOfReferenceRange ?? match.normalValueText,
          }
        : { referenceRangeId: null, referenceDisplay: null };
    }

    const candidates = await this.prisma.labTestReferenceRange.findMany({
      where: {
        paramId: param.id,
        deletedAt: null,
        ...(query.methodology ? { method: query.methodology } : {}),
      },
    });
    const match = sortRangesByAgeSpecificity(candidates).find(
      (c) =>
        genderMatches(c.gender, patient.gender) &&
        candidateAgeMatch(patient, c, exactAge) === 'match',
    );
    return match
      ? {
          referenceRangeId: match.id,
          referenceDisplay:
            match.displayOfReferenceRange ??
            `${match.lowerLimit?.toString() ?? ''} - ${match.upperLimit?.toString() ?? ''}`.trim(),
        }
      : { referenceRangeId: null, referenceDisplay: null };
  }

  /**
   * List every `LabTestReferenceRange` row for a Quantitative parameter that
   * matches this patient's gender/age, for the Test Entry / Patient Entry
   * "Range" dropdown — covers rows with and without an analyzer (`labAdapterId`
   * null or set), unlike `resolveReferenceRange` (which auto-picks a single
   * best match, filtered by the currently-selected Methodology). Quantitative-
   * only: `LabTestReferenceValue` (backing Semi-Quantitative/Qualitative) has
   * no analyzer field at all, so there's nothing to list there yet.
   * Selecting a candidate in the dropdown sets Unit/Method/Range together
   * (the frontend applies the picked row's own fields, same as Sync).
   */
  async listReferenceRangeCandidates(
    id: string,
    tenantId: string,
    branchId: string | null,
    query: ReferenceRangeCandidatesQueryDto,
  ): Promise<{
    candidates: Array<{
      id: string;
      labAdapterId: string | null;
      labAdapterName: string | null;
      method: string | null;
      unit: string | null;
      isDefault: boolean;
      lowerLimit: string | null;
      upperLimit: string | null;
      /** The range's Critical Min / Critical Max as text (`null` = not set); the screen shows a value beyond one in red. */
      criticalMin: string | null;
      criticalMax: string | null;
      referenceDisplay: string | null;
      /** `match`/`unknown`: may be picked automatically. `partial`: the patient's stored age is too coarse to be sure, so it is listed but never picked automatically. */
      ageMatch: 'match' | 'partial' | 'unknown';
    }>;
  }> {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId: activeBranchId, deletedAt: null },
      include: {
        orderItem: { include: { order: { include: { patient: true } } } },
      },
    });
    if (!report) throw new LabReportNotFoundException(id);
    if (!report.labTestId) throw new LabTestCatalogueMissingException(id);

    const param = await this.prisma.labTestResultParam.findFirst({
      where: {
        id: query.resultParamId,
        labTestId: report.labTestId,
        deletedAt: null,
      },
    });
    if (!param) throw new LabTestCatalogueMissingException(id);
    if (
      param.resultType === 'QUALITATIVE' ||
      param.resultType === 'SEMI_QUANTITATIVE'
    ) {
      return { candidates: [] };
    }

    const patient = report.orderItem.order.patient;
    const exactAge = await this.exactPatientAge(report, tenantId, patient);

    const ranges = await this.prisma.labTestReferenceRange.findMany({
      where: { paramId: param.id, deletedAt: null },
    });
    // Rows whose age band the patient's stored age is certainly in come first, then
    // those it MIGHT be in (the stored age is too coarse to be sure); rows it is
    // certainly outside are left out. Within each group the order is fixed (Default
    // first, then a range without an analyzer first, ... see `compareRangeCandidates`),
    // so it never depends on database row order.
    const matchingScored = ranges
      .filter((r) => genderMatches(r.gender, patient.gender))
      .map((row) => ({
        row,
        ageMatch: candidateAgeMatch(patient, row, exactAge),
      }))
      .filter((x) => x.ageMatch !== 'none')
      .sort(
        (x, y) =>
          candidateAgeRank(x.ageMatch) - candidateAgeRank(y.ageMatch) ||
          compareRangeCandidates(x.row, y.row),
      );
    const matching = matchingScored.map((x) => x.row);

    const adapterIds = [
      ...new Set(matching.map((r) => r.labAdapterId).filter((v) => !!v)),
    ] as string[];
    const adapters = adapterIds.length
      ? await this.prisma.labAdapter.findMany({
          where: { id: { in: adapterIds }, tenantId },
          select: { id: true, name: true },
        })
      : [];
    const adapterNames = new Map(adapters.map((a) => [a.id, a.name]));

    const candidates = matchingScored.map(({ row: r, ageMatch }) => ({
      ageMatch: ageMatch as 'match' | 'partial' | 'unknown',
      id: r.id,
      labAdapterId: r.labAdapterId,
      labAdapterName: r.labAdapterId
        ? (adapterNames.get(r.labAdapterId) ?? null)
        : null,
      method: r.method,
      unit: r.unit,
      isDefault: r.isDefault,
      ...toRangeLimits(r),
      referenceDisplay:
        r.displayOfReferenceRange ??
        `${r.lowerLimit?.toString() ?? ''} - ${r.upperLimit?.toString() ?? ''}`.trim(),
    }));

    return { candidates };
  }

  // ── Print / Download Report ─────────────────────────────────────────────────

  /**
   * Resolves this report's stored `signatoryAuthority1/2/3Id`+`Type` columns
   * (LABORATORY.docx "Final Report Signature Order" — Priority 1 → 2 → 3,
   * only the selected/configured slots appear, no empty placeholder for a
   * skipped one) into the PDF template's `SigningAuthorityDto[]` shape. Same
   * USER→Person / CONSULTANT_DOCTOR|REPORTING_DOCTOR→Doctor resolution as
   * `getSignatoryCandidatesInternal`, but reading the report's own frozen
   * columns rather than live `DepartmentPersonMapping` candidates — this is
   * deliberately a snapshot read: what actually got chosen and stored at
   * Approve time, not what the department/category/sub-category's mapping
   * says today. A slot whose underlying Person/Doctor was since soft-deleted
   * is simply omitted from the printed signature block (unlike the Approve
   * modal's candidate list, which flags it `resolvable: false` instead —
   * there's no "disabled" concept on a finished PDF, so silently dropping is
   * the closest equivalent to that same "don't fabricate a signature" rule).
   */
  private async resolveStoredSignatories(
    report: Pick<
      LabReportDetailWithContent,
      | 'signatoryAuthority1Id'
      | 'signatoryAuthority1Type'
      | 'signatoryAuthority2Id'
      | 'signatoryAuthority2Type'
      | 'signatoryAuthority3Id'
      | 'signatoryAuthority3Type'
    >,
    tenantId: string,
  ): Promise<SigningAuthorityDto[]> {
    const slots = [
      {
        id: report.signatoryAuthority1Id,
        type: report.signatoryAuthority1Type,
      },
      {
        id: report.signatoryAuthority2Id,
        type: report.signatoryAuthority2Type,
      },
      {
        id: report.signatoryAuthority3Id,
        type: report.signatoryAuthority3Type,
      },
    ].filter((s): s is { id: string; type: PersonMappingType } =>
      Boolean(s.id && s.type),
    );
    if (slots.length === 0) return [];

    const userIds = slots.filter((s) => s.type === 'USER').map((s) => s.id);
    const doctorIds = slots
      .filter(
        (s) => s.type === 'CONSULTANT_DOCTOR' || s.type === 'REPORTING_DOCTOR',
      )
      .map((s) => s.id);

    const [persons, doctors] = await Promise.all([
      userIds.length
        ? this.prisma.person.findMany({
            where: { id: { in: userIds }, deletedAt: null },
            select: {
              id: true,
              firstName: true,
              middleName: true,
              lastName: true,
              designation: true,
            },
          })
        : Promise.resolve([]),
      doctorIds.length
        ? this.prisma.doctor.findMany({
            where: { id: { in: doctorIds }, tenantId, deletedAt: null },
            select: SIGNING_DOCTOR_SELECT,
          })
        : Promise.resolve([]),
    ]);
    const personById = new Map(persons.map((p) => [p.id, p]));
    const doctorById = new Map(doctors.map((d) => [d.id, d]));

    const signatories: SigningAuthorityDto[] = [];
    for (const slot of slots) {
      if (slot.type === 'USER') {
        const p = personById.get(slot.id);
        if (p) {
          signatories.push({
            name: fullName([p.firstName, p.middleName, p.lastName]),
            designation: p.designation ?? undefined,
          });
        }
      } else {
        const d = doctorById.get(slot.id);
        if (d) {
          signatories.push({
            name: fullName([d.firstName, d.lastName]),
            designation:
              d.signatoryDesignation ?? d.registrationCouncil ?? undefined,
            registrationNumber: d.registrationNo || undefined,
            qualification: doctorQualification(d.qualifications) || undefined,
            certifications: doctorCertifications(d) || undefined,
            signatureImage: d.signatureImagePath ?? undefined,
          });
        }
      }
    }
    return signatories;
  }

  /**
   * Resolve the report's approving **Doctor** for the flat
   * `{report_approved_by_*}` tags — name, designation, certifications,
   * qualification (the Doctor's active qualification degrees), registration
   * no. and signature image. Every one of those tags reads this single Doctor,
   * so they always describe the same approver. Per the product decision these
   * tags are Doctor-only, so we
   * take the first signatory slot whose stored type is a Doctor
   * (`CONSULTANT_DOCTOR`/`REPORTING_DOCTOR`), ignoring `USER` slots (which have
   * no certifications/signature). Reads the report's own frozen signatory
   * columns (same snapshot semantics as {@link resolveStoredSignatories}).
   * Returns `null` (→ blank tags, never `undefined`) when no Doctor signatory
   * exists or the record was since soft-deleted.
   */
  private async resolveApprovingDoctor(
    report: Pick<
      LabReportDetailWithContent,
      | 'signatoryAuthority1Id'
      | 'signatoryAuthority1Type'
      | 'signatoryAuthority2Id'
      | 'signatoryAuthority2Type'
      | 'signatoryAuthority3Id'
      | 'signatoryAuthority3Type'
    >,
    tenantId: string,
  ): Promise<{
    name: string;
    designation: string;
    certifications: string;
    qualification: string;
    registrationNo: string;
    signatureImage: string;
  } | null> {
    const doctorSlot = [
      {
        id: report.signatoryAuthority1Id,
        type: report.signatoryAuthority1Type,
      },
      {
        id: report.signatoryAuthority2Id,
        type: report.signatoryAuthority2Type,
      },
      {
        id: report.signatoryAuthority3Id,
        type: report.signatoryAuthority3Type,
      },
    ].find(
      (s): s is { id: string; type: PersonMappingType } =>
        Boolean(s.id) &&
        (s.type === 'CONSULTANT_DOCTOR' || s.type === 'REPORTING_DOCTOR'),
    );
    if (!doctorSlot) return null;

    const d = await this.prisma.doctor.findFirst({
      where: { id: doctorSlot.id, tenantId, deletedAt: null },
      select: SIGNING_DOCTOR_SELECT,
    });
    if (!d) return null;

    return {
      name: fullName([d.firstName, d.lastName]),
      designation: d.signatoryDesignation ?? d.registrationCouncil ?? '',
      certifications: doctorCertifications(d),
      qualification: doctorQualification(d.qualifications),
      registrationNo: d.registrationNo ?? '',
      signatureImage: d.signatureImagePath ?? '',
    };
  }

  /**
   * Builds the render context for Print/Download (LABORATORY.docx §5, §6 —
   * appears on 7 of the 9 report statuses). Bridges `LabReport`'s real data
   * into the shape `PdfReportTemplateService.generatePdf` already expects
   * (`variables`/`sections`/`signatories`) — the PDF engine itself
   * (Puppeteer-based, template CRUD, token resolver) already exists and
   * works, per `GeneratePdfDto`'s own doc comment ("Decoupled from the
   * lab-result models (not yet wired)"); this is that missing wiring.
   *
   * Matches ACCESSION.docx §A.14's explicit module boundary ("report
   * creation and dispatch are in the Finance/Reports module") — no separate
   * Finance/Reports module exists under that name, but `PdfReportTemplateModule`
   * is that module in substance (default template `type` is literally
   * `'lab_report'`), so this reuses it rather than building a second PDF
   * pipeline inside Technician Reporting.
   */
  async buildPrintContext(
    id: string,
    tenantId: string,
    branchId: string | null,
    allBranches = false,
    opts: {
      maskUnfinished?: boolean;
      notesSwitches?: NotesSwitchCache;
      /**
       * Build the report as its working copy is NOW, ignoring any released Provisional version
       * (used only to build a new version at release time).
       */
      workingCopy?: boolean;
      /** Print this released Provisional version instead of the last one (history reprint). */
      versionNo?: number;
    } = {},
  ): Promise<GeneratePdfDto> {
    const report = allBranches
      ? await this.loadReportDetail(id, tenantId, null)
      : await this.findById(id, tenantId, branchId);
    // A report whose results nobody has signed off prints as "Result pending",
    // never as half-entered numbers: always on order-level documents (Print All,
    // Share), and on a single print by a branch that is only the order's owner
    // (the report is held, and being worked on, elsewhere).
    const hideResults =
      !isReportPrintable(report.status) &&
      (!!opts.maskUnfinished ||
        (allBranches && !!report.branchId && report.branchId !== branchId));
    const order = report.orderItem.order;
    const patient = order.patient;

    // A FINISHED report prints the signatories frozen when it was approved; no frozen copy (not approved yet, or an old
    // report with no frozen-content row) resolves them live, as before.
    const frozenSignatories = isReportPrintable(report.status)
      ? await loadFrozenSignatories(this.prisma, tenantId, report.id)
      : null;
    const signatories = frozenSignatories
      ? frozenSignatories.signatories
      : await this.resolveStoredSignatories(report, tenantId);
    const approver = frozenSignatories
      ? frozenSignatories.approver
      : await this.resolveApprovingDoctor(report, tenantId);
    const { timezone, dateFormat, timeFormat } =
      await this.tenantService.getLocale(tenantId);

    // The sample this report's test was drawn from — `OrderSampleTest`/
    // `OrderSample` are raw FKs (no Prisma relation field on `LabReport`),
    // resolved via the same `orderItemId` `LabReport` already carries. A panel
    // item links every member test's samples to the one `orderItemId`, so a
    // panel member is narrowed by its `labTestId` (same scoping as
    // `attachSampleStatuses`); a multi-tube test can still have several rows,
    // so the oldest one carrying a barcode wins (`pickReportSample`). After an
    // internal transfer an item has two live samples (the sender's original and
    // the receiver's copy, which carries no collection dates; the barcode is
    // shared): oldest-first prefers the original, so a transferred test keeps its
    // dates. Feeds the `sample_*` tags and the Sample ID barcode
    // (`{sample_id_barcode}`).
    const sampleLinks = await this.prisma.orderSampleTest.findMany({
      where: {
        tenantId,
        orderItemId: report.orderItemId,
        deletedAt: null,
        ...(report.memberBranchLabTestId && report.labTestId
          ? { labTestId: report.labTestId }
          : {}),
      },
      orderBy: { sample: { createdAt: 'asc' } },
      select: {
        sample: {
          select: {
            collectedAt: true,
            receivedAt: true,
            sampleName: true,
            sampleType: true,
            barcode: true,
          },
        },
      },
    });
    const sample = pickReportSample(sampleLinks);
    const barcodeTags = await buildReportBarcodeTags(
      order.orderCode,
      sample?.barcode,
    );
    // `{public_order_qr_code}` — QR to the patient's public order page
    // (`/public/{tenant}/{branch}/{order}`), so scanning a printed report opens
    // it. Blank when the frontend base URL (`FRONTEND_URL`) or branch is unknown.
    const frontendUrl = this.config.get<string>('exchange.frontendUrl');
    const publicOrderQr = await publicOrderQrCode(
      frontendUrl,
      tenantId,
      order.branchId,
      order.id,
    );
    // `{qr_download_bill}` / `{qr_download_all_report}` — QRs to the public
    // download endpoints (`?download=1` → save-to-device), gated + templated by
    // the branch's QR Code Scan Settings server-side. Order-scoped, so every
    // test on the order prints the same two QRs.
    const billDownloadQr = await publicBillDownloadQrCode(
      frontendUrl,
      tenantId,
      order.branchId,
      order.id,
    );
    const reportDownloadQr = await publicReportDownloadQrCode(
      frontendUrl,
      tenantId,
      order.branchId,
      order.id,
    );
    // "Today" on the branch's calendar — `{patient_age}` is the age as of the
    // print date, and a raw UTC `now` is still yesterday before 05:30 IST.
    const localNow = toBranchLocalInstant(new Date(), timezone);

    // `sample_source_label` is the order-level Sample Source (In-House /
    // Supplied) from `OrderDiagnostics`, not anything on `OrderSample` — a
    // separate lookup since `LAB_REPORT_DETAIL_INCLUDE` doesn't carry it.
    const diagnostics = await this.prisma.orderDiagnostics.findUnique({
      where: { orderId: order.id },
      select: { sampleSource: true },
    });

    // `last_report_prepared_on` is ORDER-scoped: the approval time of the most
    // recently approved test across the whole order (not this one report's
    // `publishedAt`). A report keeps its `approvedAt` after moving on to
    // PUBLISHED/ERROR_REPORTED, so match on `approvedAt` presence rather than a
    // single status — "the latest test that has been approved on this order".
    const latestApproved = await this.prisma.labReport.aggregate({
      where: {
        tenantId,
        deletedAt: null,
        approvedAt: { not: null },
        orderItem: { orderId: order.id },
      },
      _max: { approvedAt: true },
    });
    const lastReportPreparedOn = latestApproved._max.approvedAt ?? null;

    // Most recent SAMPLE-category note (append-only log — latest wins).
    // Scoped across the order's sibling LabReports (same convention as
    // createNote/findNotes — Sample Notes are order-wide, visible to every
    // technician who opens the order, not scoped to whichever single test's
    // report they happened to open), not just this one report's id.
    const siblingIds = await this.siblingReportIds(
      id,
      tenantId,
      allBranches ? null : this.requireBranch(branchId),
    );
    const sampleNote = await this.prisma.labReportNote.findFirst({
      where: {
        labReportId: { in: siblingIds },
        category: 'SAMPLE',
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      select: { body: true },
    });

    // `LabReportResultValue.resultParamId` is a raw FK (no Prisma relation
    // field on the model) — batch-fetch the parameter names separately
    // rather than one query per row.
    const resultParamIds = [
      ...new Set(report.resultValues.map((v) => v.resultParamId)),
    ];
    const resultParams =
      resultParamIds.length === 0
        ? []
        : await this.prisma.labTestResultParam.findMany({
            where: { id: { in: resultParamIds } },
            select: {
              id: true,
              parameterName: true,
              groupName: true,
              sortOrder: true,
              notes: true,
              resultType: true,
              abnormalFlagLogic: true,
            },
          });
    const paramNameById = new Map(
      resultParams.map((p) => [p.id, p.parameterName]),
    );
    // Only QUANTITATIVE parameters get the out-of-range abnormal-flag styling
    // (requirement): a qualitative/semi-quantitative reading has no numeric
    // lower/upper limit to compare against.
    const resultTypeByParamId = new Map(
      resultParams.map((p) => [p.id, p.resultType]),
    );
    // Each parameter's Abnormal Flag Logic (v1.3): the style an out-of-range Quantitative value
    // prints in under Default, and the starting style of a Technician's Highlight.
    const paramStyleByParamId = new Map(
      resultParams.map((p) => [p.id, p.abnormalFlagLogic]),
    );
    const groupNameByParamId = new Map(
      resultParams.map((p) => [p.id, p.groupName ?? '']),
    );
    const sortOrderByParamId = new Map(
      resultParams.map((p) => [p.id, p.sortOrder]),
    );
    // `{result_note}` — a per-result-parameter note, distinct from `sample_note`
    // (a per-order, append-only Sample Notes log entry). The technician's own text
    // for THIS report wins (`LabReportParameterNote`, rich-text HTML); a parameter
    // they never edited keeps the Lab Test catalog's Note (LabTestResultParam.notes,
    // plain text, escaped here). The tag is rich text (`RICH_TEXT_KEYS`), so every
    // value in this map is already safe HTML.
    const noteOverrideByParamId = new Map(
      report.parameterNotes.map((n) => [n.resultParamId, n.content]),
    );
    const notesByParamId = new Map(
      resultParams.map((p) => [
        p.id,
        effectiveParameterNoteHtml(noteOverrideByParamId.get(p.id), p.notes),
      ]),
    );
    // `{overall_result}` — this REPORT's own per-parameter templated content
    // (`LabReportOverallResult`, keyed by (labReportId, resultParamId)), the
    // same source the Overall Result screen edits. Distinct from
    // `result_note` above (a static catalog note shared by every report of
    // this test) — this is per-report, filled in during reporting.
    const overallResultRows =
      resultParamIds.length === 0
        ? []
        : await this.prisma.labReportOverallResult.findMany({
            where: {
              labReportId: id,
              resultParamId: { in: resultParamIds },
              deletedAt: null,
            },
            select: { resultParamId: true, content: true },
          });
    const overallResultByParamId = new Map(
      overallResultRows.map((r) => [r.resultParamId, r.content ?? '']),
    );

    // Each saved reading carries the `referenceRangeId` resolved for it at entry
    // time (by age/gender/method). Join those back to their numeric
    // `lowerLimit`/`upperLimit` + configured `abnormalFlagLogic` so an
    // out-of-range QUANTITATIVE reading can be rendered in its configured
    // abnormal styling (Master Data → Reference Range). Same join as
    // the Trend Report's flag rule, plus `abnormalFlagLogic`.
    const referenceRangeIds = [
      ...new Set(
        report.resultValues
          .map((v) => v.referenceRangeId)
          .filter((rid): rid is string => rid != null),
      ),
    ];
    const referenceRanges =
      referenceRangeIds.length === 0
        ? []
        : await this.prisma.labTestReferenceRange.findMany({
            where: { id: { in: referenceRangeIds } },
            select: {
              id: true,
              lowerLimit: true,
              upperLimit: true,
            },
          });
    const rangeById = new Map(referenceRanges.map((r) => [r.id, r]));

    // Classify one observed reading: how does it print? All the Abnormal Flag Logic v1.3
    // rules live in `resolvePrintStyle` (blank / Not Highlight / Highlight / Default, per result
    // type); this only turns its decision into markup. `abnormal` stays true only when the system
    // itself judged a Quantitative value out of range (Default) — it drives the
    // `{is_observed_*_abnormal}` tags, so a technician's Highlight or Not Highlight never flips
    // them. `html` is the escaped value, wrapped in the style's markup (plus the word Low/High
    // for a "…and High Low" style) only when styled, so `observed1`/`observed2` render as rich
    // text downstream (see `RICH_TEXT_KEYS` in `template-render.service` and
    // `buildTestBodyHtml`). `observed1` and `observed2` are classified independently against the
    // same range and share the one per-parameter option — unlike the Trend Report chart,
    // which flags `observed1` only.
    // `renderMark` turns a decision into markup; the decision itself comes either from the live
    // rules (`classifyObserved`) or, once the report is finished, from the frozen snapshot.
    const renderMark = (
      raw: string,
      decision: {
        style: AbnormalFlag | null;
        label: 'Low' | 'High' | null;
        abnormal: boolean;
      },
    ): { html: string; abnormal: boolean } => {
      // Escaped, and a value written over several lines (or with spaces / tabs) keeps its whitespace exactly as typed.
      const safe = observedValueHtml(raw);
      if (!decision.style) return { html: safe, abnormal: false };
      const text = decision.label ? `${safe} ${decision.label}` : safe;
      return {
        html: `<span style="${abnormalFlagStyle(decision.style)}">${text}</span>`,
        abnormal: decision.abnormal,
      };
    };
    const classifyObserved = (
      raw: string,
      resultParamId: string,
      referenceRangeId: string | null,
      choice: { option: ResultFlagOption; style: AbnormalFlag | null },
    ): { html: string; abnormal: boolean } =>
      renderMark(
        raw,
        resolvePrintStyle({
          resultType: resultTypeByParamId.get(resultParamId),
          paramStyle: paramStyleByParamId.get(resultParamId) ?? null,
          flagOption: choice.option,
          selectedStyle: choice.style,
          observed: raw,
          range: referenceRangeId ? rangeById.get(referenceRangeId) : undefined,
        }),
      );

    // A finished (printable) report prints from the decision frozen when it was validated, so a
    // later Master Data edit or branch sync cannot change it. A finished report with no usable
    // snapshot (finished before the freeze existed and not backfilled yet) follows the live rules.
    const frozenPrint = isReportPrintable(report.status);
    const snapshotByValueId = new Map<string, ResultPrintSnapshot>();
    if (frozenPrint && !hideResults) {
      let unfrozen = 0;
      for (const v of report.resultValues) {
        const snap = parseResultPrintSnapshot(v.printSnapshot);
        if (snap) snapshotByValueId.set(v.id, snap);
        else unfrozen++;
      }
      if (unfrozen > 0) {
        this.logger.warn(
          `Report ${id} (${report.status}): ${unfrozen} reading(s) have no frozen print, printed with the live rules`,
        );
      }
    }

    // A reading with no frozen look in a group renamed since the release stays in the released group (D-06).
    const frozenGroupByParamId = new Map(
      report.resultValues.map((v) => [
        v.resultParamId,
        snapshotByValueId.get(v.id)?.group,
      ]),
    );
    for (const [paramId, released] of adoptRenamedGroups(
      resultParams.map((p) => ({
        paramId: p.id,
        frozen: frozenGroupByParamId.get(p.id),
        live: p.groupName,
      })),
    )) {
      if (released.certain) groupNameByParamId.set(paramId, released.from);
    }

    // `resultValues` (the include on `LAB_REPORT_DETAIL_INCLUDE`) carries no
    // `orderBy` — rows come back in whatever order Postgres returns them,
    // not necessarily insertion or entry order. A multi-parameter test (e.g.
    // CBC) must print in the catalogue's configured `sortOrder`, not
    // arbitrary DB order.
    const sortOf = (v: { id: string; resultParamId: string }): number =>
      snapshotByValueId.get(v.id)?.order ??
      sortOrderByParamId.get(v.resultParamId) ??
      0;
    const sortedResultValues = [...report.resultValues].sort(
      (a, b) => sortOf(a) - sortOf(b),
    );

    const realResults = sortedResultValues.map((v) => {
      // Both observed values share the one per-parameter choice (Default / Highlight / Not
      // Highlight + the Highlight style) the technician set on the result-entry row.
      const highlight = {
        option: v.flagOption,
        style: v.highlightLogic,
      };
      const snap = snapshotByValueId.get(v.id);
      const o1 = snap
        ? renderMark(v.observed1 ?? '', snap.o1)
        : classifyObserved(
            v.observed1 ?? '',
            v.resultParamId,
            v.referenceRangeId,
            highlight,
          );
      const o2 = snap
        ? renderMark(v.observed2 ?? '', snap.o2)
        : classifyObserved(
            v.observed2 ?? '',
            v.resultParamId,
            v.referenceRangeId,
            highlight,
          );
      return {
        parameter_name: snap?.name ?? paramNameById.get(v.resultParamId) ?? '',
        // `observed1`/`observed2` are rich HTML (escaped, optionally wrapped in
        // the configured abnormal-flag styling when out of range) so the
        // `{observed1}`/`{observed2}` tags carry styling automatically.
        // `*_raw` keeps the plain reading for internal, plain-text consumers
        // (the Latte "has-a-result?" gate and the results summary).
        // `is_observed_*_abnormal` is a boolean a template can branch on (e.g.
        // a Latte `{if $row->is_observed_1_abnormal}` flag column).
        observed1: o1.html,
        observed2: o2.html,
        observed1_raw: v.observed1 ?? '',
        observed2_raw: v.observed2 ?? '',
        is_observed_1_abnormal: o1.abnormal,
        is_observed_2_abnormal: o2.abnormal,
        unit: v.unit ?? '',
        methodology: v.methodology ?? '',
        // Alias for the classic old-template tag name (`{method_name}`) — same
        // value as `methodology`, kept separate so pre-existing lab_report
        // templates authored against that tag don't need to be re-authored.
        method_name: v.methodology ?? '',
        reference_display: v.referenceDisplay ?? '',
        group_name:
          snap?.group ?? groupNameByParamId.get(v.resultParamId) ?? '',
        // The technician's own text for this report is live; the configured Note is the frozen one.
        result_note: snap
          ? effectiveParameterNoteHtml(
              noteOverrideByParamId.get(v.resultParamId),
              snap.note,
            )
          : (notesByParamId.get(v.resultParamId) ?? ''),
        overall_result: overallResultByParamId.get(v.resultParamId) ?? '',
      };
    });
    // A finished report with frozen content prints the name it was validated with (the screen shows the same),
    // otherwise the live name. One function works out the live name for the print and for the freeze.
    const printedTestName = report.contentFrozen
      ? (report.frozenTestName ?? '')
      : printedTestNameOf(report.orderItem);
    // The group tick box (CR-04 v4.0): an unticked group, and a ticked group with no value, are left off every printed copy,
    // provisional or final. The Note and Overall Result of a parameter are fields of its row, so they go with it.
    const results = hideResults
      ? [pendingResultRow(printedTestName)]
      : selectPrintedGroups(realResults, report.unprintedGroups);
    // Which Notes sections are left out of this report's print: the technician's
    // saved choice, or, until one exists, the default from the matching Lab Test /
    // Lab Panel setting (ON = none left out, OFF = all left out).
    const notesPrint = await this.resolveNotesPrint(
      tenantId,
      report,
      opts.notesSwitches,
    );
    const leftOut = new Set<string>(notesPrint.excludedSections);
    // Free-text sections and uploaded files can hold unsigned findings too. A
    // left-out Notes section prints as empty, so a template that wraps it in an
    // `{{#if …}}` block (or a Latte `{if}`) drops the heading too.
    const section = (
      key: NoteSectionKey,
      value: string | null | undefined,
    ): string => (hideResults || leftOut.has(key) ? '' : (value ?? ''));

    const context: GeneratePdfDto = {
      variables: {
        order_code: order.orderCode,
        // The order's real date/time: the operator-entered `orderTime` when
        // one was typed, else the order's creation instant (`createdAt`) in the
        // tenant timezone — `orderTime` is usually unset, which used to print
        // every order at `12:00 AM`. See `resolveOrderLocalDateTime`. Like
        // every report date below, printed per the tenant `date_format`/`time_format`.
        order_date: formatOrderPrintDate(order, timezone, dateFormat),
        order_date_time: formatOrderPrintDateTime(
          order,
          timezone,
          dateFormat,
          timeFormat,
        ),
        order_external_id: order.externalOrderId ?? '',
        // Alias for the classic old-template tag name (`{external_order_id}`)
        // — same value as `order_external_id`, kept separate so authors of
        // pre-existing lab_report templates don't need to re-author them.
        external_order_id: order.externalOrderId ?? '',
        patient_name: [patient.firstName, patient.middleName, patient.lastName]
          .filter(Boolean)
          .join(' '),
        patient_salutation: patient.salutation ?? '',
        // Single leading-unit age from DOB via the shared `patientPrintAgeDisplay`
        // rule: Years at ≥12 months, Months at 1–11 months, Days under a month;
        // stored age/ageType fallback when DOB is absent. Same rule as the
        // bill/TRF/sample-label tag.
        patient_age: patientPrintAgeDisplay(
          patient.dateOfBirth ?? null,
          patient.age,
          patient.ageType,
          localNow,
        ),
        patient_gender: genderLabel(patient.gender),
        patient_um_id: patient.umId ?? '',
        patient_mobile: patient.mobile ?? '',
        patient_address1: patient.addressLine1 ?? '',
        referred_by: order.referredByDoctor
          ? [order.referredByDoctor.firstName, order.referredByDoctor.lastName]
              .filter(Boolean)
              .join(' ')
          : '',
        referral_panel: order.referralPanel?.name ?? '',
        test_name: printedTestName,
        // Does this test belong to a lab panel: `{is_lab_panel}` ("Yes" or empty,
        // for `{{#if is_lab_panel}}`) plus `{lab_panel_name}` / `{lab_panel_code}`.
        // From the order line (`branchLabPanelId`), so a panel's member reports and
        // an old combined panel report all carry it; a single test does not.
        ...labPanelTags(report.orderItem),
        // `{report_status}` is the raw status key (`PENDING`, `APPROVED`, `PROVISIONAL`, ...): a print template
        // can compare it, and it printed the key before the readable label existed (CR-04 v4.0, decision of
        // 2026-12-16). `{report_status_label}` is the screen's wording ("Validation Pending", "Approved",
        // "Provisionally Approved", ...).
        report_status: hideResults ? LabReportStatus.PENDING : report.status,
        report_status_label: reportStatusLabel(
          hideResults ? LabReportStatus.PENDING : report.status,
        ),
        // `{is_provisional}`: "Yes" on a provisional copy (set below when a released version is printed), always
        // present and empty otherwise, so the plain tag never prints as literal text on a final report and
        // `{{#if is_provisional}}` stays false.
        is_provisional: '',
        // `{provisional_released_at}`: when the provisional copy being printed was released; empty on a final report.
        provisional_released_at: '',
        // `{supersedes_provisional_text}`: "This final report supersedes provisional report(s) issued on ..." on a final
        // report that replaced provisional copies, empty otherwise. The backend does not print it by itself.
        supersedes_provisional_text: '',
        useful_for: section('useful_for', report.contentSections.usefulFor),
        interpretation: section(
          'interpretation',
          report.contentSections.interpretation,
        ),
        limitations: section('limitations', report.contentSections.limitations),
        // Bug fix: `remarks` was fetched into `contentSections` (screen/API
        // already show it) but never assigned into the print `variables` here
        // — `{remarks}` could never resolve in a lab_report template.
        remarks: section('remarks', report.contentSections.remarks),
        references: section('references', report.contentSections.references),
        last_report_prepared_on: lastReportPreparedOn
          ? formatReportDateTime(
              toBranchLocalInstant(lastReportPreparedOn, timezone),
              dateFormat,
              timeFormat,
            )
          : '',
        sample_collected_date: sample?.collectedAt
          ? formatReportDateTime(
              toBranchLocalInstant(sample.collectedAt, timezone),
              dateFormat,
              timeFormat,
            )
          : '',
        sample_received_date: sample?.receivedAt
          ? formatReportDateTime(
              toBranchLocalInstant(sample.receivedAt, timezone),
              dateFormat,
              timeFormat,
            )
          : '',
        sample_name: sample?.sampleName ?? '',
        sample_type: sample?.sampleType ?? '',
        sample_source_label: sampleSourceLabel(diagnostics?.sampleSource),
        // Approver (Doctor-only per product decision) — flat tags for templates
        // that print the signing pathologist inline in the body. Blank (never
        // `undefined`) when no Doctor signatory is stored on the report.
        report_approved_by_name: approver?.name ?? '',
        report_approved_by_designation: approver?.designation ?? '',
        report_approved_by_certifications: approver?.certifications ?? '',
        report_approved_by_qualification: approver?.qualification ?? '',
        report_approved_by_registration_no: approver?.registrationNo ?? '',
        report_approved_by_signature: approver?.signatureImage ?? '',
        // Patient photo (persisted on `Patient.photoUrl`, set at registration).
        // Flat `{patient_image}` prints the URL; `{{image:patient_image}}`
        // auto-renders an <img> via the images map below.
        patient_image: patient.photoUrl ?? '',
        // Barcode/QR images (data URIs), rendered from the IDs:
        // `{order_id_barcode}` = Order ID (`Order.orderCode`, e.g. `ORD-00113`)
        // as Code 128, `{order_id_qr_code}` = the same Order ID as a QR code,
        // `{sample_id_barcode}` = Sample ID (this report's `OrderSample.barcode`)
        // as Code 128. Each renders as an image whether written `{tag}`,
        // `{{image:tag}}` (images map below) or `<img src="{tag}">` — see
        // `resolveBareImageTags`.
        order_id_barcode: barcodeTags.order_id_barcode,
        order_id_qr_code: barcodeTags.order_id_qr_code,
        sample_id_barcode: barcodeTags.sample_id_barcode,
        // Public patient-order page QR (URL-valued, not an ID) — see above.
        public_order_qr_code: publicOrderQr,
        // Public document-download QRs (URL-valued) — scanning saves the bill /
        // all-reports PDF to the patient's device. See above.
        qr_download_bill: billDownloadQr,
        qr_download_all_report: reportDownloadQr,
        sample_note: sampleNote?.body ?? '',
        // `{test_file_attachment}` — the PDF(s) uploaded via this test's
        // "File +" button, as `<embed>` markup (printed unescaped, see
        // `RICH_TEXT_KEYS`). Built from THIS report's attachments only.
        test_file_attachment: hideResults
          ? ''
          : buildTestFileAttachmentHtml(report.attachments),
        // `{test_file_attachment_without_header}` — the SAME File+ uploads, but
        // as hidden markers the PDF pipeline turns into APPENDED pages at the end
        // of the finished report (PDF merged as-is, image → one page) instead of
        // drawing them inline. Printed unescaped (see `RICH_TEXT_KEYS`). Masked
        // like `{test_file_attachment}`: an unfinished report must not append its
        // uploaded files either (they can hold unsigned findings).
        test_file_attachment_without_header: hideResults
          ? ''
          : buildTestFileAttachmentAppendHtml(report.attachments),
      },
      // Backs the `{{image:ID}}` tokens (and the bare barcode tags) for the
      // image-valued fields above — `TemplateRenderService.interpolateImages`
      // resolves those tokens against this map only (never against
      // `variables`), so without these entries the tags render blank
      // regardless of template or environment.
      images: {
        report_approved_by_signature: approver?.signatureImage ?? '',
        patient_image: patient.photoUrl ?? '',
        order_id_barcode: barcodeTags.order_id_barcode,
        order_id_qr_code: barcodeTags.order_id_qr_code,
        sample_id_barcode: barcodeTags.sample_id_barcode,
        public_order_qr_code: publicOrderQr,
        qr_download_bill: billDownloadQr,
        qr_download_all_report: reportDownloadQr,
      },
      sections: { results },
      signatories,
    };
    return this.applyProvisionalToContext(context, report, tenantId, opts, {
      timezone,
      dateFormat,
      timeFormat,
    });
  }

  /**
   * CR-04: shape a report's print context around its Provisional versions.
   *  - A report with a live released version (or a history reprint of a chosen one) prints THAT
   *    version, never the working copy: the stored header and content text and the stored result rows.
   *    The backend adds no provisional look (banner, watermark, disclaimer, marking rows): the template
   *    shows it from the tags `{is_provisional}`, `{provisional_released_at}`, `{provisional_status_line}`,
   *    `{provisional_update_no}`, `{provisional_note}` and `{provisional_next_update}`. Files attached to
   *    the working copy are left out, they are not part of a version.
   *  - A final report that replaced provisional versions exposes the sentence "This final report supersedes
   *    provisional report(s) issued on ..." as the tag `{supersedes_provisional_text}` (empty on every other
   *    report). The backend no longer adds it to the print itself (changed 2026-12-23): the template decides
   *    whether and where to show it.
   * Anything else is returned unchanged.
   */
  private async applyProvisionalToContext(
    context: GeneratePdfDto,
    report: {
      id: string;
      status: LabReportStatus;
      lastReleasedVersionId: string | null;
      provisionalCount: number;
    },
    tenantId: string,
    opts: { workingCopy?: boolean; versionNo?: number },
    locale: { timezone: string; dateFormat: string; timeFormat: string },
  ): Promise<GeneratePdfDto> {
    if (opts.workingCopy) return context;
    const fmt = (d: Date): string =>
      formatReportDateTime(
        toBranchLocalInstant(d, locale.timezone),
        locale.dateFormat,
        locale.timeFormat,
      );

    const version =
      opts.versionNo !== undefined
        ? await this.prisma.labReportVersion.findFirst({
            where: {
              labReportId: report.id,
              tenantId,
              versionNo: opts.versionNo,
              deletedAt: null,
            },
          })
        : report.lastReleasedVersionId
          ? await this.prisma.labReportVersion.findFirst({
              where: {
                id: report.lastReleasedVersionId,
                tenantId,
                deletedAt: null,
              },
            })
          : null;
    if (opts.versionNo !== undefined && !version) {
      throw new LabReportVersionNotFoundException(report.id, opts.versionNo);
    }
    if (version) {
      // A provisional paper is never signed: signatory columns and approval stamps can survive from an
      // earlier approval (Error Reported + Re-Run, or Edit Report), so they are taken off here.
      context = withoutSignatures(context);
      const snap = parseVersionSnapshot(version.snapshot);
      if (!snap) {
        // Never fall back to the working copy: it may hold results nobody released.
        this.logger.warn(
          `Report ${report.id}: provisional version ${version.versionNo} has no readable snapshot, printed as pending`,
        );
        return {
          ...context,
          // It is still a provisional copy being printed: the tags must say so, not show the live
          // status (for example Approved) above a "Result pending" row.
          variables: {
            ...context.variables,
            report_status: LabReportStatus.PROVISIONAL,
            report_status_label: reportStatusLabel(LabReportStatus.PROVISIONAL),
            is_provisional: 'Yes',
            provisional_released_at: fmt(version.releasedAt),
          },
          sections: {
            ...context.sections,
            results: [pendingResultRow(toText(context.variables?.test_name))],
          },
        };
      }
      const mark = {
        versionNo: version.versionNo,
        releasedAtText: fmt(version.releasedAt),
        releasedByName: version.releasedByName,
        note: version.note,
        nextUpdateText: version.nextUpdateText,
      };
      return {
        ...context,
        variables: {
          ...context.variables,
          ...snap.variables,
          report_status: LabReportStatus.PROVISIONAL,
          report_status_label: reportStatusLabel(LabReportStatus.PROVISIONAL),
          // The backend adds no provisional mark of its own (no banner, watermark, disclaimer or extra rows): the
          // template shows them from these tags (change of 2026-12-21).
          is_provisional: 'Yes',
          // When the version being printed was released, in the branch's date and time format (always the
          // release time, also after Update Results corrected the version).
          provisional_released_at: mark.releasedAtText,
          provisional_update_no: String(version.versionNo),
          provisional_status_line: provisionalStatusLine(mark),
          provisional_note: version.note,
          provisional_next_update: version.nextUpdateText ?? '',
          test_file_attachment: '',
          test_file_attachment_without_header: '',
        },
        sections: {
          ...context.sections,
          results: snap.results,
        },
      };
    }

    if (
      report.provisionalCount > 0 &&
      (report.status === LabReportStatus.APPROVED ||
        report.status === LabReportStatus.PUBLISHED)
    ) {
      const superseded = await this.prisma.labReportVersion.findMany({
        where: {
          labReportId: report.id,
          tenantId,
          deletedAt: null,
          endState: LabReportVersionEndState.SUPERSEDED_BY_FINAL,
        },
        orderBy: { releasedAt: 'asc' },
        select: { releasedAt: true },
      });
      const text = supersedesText(superseded.map((v) => fmt(v.releasedAt)));
      if (text) {
        return {
          ...context,
          variables: {
            ...context.variables,
            supersedes_provisional_text: text,
          },
        };
      }
    }
    return context;
  }

  /**
   * Print/Download a report (LABORATORY.docx §6.10's "Print / Download"
   * action). When `templateId` is given (the picker's explicit "Print") it is
   * used verbatim; when omitted (the "Skip Selection" action) the template is
   * resolved centrally via {@link resolvePrintTemplateId} (Test Template →
   * Configuration default → first active template → error), then rendered with
   * this report's real data via `PdfReportTemplateService.generatePdf`.
   * @param type which `PdfReportTemplate` type to resolve against when
   * `templateId` is omitted — `lab_report` (single test) or `lab_panel`.
   * Ignored when `templateId` is given explicitly.
   * @throws NoActivePrintTemplateException if nothing resolves (no per-test
   * mapping, no configured default, and no active template of `type`)
   */
  async print(
    id: string,
    tenantId: string,
    branchId: string | null,
    templateId?: string,
    type: 'lab_report' | 'lab_panel' = 'lab_report',
    allBranches = false,
    maskUnfinished = false,
    notesSwitches?: NotesSwitchCache,
    printOpts: { versionNo?: number } = {},
  ): Promise<Buffer> {
    // B2B Referral Panel isolation: a panel prints only its own reports.
    await this.assertReportInActivePanel(tenantId, id);
    // ...and only finished (Approved / Published) or released (Provisional) reports.
    await this.assertReportPrintableForPanel(tenantId, id);
    // Referral Panel Settings — Restrict Report Access (Credit Limit/Days).
    await this.referralCredit.assertReportAccessAllowedByReportId(tenantId, id);
    await this.assertReportOrderNotCancelledForPrint(tenantId, id);
    await this.assertReportItemNotRemovedForPrint(tenantId, id);
    // The order's own branch may print any report on its order, held anywhere —
    // the same rule Print All applies — so the two buttons never disagree.
    const wholeOrder =
      allBranches ||
      (!!branchId && (await this.ownsReportsOrder(id, tenantId, branchId)));
    const context = await this.buildPrintContext(
      id,
      tenantId,
      branchId,
      wholeOrder,
      { maskUnfinished, notesSwitches, versionNo: printOpts.versionNo },
    );
    const resolvedTemplateId =
      templateId ??
      (await this.resolvePrintTemplateId(
        tenantId,
        branchId,
        type,
        await this.getTestReportTemplateId(id, tenantId),
      ));
    // Pass both engine contexts; `generatePdf` picks the right one by the
    // template body's syntax. A Latte-authored `lab_report` template (e.g. the
    // ezHealthTrack `{foreach $tests}`/`{$test->rows}` style) renders against the
    // object-shaped `$tests`/`$test` context instead of being flat-rendered
    // (which would emit its `{foreach}`/`{$…}` tags verbatim into the PDF).
    return this.pdfReportTemplateService.generatePdf(
      resolvedTemplateId,
      tenantId,
      context,
      this.buildTestLatteContext(context),
    );
  }

  /**
   * The ONE authoritative lab-report template resolver (frontend "Skip
   * Selection" and every no-`templateId` print path funnels through here, so the
   * fallback order lives in exactly one place — never duplicated in the UI):
   *
   *   1. **Test Template** — the per-test mapping (`BranchLabTest`/
   *      `BranchLabPanel.reportTemplateId`), when set and still active.
   *   2. **Default Lab Template** — the Configuration default for this slot
   *      (`PdfTemplateConfig`, `slotKey === type`), active-branch first then the
   *      tenant-wide config, when set and still active.
   *   3. **First Active Branch Template** — the first active `PdfReportTemplate`
   *      of `type` in the tenant.
   *   4. **No Template Available** — nothing resolved.
   *
   * @param testReportTemplateId the per-test mapping id (step 1), or null
   * @throws NoActivePrintTemplateException if steps 1-3 all yield nothing
   */
  private async resolvePrintTemplateId(
    tenantId: string,
    branchId: string | null,
    type: PdfReportTemplateType = 'lab_report',
    testReportTemplateId?: string | null,
  ): Promise<string> {
    // 1. Test-level mapping.
    if (
      testReportTemplateId &&
      (await this.isActiveTemplate(testReportTemplateId, tenantId))
    ) {
      return testReportTemplateId;
    }
    // 2. Configuration default (branch-level, then tenant-wide).
    const configured = await this.resolveConfigDefaultTemplateId(
      tenantId,
      branchId,
      type,
    );
    if (configured) return configured;
    // 3. First active template of this type.
    const { data } = await this.pdfReportTemplateService.findAllForTenant(
      tenantId,
      1,
      1,
      { type, status: 'ACTIVE' },
    );
    if (data[0]) return data[0].id;
    // 4. Nothing available.
    throw new NoActivePrintTemplateException(tenantId);
  }

  /**
   * The per-test report-template mapping for a report's ordered lab test.
   * Prefers the branch copy's own mapping (`BranchLabTest.reportTemplateId`, set
   * on branch-admin Master Data), then falls back to the source tenant test's
   * mapping (`LabTest.reportTemplateId`, set on business-admin Master Data) so a
   * business-admin mapping is honored even before it is synced into the branch
   * copy. Returns null for panels (which carry no per-test template field), for
   * free-text order items, or when nothing is mapped.
   */
  private async getTestReportTemplateId(
    reportId: string,
    tenantId: string,
  ): Promise<string | null> {
    const report = await this.prisma.labReport.findFirst({
      where: { id: reportId, tenantId, deletedAt: null },
      select: {
        // the entry the holding branch works the test with (null = the order line's)
        performingEntry: {
          select: { reportTemplateId: true, sourceLabTestId: true },
        },
        orderItem: {
          select: {
            branchLabTest: {
              select: { reportTemplateId: true, sourceLabTestId: true },
            },
          },
        },
      },
    });
    // The processing branch's own mapping applies once the report was sent to it
    // (a panel item keeps its no-per-test-template behaviour).
    const branchTest = report?.orderItem?.branchLabTest
      ? (report.performingEntry ?? report.orderItem.branchLabTest)
      : null;
    if (!branchTest) return null;

    // 1. Branch copy's own mapping (branch-admin Master Data).
    if (branchTest.reportTemplateId) return branchTest.reportTemplateId;

    // 2. Source tenant test mapping (business-admin Master Data).
    if (branchTest.sourceLabTestId) {
      const source = await this.prisma.labTest.findFirst({
        where: { id: branchTest.sourceLabTestId, tenantId, deletedAt: null },
        select: { reportTemplateId: true },
      });
      if (source?.reportTemplateId) return source.reportTemplateId;
    }
    return null;
  }

  /**
   * The Configuration default template id for a slot, preferring the active
   * branch's config and falling back to the tenant-wide config. Returns null
   * when unset or the configured template is no longer active.
   */
  private async resolveConfigDefaultTemplateId(
    tenantId: string,
    branchId: string | null,
    slotKey: string,
  ): Promise<string | null> {
    const scopes: (string | null)[] = branchId ? [branchId, null] : [null];
    for (const scope of scopes) {
      const map = await this.pdfTemplateConfigService.getConfig(
        tenantId,
        scope,
      );
      const templateId = map[slotKey];
      if (templateId && (await this.isActiveTemplate(templateId, tenantId))) {
        return templateId;
      }
    }
    return null;
  }

  /** True when `templateId` is an active, non-deleted template of the tenant. */
  private async isActiveTemplate(
    templateId: string,
    tenantId: string,
  ): Promise<boolean> {
    const template = await this.prisma.pdfReportTemplate.findFirst({
      where: { id: templateId, tenantId, deletedAt: null, isActive: true },
      select: { id: true },
    });
    return template !== null;
  }

  /**
   * Build the Latte render context for a `lab_all_report` template — one
   * continuous document that iterates EVERY test on the order. Shapes the data
   * the ported legacy templates expect:
   *  - `report_tests.tests[]` — one entry per test/report on the order, each
   *    carrying its pre-rendered `body_html` (result table + content sections),
   *    per-test `sample_collected_date`/`sample_received_date`/`report_prepared_on`
   *    (DD-MM-YYYY hh:mm AM/PM), `lab_test_id`, and a `tests[]` visibility list.
   *  - `report_tests.groups[]` — the department-grouped section. Left empty here
   *    (all reports flow through the flat `tests[]` section, which the templates
   *    iterate identically); the shape is preserved so a grouped template still
   *    parses. The block-page-header's `$group_name` param is unused by the
   *    reference template, so grouping has no visual effect today.
   *  - `header_fields` — the order/patient header block shared across pages
   *    (incl. `order_code`, also aliased at the root as the bare `{order_code}`).
   *
   * Reuses {@link buildPrintContext} per report so every Part-A tag fix (dates,
   * `sample_source_label`, external id, patient photo, approver) is inherited.
   * @throws OrderReportsNotFoundException if the order (or selected items) has no reports
   */
  async buildAllReportsContext(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    orderItemIds?: string[],
    scope?: WorklistBranchScope,
    publishedOnly = false,
    departmentIds: string[] = [],
  ): Promise<{
    latteContext: Record<string, unknown>;
    flatContext: GeneratePdfDto;
  }> {
    const activeBranchId = this.requireBranch(branchId);
    // The order-owner branch prints every report on the order (any branch);
    // every other branch prints the reports in the branches it may reach.
    const allBranches = await this.canPrintWholeOrder(
      orderId,
      tenantId,
      activeBranchId,
    );
    const reportWhere: Prisma.LabReportWhereInput = {
      tenantId,
      deletedAt: null,
      // A test removed from the order has a kept-but-frozen report: it never prints.
      orderItem: { orderId, deletedAt: null },
      ...(orderItemIds && orderItemIds.length > 0
        ? { orderItemId: { in: orderItemIds } }
        : {}),
      // Public patient access prints PUBLISHED reports only (see printAllForOrder).
      ...(publishedOnly ? { status: LabReportStatus.PUBLISHED } : {}),
    };
    if (!allBranches) {
      // Own branch only when no scope is given (the share flows).
      this.applyBranchScope(
        reportWhere,
        scope ?? { rules: [{ branchId: activeBranchId, statuses: 'ALL' }] },
      );
    }
    // B2B Referral Panel: only finished reports go into the document.
    applyB2bPrintableReportScope(reportWhere, getReferralPanelId());
    const reportRows = await this.prisma.labReport.findMany({
      where:
        departmentIds.length > 0
          ? { AND: [reportWhere, reportDepartmentWhere(departmentIds)] }
          : reportWhere,
      select: {
        id: true,
        branchId: true,
        labTestId: true,
        status: true,
        approvedAt: true,
        publishedAt: true,
        lastReleasedVersionId: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (reportRows.length === 0) {
      throw getReferralPanelId()
        ? new LabReportPrintNotApprovedForPanelException(orderId)
        : new OrderReportsNotFoundException(orderId);
    }
    // CR-04: release time of each test's live Provisional copy, for its "Reported On" date.
    const liveVersionIds = reportRows
      .map((r) => r.lastReleasedVersionId)
      .filter((v): v is string => !!v);
    const liveVersionReleasedAt = new Map<string, Date>();
    if (liveVersionIds.length > 0) {
      const liveVersions = await this.prisma.labReportVersion.findMany({
        where: { id: { in: liveVersionIds }, tenantId, deletedAt: null },
        select: { id: true, releasedAt: true },
      });
      for (const v of liveVersions)
        liveVersionReleasedAt.set(v.id, v.releasedAt);
    }

    const { timezone, dateFormat, timeFormat } =
      await this.tenantService.getLocale(tenantId);

    // Order/patient/diagnostics/referral for the shared header block.
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      include: {
        patient: true,
        referredByDoctor: true,
        referralPanel: true,
      },
    });
    if (!order) {
      throw new OrderReportsNotFoundException(orderId);
    }
    const diagnostics = await this.prisma.orderDiagnostics.findUnique({
      where: { orderId },
      select: { sampleSource: true },
    });
    const patient = order.patient;
    const headerFields = {
      // Letterhead image is not wired to a source yet (branch logo/print-template
      // header); templates that need it can reference a branch asset later.
      header_image: '',
      patient: {
        salutation: salutationLabel(patient.salutation),
        full_name: fullName([
          patient.firstName,
          patient.middleName,
          patient.lastName,
        ]),
      },
      // Same shared single-unit age as `{patient_age}` (see buildPrintContext).
      client_age: patientPrintAgeDisplay(
        patient.dateOfBirth ?? null,
        patient.age,
        patient.ageType,
        toBranchLocalInstant(new Date(), timezone),
      ),
      // Raw M/F/O code (templates test `client_gender == 'M'`).
      client_gender: patient.gender
        ? String(patient.gender).charAt(0).toUpperCase()
        : '',
      client_phone: patient.mobile ?? '',
      client_uhid: patient.umId ?? '',
      // Order ID text (`Order.orderCode`, e.g. `ORD-00114`) — the same value
      // `order_id_barcode` encodes. Also exposed at the context root so the
      // bare `{order_code}` tag resolves (see the return below).
      order_code: order.orderCode,
      external_order_id: order.externalOrderId ?? '',
      sample_source_label: sampleSourceLabel(diagnostics?.sampleSource),
      // Reference templates default an absent referrer/panel to the sentinel
      // `" -- "` and swap it for "Self"/"Walk-in" in the layout.
      refer_by_name: order.referredByDoctor
        ? fullName([
            order.referredByDoctor.firstName,
            order.referredByDoctor.lastName,
          ])
        : ' -- ',
      referring_panel_name: order.referralPanel?.name ?? ' -- ',
      // Same resolution as the single report's `{order_date_time}`: typed
      // `orderTime`, else the order's `createdAt` in the tenant timezone.
      order_date_time: formatOrderPrintDateTime(
        order,
        timezone,
        dateFormat,
        timeFormat,
      ),
      // Order ID barcode IMAGE src (Code 128 data URI of the Order ID
      // `Order.orderCode`; templates use it as `<img src=…>`). Also aliased at
      // the context root (see `allReportsLatteRootAliases`).
      order_id_barcode: code128DataUri(order.orderCode),
      // Order ID QR IMAGE src (QR data URI of the same `Order.orderCode`), as the
      // single report's `{order_id_qr_code}`. Also aliased at the context root.
      order_id_qr_code: await qrCodeDataUri(order.orderCode),
      // Public patient-order page QR (data URI). Latte has no `{{image:…}}`
      // token, so all-report templates print it as `<img
      // src="{public_order_qr_code}">`.
      public_order_qr_code: await publicOrderQrCode(
        this.config.get<string>('exchange.frontendUrl'),
        tenantId,
        order.branchId,
        order.id,
      ),
      // Public document-download QRs (data URIs) — `<img
      // src="{$header_fields->qr_download_bill}">` / `qr_download_all_report`.
      // Scanning saves the bill / all-reports PDF to the patient's device.
      qr_download_bill: await publicBillDownloadQrCode(
        this.config.get<string>('exchange.frontendUrl'),
        tenantId,
        order.branchId,
        order.id,
      ),
      qr_download_all_report: await publicReportDownloadQrCode(
        this.config.get<string>('exchange.frontendUrl'),
        tenantId,
        order.branchId,
        order.id,
      ),
    };

    // Per-report body + dates, reusing the single-report context builder.
    const notesSwitches: NotesSwitchCache = new Map();
    const contexts = await Promise.all(
      // Each report is rendered through ITS OWN branch (settings, templates);
      // the order-owner branch reads every report on the order.
      reportRows.map((r) =>
        this.buildPrintContext(
          r.id,
          tenantId,
          r.branchId ?? branchId,
          allBranches,
          { maskUnfinished: true, notesSwitches },
        ),
      ),
    );
    // "Reported On" per report (the all-reports template skips a test without that date).
    const preparedOnById = reportRows.map((r) =>
      reportPreparedAt({
        approvedAt: r.approvedAt,
        publishedAt: r.publishedAt,
        liveVersionReleasedAt: r.lastReleasedVersionId
          ? liveVersionReleasedAt.get(r.lastReleasedVersionId)
          : null,
      }),
    );
    const reports = await Promise.all(
      reportRows.map(async (r, idx) => {
        const c = contexts[idx];
        const preparedOn = preparedOnById[idx];
        return {
          lab_test_id: r.labTestId ?? '',
          body_html: await this.buildReportBodyHtml(
            r.id,
            tenantId,
            r.branchId ?? branchId,
            c,
          ),
          // This test is printed as a Provisional copy (`{if $report->is_provisional}`), and its status
          // (`$report->report_status`, e.g. PROVISIONAL / APPROVED), so a template can group or style by it.
          is_provisional: toText(c?.variables?.is_provisional) !== '',
          report_status: toText(c?.variables?.report_status),
          report_status_label: toText(c?.variables?.report_status_label),
          // When this provisional copy was released (`$report->provisional_released_at`); empty on a final test.
          provisional_released_at: toText(
            c?.variables?.provisional_released_at,
          ),
          // On a final test that replaced provisional copies: the "This final report supersedes ..." sentence (`{supersedes_provisional_text}`).
          supersedes_provisional_text: toText(
            c?.variables?.supersedes_provisional_text,
          ),
          // Does this test belong to a lab panel (`$report->is_lab_panel`, a real
          // boolean for `{if}`), and which one.
          is_lab_panel: toText(c?.variables?.is_lab_panel) !== '',
          lab_panel_name: toText(c?.variables?.lab_panel_name),
          lab_panel_code: toText(c?.variables?.lab_panel_code),
          sample_collected_date: toText(c?.variables?.sample_collected_date),
          sample_received_date: toText(c?.variables?.sample_received_date),
          report_prepared_on: preparedOn
            ? formatReportDateTime(
                toBranchLocalInstant(preparedOn, timezone),
                dateFormat,
                timeFormat,
              )
            : '',
          // This test's own File+ PDFs (`{$report->test_file_attachment|noescape}`).
          test_file_attachment: toText(c?.variables?.test_file_attachment),
          // Same test's File+ files, but APPENDED at the report's end instead of
          // drawn inline (`{$report->test_file_attachment_without_header|noescape}`).
          test_file_attachment_without_header: toText(
            c?.variables?.test_file_attachment_without_header,
          ),
          // One visible test entry per report (a panel's sub-tests are already
          // flattened into `body_html`); drives the templates' display gate/count.
          tests: [{ display_test_sample: '1' }],
        };
      }),
    );

    // Flat-engine fallback context — for `lab_all_report` templates authored in
    // the flat `{tag}`/`{{#each}}` syntax (e.g. the seeded "Sample Lab All
    // Reports") rather than Latte. Derived from the SAME per-report `contexts`
    // (no extra queries): order/patient-level `variables` come from the first
    // report; `sections.reports` is one row per report; `sections.results`
    // flattens every parameter row across the order (each tagged with its
    // `test_name` for `{{this.test_name}}`).
    const firstCtx = contexts[0];
    const flatContext: GeneratePdfDto = {
      variables: {
        ...(firstCtx?.variables ?? {}),
        report_count: String(reports.length),
        // Test-scoped: the first report's files must not print as the whole
        // order's. Use `{test_file_attachment}` inside `{{#each reports}}`.
        test_file_attachment: '',
        // Same reasoning for the append variant — blank at the top level; use
        // `{test_file_attachment_without_header}` inside `{{#each reports}}`.
        test_file_attachment_without_header: '',
        // Test-scoped too: whether a test belongs to a panel is not a property of the
        // whole order. Use `{is_lab_panel}` / `{lab_panel_name}` / `{lab_panel_code}`
        // (and `{{#if is_lab_panel}}`) inside `{{#each reports}}`.
        is_lab_panel: '',
        lab_panel_name: '',
        lab_panel_code: '',
        // Test-scoped as well: the first report being provisional says nothing about the order. Use
        // `{is_provisional}` / `{report_status}` / `{provisional_released_at}` inside `{{#each reports}}`.
        is_provisional: '',
        provisional_released_at: '',
        supersedes_provisional_text: '',
      },
      images: firstCtx?.images ?? {},
      sections: {
        reports: reports.map((rep, idx) => {
          const v = contexts[idx]?.variables ?? {};
          const rows = contexts[idx]?.sections?.results ?? [];
          return {
            test_name: toText(v.test_name),
            is_lab_panel: toText(v.is_lab_panel),
            lab_panel_name: toText(v.lab_panel_name),
            lab_panel_code: toText(v.lab_panel_code),
            report_status: toText(v.report_status),
            report_status_label: toText(v.report_status_label),
            // "Yes" when this test prints as a provisional copy, else empty (`{{#if is_provisional}}`).
            is_provisional: rep.is_provisional ? 'Yes' : '',
            provisional_released_at: rep.provisional_released_at,
            supersedes_provisional_text: rep.supersedes_provisional_text,
            sample_collected_date: rep.sample_collected_date,
            sample_received_date: rep.sample_received_date,
            report_prepared_on: rep.report_prepared_on,
            test_file_attachment: rep.test_file_attachment,
            test_file_attachment_without_header:
              rep.test_file_attachment_without_header,
            results_summary: rows
              .map((r) => {
                const unit = toText(r.unit);
                // Plain-text summary — use the raw reading, not the
                // styled-HTML `observed1` (falling back to `observed1` for a
                // context not built by `buildPrintContext`).
                return `${toText(r.parameter_name)}: ${toText(
                  r.observed1_raw ?? r.observed1,
                )}${unit ? ` ${unit}` : ''}`.trim();
              })
              .filter((s) => s !== ':')
              .join('; '),
          };
        }),
        results: contexts.flatMap((c) => {
          const testName = toText(c?.variables?.test_name);
          return (c?.sections?.results ?? []).map((r) => ({
            ...r,
            test_name: testName,
          }));
        }),
      },
      signatories: firstCtx?.signatories ?? [],
    };

    return {
      latteContext: {
        report_tests: { groups: [], tests: reports },
        header_fields: headerFields,
        // Root aliases of the order-level tags (`{order_code}`,
        // `<img src="{order_id_barcode}">`, `{order_id_qr_code}`,
        // `{public_order_qr_code}`, `{qr_download_*}`), so they resolve the same
        // in a Latte all-report template's header, body and footer. The flat
        // fallback already carries them via `flatContext.variables`.
        ...allReportsLatteRootAliases(headerFields),
      },
      flatContext,
    };
  }

  /**
   * Build one test's `body_html` for a `lab_all_report` by rendering the report
   * through its OWN configured single-report `lab_report` template BODY — the
   * same Test-Template → Configuration → first-active resolution a standalone
   * print uses ({@link resolvePrintTemplateId}) — so each test preserves its
   * full designed report structure. This mirrors ezHealthTrack's
   * `get_body_section()`, which renders each test's own `meta['body_html']` and
   * stores the result as that test's `body_html` for the outer all-reports loop.
   *
   * Only the single-report template's BODY is rendered (not its `header_html`),
   * so the per-test patient/order header is NOT duplicated — the shared header
   * comes from the all-report template's own header block + `header_fields`.
   *
   * Falls back to the built-in {@link buildTestBodyHtml} stub when the tenant
   * has no single-report template configured, or rendering fails, so the
   * combined report always produces a body.
   */
  private async buildReportBodyHtml(
    reportId: string,
    tenantId: string,
    branchId: string | null,
    context: GeneratePdfDto | undefined,
  ): Promise<string> {
    try {
      const templateId = await this.resolvePrintTemplateId(
        tenantId,
        branchId,
        'lab_report',
        await this.getTestReportTemplateId(reportId, tenantId),
      );
      // Pass both engine contexts; the template service picks the right one by
      // the template body's syntax (flat vs Latte). A Latte body keeps its
      // ezHealthTrack conditionals (hide-empty-sections, method-column reflow,
      // per-group sub-headers) working against the `$tests`/`$test` shape.
      return await this.pdfReportTemplateService.renderReportBodyFragment(
        templateId,
        tenantId,
        context ?? {},
        this.buildTestLatteContext(context),
      );
    } catch {
      return this.buildTestBodyHtml(context);
    }
  }

  /**
   * Reshape a report's flat {@link buildPrintContext} output into the
   * object-shaped context a Latte single-test `lab_report` template expects:
   * `tests[0]` (this report, with `rows[]` + content sections) plus the
   * root-level approver fields for the signature block. Derived entirely from
   * the already-built `context`, so it adds no queries. Mirrors the legacy
   * ezHealthTrack `pdf_body_fields` shape (`$tests`, `$test->rows`, etc.).
   *
   * The flat `context.variables` (patient/order header fields — `patient_name`,
   * `order_code`, `sample_source_label`, `order_date_time`, `order_id_barcode`,
   * `order_id_qr_code`, …) are also spread at the root, so a Latte template's
   * header can print them as bare `{patient_name}` tokens or `<img
   * src="{order_id_qr_code}">`. Latte has no `{{image:…}}` token — images must be
   * an `<img src="{…}">` against the URL-valued field.
   */
  private buildTestLatteContext(
    context: GeneratePdfDto | undefined,
  ): Record<string, unknown> {
    const v = context?.variables ?? {};
    const rows = (context?.sections?.results ?? []).map((r) => ({
      parameter_name: toText(r.parameter_name),
      method_name: toText(r.method_name ?? r.methodology),
      // `value` is the ezHealthTrack "has a result?" gate — mirror the raw
      // reading (not the styled HTML, which would never be empty/falsey).
      value: toText(r.observed1_raw ?? r.observed1),
      // `observed1`/`observed2` carry the escaped + optionally abnormal-styled
      // HTML; a Latte single-report template must print them with `|noescape`
      // (e.g. `{$row->observed1|noescape}`) to show the styling.
      observed1: toText(r.observed1),
      observed2: toText(r.observed2),
      // Real booleans (not stringified) so a Latte `{if $row->...}` branches
      // correctly — e.g. a custom flag/arrow column.
      is_observed_1_abnormal: r.is_observed_1_abnormal === true,
      is_observed_2_abnormal: r.is_observed_2_abnormal === true,
      unit: toText(r.unit),
      reference_display: toText(r.reference_display),
      group_name: toText(r.group_name),
      result_note: toText(r.result_note),
      // Per-report Overall Result rich-text HTML (`LabReportOverallResult`) —
      // without this key a Latte `{$row->overall_result}` is always empty.
      overall_result: toText(r.overall_result),
    }));
    const test = {
      test_name: toText(v.test_name),
      // The test's status (raw key and readable label) and a real boolean for a provisional copy
      // (`{if $test->is_provisional}`), like `$report->…` in the all-reports context.
      report_status: toText(v.report_status),
      report_status_label: toText(v.report_status_label),
      is_provisional: toText(v.is_provisional) !== '',
      // When this provisional copy was released (`{$test->provisional_released_at}`); empty on a final report.
      provisional_released_at: toText(v.provisional_released_at),
      supersedes_provisional_text: toText(v.supersedes_provisional_text),
      // A real boolean so `{if $test->is_lab_panel}` branches; name/code are text.
      is_lab_panel: toText(v.is_lab_panel) !== '',
      lab_panel_name: toText(v.lab_panel_name),
      lab_panel_code: toText(v.lab_panel_code),
      sample_type: toText(v.sample_type),
      sample_note: toText(v.sample_note),
      useful_for: toText(v.useful_for),
      interpretation: toText(v.interpretation),
      limitations: toText(v.limitations),
      remarks: toText(v.remarks),
      references: toText(v.references),
      rows,
    };
    return {
      // Flat header/order/patient variables as bare Latte tokens (`{patient_name}`,
      // `{order_code}`, `{order_id_qr_code}`, …). Spread first so the explicit keys
      // below always win.
      ...v,
      tests: [test],
      // Latte has no `{{image:…}}` token — a Latte template prints the signature
      // via `<img src="{report_approved_by_signature}">`.
      report_approved_by_name: toText(v.report_approved_by_name),
      report_approved_by_designation: toText(v.report_approved_by_designation),
      report_approved_by_certifications: toText(
        v.report_approved_by_certifications,
      ),
      report_approved_by_qualification: toText(
        v.report_approved_by_qualification,
      ),
      report_approved_by_registration_no: toText(
        v.report_approved_by_registration_no,
      ),
      report_approved_by_signature: toText(v.report_approved_by_signature),
    };
  }

  /**
   * Render one test's result content (the `report->body_html` a `lab_all_report`
   * template drops per iteration) from its single-report {@link buildPrintContext}
   * output: the parameter results table plus any content sections. Self-contained
   * HTML — the surrounding patient/order header comes from the template's own
   * page-header block, so this is the results only (no duplicate header). Used as
   * the FALLBACK when no single-report template resolves (see
   * {@link buildReportBodyHtml}).
   */
  private buildTestBodyHtml(ctx: GeneratePdfDto | undefined): string {
    const v = ctx?.variables ?? {};
    const results = ctx?.sections?.results ?? [];
    const testName = escapeHtml(toText(v.test_name));

    const rows = results
      .map((row) => {
        const name = escapeHtml(toText(row.parameter_name));
        const method = escapeHtml(toText(row.methodology));
        // `observed1` is already safe HTML from buildPrintContext (escaped, whitespace kept, abnormal styling): as-is.
        const value = toText(row.observed1);
        const unit = escapeHtml(toText(row.unit));
        // A reference range typed over several lines keeps its lines (see `escapeHtmlKeepLines`).
        const ref = escapeHtmlKeepLines(toText(row.reference_display));
        const methodHtml = method
          ? `<div class="rr-method">${method}</div>`
          : '';
        // Rich-text HTML from a NotesRichTextEditor (see RICH_TEXT note
        // below) — printed as-is, not escaped, or the literal tags would show.
        const overallResult = toText(row.overall_result);
        const overallResultHtml = overallResult
          ? `<tr class="rr-overall-result"><td colspan="4">${overallResult}</td></tr>`
          : '';
        return `<tr><td>${name}${methodHtml}</td><td>${value}</td><td>${unit}</td><td>${ref}</td></tr>${overallResultHtml}`;
      })
      .join('');
    const table = results.length
      ? `<table class="report-results" width="100%" cellpadding="4" cellspacing="0"><thead><tr><th align="left">Investigation</th><th align="left">Result</th><th align="left">Unit</th><th align="left">Reference</th></tr></thead><tbody>${rows}</tbody></table>`
      : '';

    const section = (label: string, value: string): string =>
      value
        ? `<div class="report-section"><b>${label}:</b> ${value}</div>`
        : '';
    // interpretation/useful_for/limitations/remarks/references are rich-text HTML
    // from a NotesRichTextEditor (LabReportService.buildPrintContext is the
    // source) — printed as-is. sample_note is a plain-text technician note,
    // so it keeps the usual escaping.
    const extras =
      section('Interpretation', toText(v.interpretation)) +
      section('Useful For', toText(v.useful_for)) +
      section('Limitations', toText(v.limitations)) +
      section('Remarks', toText(v.remarks)) +
      section('References', toText(v.references)) +
      section('Note', escapeHtml(toText(v.sample_note)));

    return `<div class="report-test"><div class="report-test-title"><b>${testName}</b></div>${table}${extras}</div>`;
  }

  /**
   * Print All (order-console's "Lab All Report" action, PDF templates
   * integration checklist item 3). Generates each of the order's reports as
   * its OWN complete, independent single-report PDF (via {@link print} —
   * same code path, same `lab_report` template resolution, as a normal
   * single print) and merges those PDFs into one file with `pdf-lib`.
   *
   * Chosen over rendering one shared template across every report's flattened
   * results (the previous approach): `TemplateRenderService.interpolateSections`
   * only expands ONE level of `{{#each}}` — it has no per-row nested-loop
   * support — so a single template could never give each test its own
   * header/title/content-sections, only one shared table for the whole
   * order. Merging N already-correct single-report PDFs sidesteps that
   * limitation entirely, and reuses `print()`'s per-report template
   * resolution as-is: each report resolves its own template independently via
   * the centralized {@link resolvePrintTemplateId} (per-test mapping →
   * Configuration default → first active), exactly as a standalone print does.
   * @param templateId when given, forces EVERY report in this merge to use
   * this one specific template, skipping each report's own resolution —
   * an explicit override, not the default per-report behavior.
   * @param orderItemIds when given (non-empty), restricts the consolidated
   * PDF to only these order items' reports instead of every report on the
   * order — used by the Order Overview modal's multi-select bulk actions.
   * @throws OrderReportsNotFoundException if the order (or the selected
   * items) has no lab reports (wrong id, or no item has reached ACCEPTED yet)
   * @throws NoActivePrintTemplateException if a report's tenant has no
   * active `lab_report` template (and no override `templateId` was given)
   */
  async printAllForOrder(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    templateId?: string,
    orderItemIds?: string[],
    scope?: WorklistBranchScope,
    publishedOnly = false,
    /** The staff member printing: reports of departments they are not assigned to are left out. */
    viewerPersonId?: string,
  ): Promise<Buffer> {
    const activeBranchId = this.requireBranch(branchId);
    // B2B Referral Panel isolation: a panel prints only its own orders' reports.
    await this.assertOrderInActivePanel(tenantId, orderId);
    const departmentIds = viewerPersonId
      ? await this.userDepartmentScope.resolveDepartmentIds(
          tenantId,
          viewerPersonId,
        )
      : [];
    // Referral Panel Settings — Restrict Report Access (Credit Limit/Days).
    await this.referralCredit.assertReportAccessAllowedByOrderId(
      tenantId,
      orderId,
    );
    await this.assertOrderNotCancelledForPrint(tenantId, orderId);

    // If the caller picked a `lab_all_report` (or the patient-facing
    // `patient_lab_all_report`) template, render the whole order as ONE
    // continuous Latte document (per-test iteration + page headers/breaks
    // handled inside the template) instead of merging N single-report PDFs.
    // Both types share the exact same all-reports context + Latte renderer.
    if (templateId) {
      const type = await this.pdfReportTemplateService.getType(
        templateId,
        tenantId,
      );
      if (type === 'lab_all_report' || type === 'patient_lab_all_report') {
        const { latteContext, flatContext } = await this.buildAllReportsContext(
          orderId,
          tenantId,
          branchId,
          orderItemIds,
          scope,
          publishedOnly,
          departmentIds,
        );
        // `generateLattePdf` picks the engine by the template body's syntax: a
        // Latte all-report template (`{foreach $report_tests->tests}`) uses
        // `latteContext`; a flat one (`{{#each reports}}`/`{tag}`) falls back to
        // the flat renderer with `flatContext`.
        return this.pdfReportTemplateService.generateLattePdf(
          templateId,
          tenantId,
          latteContext,
          flatContext,
        );
      }
    }

    // The order-owner branch prints every report on the order (any branch);
    // every other branch prints the reports in the branches it may reach.
    const allBranches = await this.canPrintWholeOrder(
      orderId,
      tenantId,
      activeBranchId,
    );
    const reportWhere: Prisma.LabReportWhereInput = {
      tenantId,
      deletedAt: null,
      // A test removed from the order has a kept-but-frozen report: it never prints.
      orderItem: { orderId, deletedAt: null },
      ...(orderItemIds && orderItemIds.length > 0
        ? { orderItemId: { in: orderItemIds } }
        : {}),
      // Public patient access prints PUBLISHED reports only — an APPROVED but
      // not-yet-released report must never surface on the public page.
      ...(publishedOnly ? { status: LabReportStatus.PUBLISHED } : {}),
    };
    if (!allBranches) {
      this.applyBranchScope(
        reportWhere,
        scope ?? { rules: [{ branchId: activeBranchId, statuses: 'ALL' }] },
      );
    }
    // B2B Referral Panel: only finished reports are printed; others are left out.
    applyB2bPrintableReportScope(reportWhere, getReferralPanelId());
    const reportRows = await this.prisma.labReport.findMany({
      where:
        departmentIds.length > 0
          ? { AND: [reportWhere, reportDepartmentWhere(departmentIds)] }
          : reportWhere,
      select: { id: true, branchId: true },
      orderBy: { createdAt: 'asc' },
    });
    if (reportRows.length === 0) {
      throw getReferralPanelId()
        ? new LabReportPrintNotApprovedForPanelException(orderId)
        : new OrderReportsNotFoundException(orderId);
    }

    // A report this caller cannot read is skipped, not allowed to fail the whole
    // document; unfinished ones print as "Result pending". The Notes-print
    // switches are read once per branch for the whole document.
    const notesSwitches: NotesSwitchCache = new Map();
    const rendered = await Promise.all(
      reportRows.map(async (r) => {
        try {
          return await this.print(
            r.id,
            tenantId,
            r.branchId ?? branchId,
            templateId,
            'lab_report',
            allBranches,
            true,
            notesSwitches,
          );
        } catch (e) {
          if (e instanceof LabReportNotFoundException) return null;
          throw e;
        }
      }),
    );
    const pdfBuffers = rendered.filter((b): b is Buffer => b !== null);
    if (pdfBuffers.length === 0) {
      throw new OrderReportsNotFoundException(orderId);
    }

    const merged = await PDFDocument.create();
    for (const buf of pdfBuffers) {
      const src = await PDFDocument.load(buf);
      const pages = await merged.copyPages(src, src.getPageIndices());
      for (const page of pages) merged.addPage(page);
    }
    return Buffer.from(await merged.save());
  }

  /**
   * "Share and Inform" (Order Console): send the order's lab report to the
   * patient over one channel (Email / SMS / WhatsApp), using the tenant's
   * ACTIVATED `console_lab_report_as_attachment` template — no template picker.
   * Email/WhatsApp carry the rendered `lab_all_report` PDF as an attachment; SMS
   * is text-only. Delegates delivery to the communication queue/worker.
   *
   * @param orderId the order whose report is shared
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT) — required for report rendering
   * @param dto the chosen channel + optional recipient override
   * @param actorId the sending user (audit trail)
   * @returns the queued communication log row(s)
   * @throws ShareTemplateNotActivatedException if no activated template for the channel
   * @throws ShareRecipientMissingException if no address/number for the channel
   */
  async shareOrderReport(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareOrderReportDto,
    actorId: string,
    scope?: WorklistBranchScope,
  ) {
    const ctx = await this.loadOrderForShare(
      orderId,
      tenantId,
      branchId,
      scope,
    );
    // Referral Panel Settings credit gate — sharing releases the report, so block
    // it over ANY channel (incl. IAM) when a linked Cash/Postpaid referral has
    // reached its Credit Limit / Credit Allowed Days, mirroring print/print-all.
    await this.referralCredit.assertReportAccessAllowedByOrderId(
      tenantId,
      orderId,
    );
    const getPdf = this.makeSharePdfProvider(orderId, tenantId, branchId);

    if (dto.channel === MessagingChannel.IAM) {
      // Single-channel in-app share — no communication_logs row is created
      // (IAM lives in the notifications table), so return an empty log array.
      await this.dispatchIamShare(ctx, tenantId, branchId, actorId);
      return [];
    }
    // Referral Panel Settings — deliverable report shares go to the patient, so
    // honor Send Reports to Patient. IAM (staff) above is unaffected.
    const policy = await this.referralCredit.resolveOrderCommunicationPolicy(
      tenantId,
      orderId,
    );
    if (!policy.reportToPatient) {
      throw new CommunicationRecipientNotAllowedException('report', 'patient');
    }
    return this.dispatchDeliverableShare(
      ctx,
      tenantId,
      branchId,
      dto.channel,
      dto.toAddress,
      actorId,
      getPdf,
    );
  }

  /**
   * "Share All" (Order Console): send the order's lab report to the patient
   * over EVERY channel the tenant has activated a
   * `console_lab_report_as_attachment` template for — Email, SMS, WhatsApp and
   * the in-app message (IAM) — in one request. Each channel is attempted
   * independently and never aborts the others: a channel with no activated
   * template (or no recipient on file) is reported `SKIPPED`, a genuine error
   * is `FAILED`, and a successfully queued/created one is `QUEUED`. The
   * report PDF is rendered at most once and reused across Email/WhatsApp.
   *
   * @param orderId the order whose report is shared
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @param dto optional per-channel recipient overrides
   * @param actorId the sending user (audit trail + IAM sender)
   * @returns a per-channel result summary
   * @throws OrderReportsNotFoundException if the order isn't in the tenant
   */
  async shareAllForOrder(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    dto: ShareAllOrderReportDto,
    actorId: string,
    scope?: WorklistBranchScope,
  ): Promise<ShareAllResult> {
    const ctx = await this.loadOrderForShare(
      orderId,
      tenantId,
      branchId,
      scope,
    );
    // Referral Panel Settings credit gate — sharing releases the report, so block
    // every channel when a linked Cash/Postpaid referral has reached its Credit
    // Limit / Credit Allowed Days, mirroring print/print-all and single-share.
    await this.referralCredit.assertReportAccessAllowedByOrderId(
      tenantId,
      orderId,
    );
    const getPdf = this.makeSharePdfProvider(orderId, tenantId, branchId);

    const overrideFor = (channel: MessagingChannel): string | undefined =>
      channel === MessagingChannel.EMAIL
        ? dto.email
        : channel === MessagingChannel.SMS
          ? dto.sms
          : channel === MessagingChannel.WHATSAPP
            ? dto.whatsapp
            : undefined;

    const results: ShareChannelResult[] = [];

    // Referral Panel Settings — the deliverable channels (Email/SMS/WhatsApp)
    // send the report to the patient, so honor Send Reports to Patient. When
    // disabled they are reported SKIPPED; the in-app (IAM) staff notification
    // below still fires.
    const policy = await this.referralCredit.resolveOrderCommunicationPolicy(
      tenantId,
      orderId,
    );

    for (const channel of [
      MessagingChannel.EMAIL,
      MessagingChannel.SMS,
      MessagingChannel.WHATSAPP,
    ]) {
      if (!policy.reportToPatient) {
        results.push({
          channel,
          status: 'SKIPPED',
          reason:
            'Sending reports to the patient is disabled in Referral Panel Settings',
        });
        continue;
      }
      try {
        const logs = await this.dispatchDeliverableShare(
          ctx,
          tenantId,
          branchId,
          channel,
          overrideFor(channel),
          actorId,
          getPdf,
        );
        results.push({ channel, status: 'QUEUED', logId: logs[0]?.id });
      } catch (err) {
        results.push(this.shareService.classifyError(channel, err));
      }
    }

    // In-app message (IAM) — targets the staff sender + order creator in-app.
    try {
      const notificationId = await this.dispatchIamShare(
        ctx,
        tenantId,
        branchId,
        actorId,
      );
      results.push({
        channel: MessagingChannel.IAM,
        status: 'QUEUED',
        logId: notificationId,
      });
    } catch (err) {
      results.push(this.shareService.classifyError(MessagingChannel.IAM, err));
    }

    return { orderId: ctx.order.id, results };
  }

  /** Order + patient contact for a share, or throws if the order isn't found. */
  /**
   * Order-level share routes: the caller's branch must own the order, or hold
   * (or have sent out) one of its reports, the same reach print-all has.
   * Refused as "not found", so another branch learns nothing about the order.
   */
  private async assertOrderReachableForShare(
    tenantId: string,
    order: { id: string; branchId: string | null },
    branchId: string | null,
    scope?: WorklistBranchScope,
  ): Promise<void> {
    const activeBranchId = this.requireBranch(branchId);
    if (order.branchId === activeBranchId) return;
    const where: Prisma.LabReportWhereInput = {
      tenantId,
      deletedAt: null,
      orderItem: { orderId: order.id, deletedAt: null },
    };
    this.applyBranchScope(
      where,
      scope ?? { rules: [{ branchId: activeBranchId, statuses: 'ALL' }] },
    );
    const reachable = await this.prisma.labReport.findFirst({
      where,
      select: { id: true },
    });
    if (!reachable) throw new OrderReportsNotFoundException(order.id);
  }

  private async loadOrderForShare(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    scope?: WorklistBranchScope,
  ) {
    // B2B Referral Panel isolation: a panel shares only its own orders' reports.
    await this.assertOrderInActivePanel(tenantId, orderId);
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: {
        id: true,
        orderCode: true,
        branchId: true,
        createdBy: true,
        patient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            mobile: true,
            whatsappNumber: true,
          },
        },
      },
    });
    if (!order) {
      throw new OrderReportsNotFoundException(orderId);
    }
    await this.assertOrderReachableForShare(tenantId, order, branchId, scope);
    const patient = order.patient;
    const patientName = [patient?.firstName, patient?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    // Template tags ({pfn}/{order_number}/{user_name}/{date}/{time}/
    // {web_title}…) are the GLOBAL catalogue, resolved by ShareService from the
    // order (`shareTagContext`).
    return { order, patient, patientName };
  }

  /**
   * A memoized base64 render of the order's consolidated lab-report PDF: the
   * first call renders (via `printAllForOrder`), subsequent calls return the
   * cache — so a "Share All" over both Email and WhatsApp renders once, not
   * twice. Only invoked for channels that carry the attachment.
   */
  private makeSharePdfProvider(
    orderId: string,
    tenantId: string,
    branchId: string | null,
  ): () => Promise<string> {
    let cache: string | null = null;
    return async (): Promise<string> => {
      if (cache === null) {
        const pdf = await this.printAllForOrder(orderId, tenantId, branchId);
        cache = pdf.toString('base64');
      }
      return cache;
    };
  }

  /**
   * The patient `ShareRecipient` for a lab-report share's deliverable channels —
   * Email → `email`, WhatsApp → `whatsappNumber` (falling back to `mobile`),
   * SMS → `mobile`.
   */
  private shareRecipient(
    ctx: Awaited<ReturnType<LabReportService['loadOrderForShare']>>,
  ): ShareRecipient {
    const { patient, patientName } = ctx;
    return {
      recipientId: patient?.id ?? null,
      recipientName: patientName || null,
      type: RecipientType.PATIENT,
      email: patient?.email ?? null,
      sms: patient?.mobile ?? null,
      whatsapp: patient?.whatsappNumber ?? patient?.mobile ?? null,
    };
  }

  /**
   * What a lab-report share is about — the order. Every template tag
   * (`pfn`/`order_number`/`user_name`/`date`/`time`/`web_title`, …) is resolved
   * from it by the GLOBAL tag catalogue (`NotificationTagsService`), so the
   * WhatsApp `send_report_as_attachment` params and the Email/SMS/IAM bodies all
   * read the same values as every other notification.
   */
  private shareTagContext(
    ctx: Awaited<ReturnType<LabReportService['loadOrderForShare']>>,
  ): ShareTagContext {
    return { orderId: ctx.order.id };
  }

  /**
   * Resolve + enqueue a single deliverable-channel (Email/SMS/WhatsApp) share of
   * the order's report to the patient — delegates to the reusable `ShareService`
   * with the patient recipient + the rendered lab-report PDF. Email/WhatsApp carry
   * the PDF (from `getPdf`); SMS is text-only.
   */
  private dispatchDeliverableShare(
    ctx: Awaited<ReturnType<LabReportService['loadOrderForShare']>>,
    tenantId: string,
    branchId: string | null,
    channel: MessagingChannel,
    toAddressOverride: string | undefined,
    actorId: string,
    getPdf: () => Promise<string>,
  ) {
    return this.shareService.dispatchDeliverable(
      tenantId,
      branchId,
      LabReportService.SHARE_FEATURE,
      channel,
      this.shareRecipient(ctx),
      toAddressOverride,
      actorId,
      getPdf,
      {},
      `lab-report-${ctx.order.orderCode ?? ctx.order.id}.pdf`,
      this.shareTagContext(ctx),
    );
  }

  /**
   * Raise the in-app (IAM) confirmation for a shared report — delegates to
   * `ShareService`. Recipients are the **staff sender** and the **order's
   * creator** (deduped), addressed as `STAFF` so the alert lands in their
   * notification bell. The patient is intentionally NOT targeted: patients don't
   * log into the business app (they still get the report over Email/SMS/WhatsApp).
   */
  private dispatchIamShare(
    ctx: Awaited<ReturnType<LabReportService['loadOrderForShare']>>,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ): Promise<string> {
    const recipientIds = [
      ...new Set(
        [actorId, ctx.order.createdBy].filter((id): id is string => !!id),
      ),
    ];
    return this.shareService.dispatchIam(
      tenantId,
      branchId,
      LabReportService.SHARE_FEATURE,
      recipientIds.map((id) => ({ entityId: id, entityType: 'STAFF' })),
      actorId,
      {},
      {
        verb: LAB_REPORT_SHARED_IAM_VERB,
        subject: 'Lab report shared',
        actorEntityType: 'STAFF',
      },
      this.shareTagContext(ctx),
    );
  }

  /**
   * Preload for the Share and Inform popup: the patient's contacts + which
   * channels the tenant has ACTIVATED a `console_lab_report_as_attachment`
   * template for (so the UI auto-fills recipients and enables only the usable
   * channels — no template picker). One call drives the whole popup.
   *
   * @param orderId the order being shared
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT)
   * @returns order code, patient name, and a per-channel {activated, toAddress}
   * @throws OrderReportsNotFoundException if the order isn't in the tenant
   */
  async getShareInfo(
    orderId: string,
    tenantId: string,
    branchId: string | null,
    scope?: WorklistBranchScope,
  ): Promise<ShareInfo> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      select: {
        id: true,
        orderCode: true,
        branchId: true,
        patient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            mobile: true,
            whatsappNumber: true,
          },
        },
      },
    });
    if (!order) {
      throw new OrderReportsNotFoundException(orderId);
    }
    await this.assertOrderReachableForShare(tenantId, order, branchId, scope);
    const p = order.patient;
    const patientName = [p?.firstName, p?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim();
    const contactFor = (channel: MessagingChannel): string | null =>
      channel === MessagingChannel.EMAIL
        ? (p?.email ?? null)
        : channel === MessagingChannel.WHATSAPP
          ? (p?.whatsappNumber ?? p?.mobile ?? null)
          : channel === MessagingChannel.SMS
            ? (p?.mobile ?? null)
            : null; // IAM (in-app) has no external address

    const channels = await this.shareService.getChannelInfo(
      tenantId,
      branchId,
      LabReportService.SHARE_FEATURE,
      [
        MessagingChannel.EMAIL,
        MessagingChannel.SMS,
        MessagingChannel.WHATSAPP,
        MessagingChannel.IAM,
      ],
      contactFor,
    );
    // Tests whose results are not signed off yet print as "Result pending" — count
    // them over the whole order (every branch), so the sender can be warned. A test
    // removed from the order is not counted (its frozen report never prints).
    const [totalReportCount, readyReportCount] = await Promise.all([
      this.prisma.labReport.count({
        where: {
          tenantId,
          deletedAt: null,
          orderItem: { orderId, deletedAt: null },
        },
      }),
      this.prisma.labReport.count({
        where: {
          tenantId,
          deletedAt: null,
          orderItem: { orderId, deletedAt: null },
          status: { in: [...PRINTABLE_REPORT_STATUSES] },
        },
      }),
    ]);
    return {
      orderId: order.id,
      orderCode: order.orderCode,
      patientName,
      patientId: p?.id ?? null,
      channels,
      pendingReportCount: totalReportCount - readyReportCount,
      totalReportCount,
    };
  }

  // ── Save / Submit ──────────────────────────────────────────────────────────

  async save(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('save', report.status);

    // Bug fix: originally left unguarded (Submit alone was guarded), on the
    // assumption an empty Save was a legitimate "save partial progress"
    // action. Re-checked LABORATORY.docx directly: §2.2's own transition
    // matrix names the trigger "Technician enters results -> Save", and
    // §4.6/the Saved status definition both tie Save to having "entered/
    // edited results" — an empty grid was never actually meant to reach
    // Saved either. Same "at least one real value" threshold as Submit
    // (not "every parameter filled in") — still allows genuine partial
    // progress across multiple Save clicks on a multi-parameter test.
    await this.requireAtLeastOneResultValue(id, tenantId);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      await this.assertTransitionUnderLock(tx, id, 'save');
      // A calculated value emptied by Clear Results comes back on this Save while
      // its inputs are filled. A value typed over the formula is kept.
      if (report.labTestId) {
        await recomputeAfterMachineValues(tx, {
          labReportId: id,
          tenantId,
          labTestId: report.labTestId,
          adapterId: actorId,
          sentParamIds: new Set<string>(),
          now: new Date(),
        });
      }
      const updated = await tx.labReport.update({
        where: { id },
        data: {
          status: LabReportStatus.SAVED,
          savedAt: new Date(),
          savedBy: actorId,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.SAVED,
        'save',
        actorId,
      );
      return updated;
    });
  }

  async submit(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('submit', report.status);

    // Bug fix: upsertResultValues allows every field to be blank, and
    // nothing previously stopped a fully-empty result from being submitted
    // for validation. Submit means "this is ready" — require at least one
    // real value (same helper/threshold `save()` now also uses).
    await this.requireAtLeastOneResultValue(id, tenantId);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      await this.assertTransitionUnderLock(tx, id, 'submit');
      // A tick that matches no group any more would let a group the technician hid print again: refuse while they can fix it.
      await this.assertNoStaleGroupSelection(tx, tenantId, id);
      const updated = await tx.labReport.update({
        where: { id },
        data: {
          status: LabReportStatus.VALIDATION_PENDING,
          submittedAt: new Date(),
          submittedBy: actorId,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.VALIDATION_PENDING,
        'submit',
        actorId,
      );
      return updated;
    });
  }

  // ── Validate / Edit / Reject / Resubmit ────────────────────────────────────

  async validate(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    notes?: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('validate', report.status);

    // SRS §5.4/§5.5: a result finished after today's reporting cutoff
    // (reportingTimeTo - approvalDurationMax) defers to the next Reporting
    // session — stamped here (not blocked), enforced later by approve().
    const deferral = await this.tatService.resolveReportingDeferral(
      id,
      tenantId,
      activeBranchId,
    );

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // The status was read before the lock: look again, so two validates (or a validate racing an
      // Edit Report) cannot both freeze and finish the same report.
      const locked = await tx.labReport.findUnique({
        where: { id },
        select: { status: true, rerunRequiredAt: true },
      });
      if (locked) this.assertTransition('validate', locked.status);
      if (locked?.rerunRequiredAt)
        throw new LabReportRerunRequiredException(id);
      // The print is frozen below with today's group names: a tick that matches none of them would print its group.
      await this.assertNoStaleGroupSelection(tx, tenantId, id);
      // The report becomes printable here, so this is the moment its print is frozen: the same
      // transaction as the status change, so there is never a printable report without its snapshot.
      await this.freezeReport(
        tx,
        tenantId,
        id,
        LabReportFreezeSource.VALIDATE,
        'refresh',
      );
      const updated = await tx.labReport.update({
        where: { id },
        data: {
          status: LabReportStatus.RESULT_DONE,
          validatedAt: new Date(),
          validatedBy: actorId,
          reportingDeferredUntil: deferral.deferredUntil,
        },
      });
      if (notes) {
        await tx.labReportNote.create({
          data: {
            tenantId,
            labReportId: id,
            category: 'TECH',
            body: notes,
            createdBy: actorId,
          },
        });
      }
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.RESULT_DONE,
        'validate',
        actorId,
        notes,
      );
      return updated;
    });
  }

  // ── Provisional Report (CR-04) ─────────────────────────────────────────────

  /**
   * Release a Provisional Report ("Provisionally Approve", CR-04 v4.0): an early, clearly marked copy
   * of the result, while other parts of the test are still awaited. Allowed from Result Done only: the
   * report is always Validated first (the earlier release from Validation Pending was removed on
   * 2026-12-16). Each release is an immutable numbered version ({@link ReleaseProvisionalDto}); a new
   * release replaces the previous one as the current copy but keeps it in the history.
   *
   * Everything happens in one transaction under the report's row lock: the print is frozen, the
   * version is stored, the status becomes Provisional. The version copies resolved text and
   * values (see `provisional-version.util.ts`), never ids into master data.
   *
   * @param actorId the person releasing it (permission "Release provisional report")
   * @param assertStatusAccess throws when the caller lacks the access permission of the status the report is in
   * @throws ProvisionalReportNotAllowedException when the test's switch is off
   * @throws InvalidLabReportTransitionException from any other status
   * @throws ProvisionalReleaseConflictException when the report changed during the release
   */
  async releaseProvisional(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: ReleaseProvisionalDto,
    assertStatusAccess: (status: LabReportStatus) => Promise<void>,
  ) {
    this.assertStaffOnly(id);
    const note = (dto.note ?? '').trim();
    if (!note) {
      throw new LabReportNotesRequiredException('release a provisional report');
    }
    const nextUpdateText = (dto.nextUpdateText ?? '').trim() || null;
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('provisional', report.status);
    // The caller also needs the access permission of the status the report is in (Result Done).
    await assertStatusAccess(report.status);
    await this.assertProvisionalAllowed(report, tenantId);

    // The released copy is what the report prints right now: build it from the live rules before the
    // transaction (the freeze below applies the very same rules). The row lock then re-checks that the
    // report did not change in between.
    const context = await this.buildPrintContext(
      id,
      tenantId,
      activeBranchId,
      false,
      { workingCopy: true },
    );
    const printedRows = context.sections?.results ?? [];
    const missing = missingInPrintedGroups(
      await this.missingResultParameters(report, tenantId),
      printedRows,
    );
    const rows = markAwaitedResults(printedRows, missing);
    const snapshot = buildVersionSnapshot(context.variables, rows);
    const templateId = await this.getTestReportTemplateId(id, tenantId);
    const releasedByName = await this.personDisplayName(actorId);
    const notePrintChoice = await this.freezeNotePrintChoice(tenantId, report);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      const locked = await tx.labReport.findUnique({
        where: { id },
        select: {
          status: true,
          savedAt: true,
          submittedAt: true,
          lastReleasedVersionId: true,
          provisionalCount: true,
          firstProvisionalAt: true,
          rerunRequiredAt: true,
        },
      });
      if (!locked) throw new LabReportNotFoundException(id);
      this.assertTransition('provisional', locked.status);
      if (locked.rerunRequiredAt) throw new LabReportRerunRequiredException(id);
      // Same status and same last save / submit as when the copy was built, or the copy may be stale.
      if (
        locked.status !== report.status ||
        locked.savedAt?.getTime() !== report.savedAt?.getTime() ||
        locked.submittedAt?.getTime() !== report.submittedAt?.getTime()
      ) {
        throw new ProvisionalReleaseConflictException(id);
      }

      const now = new Date();
      // Releasing from Result Done keeps what the earlier Validate froze: re-freezing would replace it with
      // today's Master Data (D3b).
      await this.freezeReport(
        tx,
        tenantId,
        id,
        LabReportFreezeSource.RELEASE_PROVISIONAL,
        'keep',
      );
      const versionNo = locked.provisionalCount + 1;
      const version = await tx.labReportVersion.create({
        data: {
          tenantId,
          branchId: report.branchId,
          labReportId: id,
          versionNo,
          note,
          nextUpdateText,
          releasedById: actorId,
          releasedByName,
          releasedAt: now,
          templateId,
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
        },
      });
      if (locked.lastReleasedVersionId) {
        // The earlier copy stays in the history, marked as replaced by this one.
        await tx.labReportVersion.update({
          where: { id: locked.lastReleasedVersionId },
          data: {
            endState: LabReportVersionEndState.REPLACED,
            endedAt: now,
            endedById: actorId,
          },
        });
      }
      const updated = await tx.labReport.update({
        where: { id },
        data: {
          status: LabReportStatus.PROVISIONAL,
          lastReleasedVersionId: version.id,
          provisionalCount: versionNo,
          firstProvisionalAt: locked.firstProvisionalAt ?? now,
          ...notePrintChoice,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        LabReportStatus.RESULT_DONE,
        LabReportStatus.PROVISIONAL,
        'release_provisional',
        actorId,
        note,
      );
      return { ...updated, version: { id: version.id, versionNo } };
    });
  }

  /**
   * "Update Results" (CR-04 v4.0): correct a Provisionally Approved report in place. The values, their Default / Highlight /
   * Not Highlight choice, the parameter Notes and the Overall Results are saved; the status and the version number stay, no
   * new version is made, and the released copy that Registration, B2B and the Order Console print is replaced by the corrected
   * one at once. There is no Submit or Validate step.
   *
   * What the report said before is kept ONLY in the Audit Trail: one `PROVISIONAL_VERSION_UPDATED` line per corrected
   * parameter (old value, new value, who, when). The version row remembers the last correction (`correctedAt`, `correctedBy*`).
   *
   * All the writes (values, calculated values, Notes, Overall Results, audit lines, the new frozen look of what changed) are one
   * transaction under the report's row lock. The released copy is then rebuilt from the saved report and swapped in under the
   * lock again; if the report changed in between it is rebuilt, and if it cannot be settled the caller gets a 409 and presses
   * Update again (the values are already saved, so the second press only replaces the copy).
   *
   * @param actorId the person correcting it (permission "Release provisional report")
   * @param options.canChangeAbnormalStyle whether the caller may pick any Highlight style
   * @param assertStatusAccess throws when the caller lacks the access permission of the Provisionally Approved tab
   * @throws LabReportUpdateResultsNotAllowedException when the report is not Provisionally Approved
   * @throws ProvisionalUpdateConflictException when the report changed while the copy was replaced
   */
  async updateProvisionalResults(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: UpdateProvisionalResultsDto,
    options: { canChangeAbnormalStyle: boolean },
    assertStatusAccess: (status: LabReportStatus) => Promise<void>,
  ) {
    this.assertStaffOnly(id);
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    if (
      report.status !== LabReportStatus.PROVISIONAL ||
      !report.lastReleasedVersionId
    ) {
      throw new LabReportUpdateResultsNotAllowedException(id, report.status);
    }
    await assertStatusAccess(report.status);
    // Only what changed is sent, so the value list may be empty when a note, an Overall Result or a tick is what was corrected.
    if (
      dto.values.length === 0 &&
      !carriesGroupTicks(dto) &&
      (dto.parameterNotes ?? []).length === 0 &&
      (dto.overallResults ?? []).length === 0
    ) {
      throw new LabReportNothingToChangeException(id);
    }
    const version = await this.prisma.labReportVersion.findFirst({
      where: {
        id: report.lastReleasedVersionId,
        tenantId,
        labReportId: id,
        deletedAt: null,
      },
      select: { id: true, versionNo: true },
    });
    if (!version) throw new ProvisionalUpdateConflictException(id);

    // A Note or Overall Result may only be set for a parameter of this report's own test.
    const textParamIds = [
      ...new Set([
        ...(dto.parameterNotes ?? []).map((n) => n.resultParamId),
        ...(dto.overallResults ?? []).map((o) => o.resultParamId),
      ]),
    ];
    if (textParamIds.length > 0) {
      const orderItem = await this.prisma.orderItem.findUnique({
        where: { id: report.orderItemId },
        select: { branchLabPanelId: true },
      });
      const params = await this.getResultParams(
        report.labTestId,
        orderItem?.branchLabPanelId ?? null,
      );
      const valid = new Set(params.map((p) => p.id));
      for (const paramId of textParamIds) {
        if (!valid.has(paramId)) {
          throw new ValidationException(
            `resultParamId does not belong to this report's test`,
            { resultParamId: paramId },
          );
        }
      }
    }
    const settings = await this.technicianSettingsService.getForBranch(
      tenantId,
      activeBranchId,
    );
    const overallEditable = settings.isOverallResultEditable;

    await this.upsertResultValues(id, tenantId, branchId, dto, actorId, {
      canChangeAbnormalStyle: options.canChangeAbnormalStyle,
      provisionalCorrection: {
        versionNo: version.versionNo,
        inTransaction: async (tx, nameOf) => {
          const lines: string[] = [];
          const same = (a: string | null | undefined, b: string) =>
            (a ?? '').trim() === b.trim();
          for (const item of dto.parameterNotes ?? []) {
            const existing = await tx.labReportParameterNote.findFirst({
              where: {
                labReportId: id,
                tenantId,
                resultParamId: item.resultParamId,
                deletedAt: null,
              },
              select: { content: true },
            });
            if (existing && same(existing.content, item.content)) continue;
            await tx.labReportParameterNote.upsert({
              where: {
                labReportId_resultParamId: {
                  labReportId: id,
                  resultParamId: item.resultParamId,
                },
              },
              create: {
                tenantId,
                labReportId: id,
                resultParamId: item.resultParamId,
                content: item.content,
              },
              update: { content: item.content, deletedAt: null },
            });
            lines.push(
              describeTextCorrection(
                'Note',
                nameOf(item.resultParamId),
                version.versionNo,
                existing?.content,
                item.content,
              ),
            );
          }
          if (overallEditable) {
            for (const item of dto.overallResults ?? []) {
              const existing = await tx.labReportOverallResult.findFirst({
                where: {
                  labReportId: id,
                  tenantId,
                  resultParamId: item.resultParamId,
                  deletedAt: null,
                },
                select: { content: true },
              });
              if (existing && same(existing.content, item.content)) continue;
              await tx.labReportOverallResult.upsert({
                where: {
                  labReportId_resultParamId: {
                    labReportId: id,
                    resultParamId: item.resultParamId,
                  },
                },
                create: {
                  tenantId,
                  labReportId: id,
                  resultParamId: item.resultParamId,
                  templateId: null,
                  content: item.content,
                },
                // The template the text started from stays as it was; `deletedAt: null` revives a repeat-cleared row.
                update: { content: item.content, deletedAt: null },
              });
              lines.push(
                describeTextCorrection(
                  'Overall Result',
                  nameOf(item.resultParamId),
                  version.versionNo,
                  existing?.content,
                  item.content,
                ),
              );
            }
          }
          return lines;
        },
      },
    });

    await this.replaceProvisionalCopy(
      id,
      tenantId,
      activeBranchId,
      actorId,
      version.id,
    );
    return this.findByIdForApi(id, tenantId, activeBranchId);
  }

  /**
   * Rebuild the CURRENT released copy from the report as it is saved now and swap it in, in place ("Update Results").
   * The copy is built from the live report outside the transaction (the print builder reads through the shared client);
   * under the row lock the report must still be Provisionally Approved with the same current version, and nothing it prints
   * may have been written since the copy was built (`workingCopyStamp`), or the copy is built again (three tries, then 409).
   */
  private async replaceProvisionalCopy(
    id: string,
    tenantId: string,
    branchId: string,
    actorId: string,
    versionId: string,
  ): Promise<void> {
    const report = await this.requireReport(id, tenantId, branchId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const stampBefore = await this.workingCopyStamp(
        this.prisma,
        tenantId,
        id,
      );
      const context = await this.buildPrintContext(
        id,
        tenantId,
        branchId,
        false,
        { workingCopy: true },
      );
      const printedRows = context.sections?.results ?? [];
      const missing = missingInPrintedGroups(
        await this.missingResultParameters(report, tenantId),
        printedRows,
      );
      const rows = markAwaitedResults(printedRows, missing);
      const snapshot = buildVersionSnapshot(context.variables, rows);
      const correctedByName = await this.personDisplayName(actorId);
      const swapped = await this.prisma.withTenant(tenantId, async (tx) => {
        await this.lockReportForWrite(tx, tenantId, id);
        const locked = await tx.labReport.findUnique({
          where: { id },
          select: { status: true, lastReleasedVersionId: true },
        });
        if (
          !locked ||
          locked.status !== LabReportStatus.PROVISIONAL ||
          locked.lastReleasedVersionId !== versionId
        ) {
          throw new ProvisionalUpdateConflictException(id);
        }
        if ((await this.workingCopyStamp(tx, tenantId, id)) !== stampBefore) {
          return false;
        }
        await tx.labReportVersion.update({
          where: { id: versionId },
          data: {
            snapshot: snapshot as unknown as Prisma.InputJsonValue,
            correctedAt: new Date(),
            correctedById: actorId,
            correctedByName,
          },
        });
        return true;
      });
      if (swapped) return;
    }
    throw new ProvisionalUpdateConflictException(id);
  }

  /**
   * A fingerprint of everything a report's printed copy is built from that a technician can write: the values, the Overall
   * Results and the parameter Notes (how many rows, deleted ones included, and the newest change). Two equal stamps mean
   * nothing was written between them. Works on the client or on a transaction.
   */
  private async workingCopyStamp(
    db: Pick<
      Prisma.TransactionClient,
      | 'labReportResultValue'
      | 'labReportOverallResult'
      | 'labReportParameterNote'
    >,
    tenantId: string,
    reportId: string,
  ): Promise<string> {
    const where = { labReportId: reportId, tenantId };
    const [values, overall, notes] = await Promise.all([
      db.labReportResultValue.aggregate({
        where,
        _count: true,
        _max: { updatedAt: true },
      }),
      db.labReportOverallResult.aggregate({
        where,
        _count: true,
        _max: { updatedAt: true },
      }),
      db.labReportParameterNote.aggregate({
        where,
        _count: true,
        _max: { updatedAt: true },
      }),
    ]);
    return [values, overall, notes]
      .map((a) => `${a._count}:${a._max.updatedAt?.getTime() ?? 0}`)
      .join('|');
  }

  /**
   * Releasing a Provisional Report, its version history and its reprint are lab-side actions: a B2B
   * Referring Panel session (which reaches every `/lab-reports` path) is refused here, whatever
   * permissions it holds. B2B only ever prints the last released copy, through the normal print.
   * @throws ReferralPanelAccessDeniedException in a B2B session
   */
  private assertStaffOnly(reportId: string): void {
    if (getReferralPanelId()) {
      throw new ReferralPanelAccessDeniedException(
        'lab-report-provisional',
        reportId,
      );
    }
  }

  /**
   * Whether the report's test allows a Provisional Report: the "Allow Provisional Report" switch
   * of the test the branch works it with (the performing entry once the report moved to another
   * branch, else the panel member's own test, else the order line's test). A panel report that has
   * no member test never qualifies.
   * @throws ProvisionalReportNotAllowedException
   */
  private async assertProvisionalAllowed(
    report: { id: string; memberBranchLabTestId: string | null },
    tenantId: string,
  ): Promise<void> {
    const entrySelect = {
      allowProvisionalReport: true,
      sourceLabTestId: true,
    } as const;
    const full = await this.prisma.labReport.findFirst({
      where: { id: report.id, tenantId, deletedAt: null },
      select: {
        performingEntry: { select: entrySelect },
        orderItem: {
          select: {
            branchLabPanelId: true,
            branchLabTest: { select: entrySelect },
          },
        },
      },
    });
    const memberEntry =
      !full?.performingEntry && report.memberBranchLabTestId
        ? await this.prisma.branchLabTest.findFirst({
            where: { id: report.memberBranchLabTestId },
            select: entrySelect,
          })
        : null;
    const master = await this.masterProvisionalFlags(tenantId, [
      full?.performingEntry,
      memberEntry,
      full?.orderItem.branchLabTest,
    ]);
    const allowed = provisionalAllowedFor({
      performingEntry: resolveEntrySwitch(full?.performingEntry, master),
      memberEntry: resolveEntrySwitch(memberEntry, master),
      hasMemberTest: !!report.memberBranchLabTestId,
      isPanelLine: !!full?.orderItem.branchLabPanelId,
      lineEntry: resolveEntrySwitch(full?.orderItem.branchLabTest, master),
    });
    if (!allowed) {
      throw new ProvisionalReportNotAllowedException(report.id);
    }
  }

  /**
   * The "Allow Provisional Report" switch of the Master Data tests that price-list entries were copied
   * from. The switch is read from there (not from each price-list copy) so a test that is ON is ON for
   * every price list and branch at once, with no Sync step needed.
   *
   * @param entries the entries a decision depends on
   * @returns Master Data switch by Master Data test id (only tests that still exist)
   */
  private async masterProvisionalFlags(
    tenantId: string,
    entries: ProvisionalEntrySource[],
  ): Promise<Map<string, boolean>> {
    const ids = [
      ...new Set(
        entries
          .map((e) => e?.sourceLabTestId)
          .filter((id): id is string => !!id),
      ),
    ];
    if (ids.length === 0) return new Map();
    const tests = await this.prisma.labTest.findMany({
      where: { id: { in: ids }, tenantId, deletedAt: null },
      select: { id: true, allowProvisionalReport: true },
    });
    return new Map(tests.map((t) => [t.id, t.allowProvisionalReport]));
  }

  /** Parameters of the report's test that have no result row yet (they print "Result awaited"). */
  private async missingResultParameters(
    report: { id: string; labTestId: string | null },
    tenantId: string,
  ): Promise<Array<{ name: string; group: string }>> {
    if (!report.labTestId) return [];
    const [params, values] = await Promise.all([
      this.fetchResultParams(report.labTestId),
      this.prisma.labReportResultValue.findMany({
        where: { labReportId: report.id, tenantId, deletedAt: null },
        select: { resultParamId: true },
      }),
    ]);
    const have = new Set(values.map((v) => v.resultParamId));
    return params
      .filter((p) => !have.has(p.id))
      .map((p) => ({ name: p.parameterName, group: p.groupName ?? '' }));
  }

  /** A person's display name for the "released by" line. */
  private async personDisplayName(personId: string): Promise<string> {
    const p = await this.prisma.person.findUnique({
      where: { id: personId },
      select: { firstName: true, middleName: true, lastName: true },
    });
    return p
      ? [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' ')
      : '';
  }

  /**
   * End the report's live provisional version, if it has one: stamp how it ended and clear the
   * pointer, so Registration and B2B stop printing it. Called inside the caller's transaction,
   * after the row lock.
   *
   * @returns true when a live version was ended
   */
  private async endLiveVersion(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
    endState: LabReportVersionEndState,
    actorId: string | null,
    endNote?: string,
  ): Promise<boolean> {
    const r = await tx.labReport.findFirst({
      where: { id: reportId, tenantId },
      select: { lastReleasedVersionId: true },
    });
    if (!r?.lastReleasedVersionId) return false;
    await tx.labReportVersion.update({
      where: { id: r.lastReleasedVersionId },
      data: {
        endState,
        endedAt: new Date(),
        endedById: actorId,
        endNote: endNote ?? null,
      },
    });
    await tx.labReport.update({
      where: { id: reportId },
      data: { lastReleasedVersionId: null },
    });
    return true;
  }

  /**
   * The provisional versions of a report, newest first, for the version history table. The
   * current copy is flagged; every other version shows how it ended.
   */
  async listVersions(id: string, tenantId: string, branchId: string | null) {
    this.assertStaffOnly(id);
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId, {
      forRead: true,
      allowLocked: true,
    });
    const rows = await this.prisma.labReportVersion.findMany({
      where: { labReportId: id, tenantId, deletedAt: null },
      orderBy: { versionNo: 'desc' },
      select: {
        id: true,
        versionNo: true,
        note: true,
        nextUpdateText: true,
        releasedById: true,
        releasedByName: true,
        releasedAt: true,
        endState: true,
        endedAt: true,
        endNote: true,
        correctedAt: true,
        correctedByName: true,
      },
    });
    return rows.map((v) => ({
      ...v,
      isCurrent: v.id === report.lastReleasedVersionId,
    }));
  }

  /**
   * One released version as the screen shows it: the version facts (note, who, when, how it ended) plus the
   * frozen copy of what was released (header values, result rows, content sections), read from the version's
   * snapshot. Never reads the live report values, so a later edit cannot change what an old update shows.
   * Staff only: the B2B endpoint allow-list does not include it.
   *
   * @param id the report id
   * @param versionNo the update number (1, 2, ...); anything else is "not found"
   * @param tenantId the active tenant
   * @param branchId the active branch
   * @returns the version facts and `view`; `view` is null when the stored snapshot cannot be read
   */
  async getVersion(
    id: string,
    versionNo: number,
    tenantId: string,
    branchId: string | null,
  ) {
    this.assertStaffOnly(id);
    const activeBranchId = this.requireBranch(branchId);
    if (
      !Number.isInteger(versionNo) ||
      versionNo < 1 ||
      versionNo > 2147483647
    ) {
      throw new LabReportVersionNotFoundException(id, versionNo);
    }
    const report = await this.requireReport(id, tenantId, activeBranchId, {
      forRead: true,
      allowLocked: true,
    });
    const version = await this.prisma.labReportVersion.findFirst({
      where: { labReportId: id, tenantId, versionNo, deletedAt: null },
    });
    if (!version) throw new LabReportVersionNotFoundException(id, versionNo);
    const snap = parseVersionSnapshot(version.snapshot);
    if (!snap) {
      this.logger.warn(
        `Report ${id}: provisional version ${versionNo} has no readable snapshot, shown without data`,
      );
    }
    const text = (v: unknown): string => (typeof v === 'string' ? v : '');
    return {
      id: version.id,
      versionNo: version.versionNo,
      note: version.note,
      nextUpdateText: version.nextUpdateText,
      releasedById: version.releasedById,
      releasedByName: version.releasedByName,
      releasedAt: version.releasedAt,
      endState: version.endState,
      endedAt: version.endedAt,
      endNote: version.endNote,
      correctedAt: version.correctedAt,
      correctedByName: version.correctedByName,
      isCurrent: version.id === report.lastReleasedVersionId,
      view: snap
        ? {
            variables: snap.variables,
            results: snap.results.map((r) => ({
              parameterName: text(r.parameter_name),
              groupName: text(r.group_name),
              observed1: text(r.observed1),
              observed2: text(r.observed2),
              unit: text(r.unit),
              methodology: text(r.methodology),
              referenceDisplay: text(r.reference_display),
              resultNote: text(r.result_note),
              overallResult: text(r.overall_result),
              isObserved1Abnormal: r.is_observed_1_abnormal === true,
              isObserved2Abnormal: r.is_observed_2_abnormal === true,
            })),
          }
        : null,
    };
  }

  /**
   * Print one released version exactly as it was released (the history reprint). Always works,
   * whatever happened to the version afterwards; the screen shows its state, the paper does not.
   * Staff only: the B2B endpoint allow-list does not include it.
   */
  async printVersion(
    id: string,
    versionNo: number,
    tenantId: string,
    branchId: string | null,
    templateId?: string,
  ): Promise<Buffer> {
    this.assertStaffOnly(id);
    // Version numbers start at 1 and fit the database column: anything else is simply "not found"
    // (0 used to print the current copy, a huge number used to be a server error).
    if (
      !Number.isInteger(versionNo) ||
      versionNo < 1 ||
      versionNo > 2147483647
    ) {
      throw new LabReportVersionNotFoundException(id, versionNo);
    }
    // Reprint with the layout the copy was released with, when it is still available.
    let layoutId = templateId;
    if (!layoutId) {
      const stored = await this.prisma.labReportVersion.findFirst({
        where: { labReportId: id, tenantId, versionNo, deletedAt: null },
        select: { templateId: true },
      });
      if (
        stored?.templateId &&
        (await this.isActiveTemplate(stored.templateId, tenantId))
      ) {
        layoutId = stored.templateId;
      }
    }
    return this.print(
      id,
      tenantId,
      branchId,
      layoutId,
      'lab_report',
      false,
      false,
      undefined,
      { versionNo },
    );
  }

  /**
   * Freeze what a report shows once it is finished: how every reading prints (`print-snapshot.util.ts`, W2) and its
   * test name and interpretation texts (W3), in the caller's transaction. The ONE entry point for freezing: Validate
   * and the Provisional release both call it (see `report-freeze.util.ts` for the two modes). It overwrites in
   * `refresh` mode, so a report that was reopened and is validated again adopts the definitions of that day.
   * `updated_at` of the readings is left untouched: freezing is bookkeeping, not an edit.
   */
  private async freezeReport(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
    src: LabReportFreezeSource,
    mode: FreezeMode,
    guard?: (digest: string) => void,
  ): Promise<void> {
    await freezeReport(tx, tenantId, reportId, {
      src,
      mode,
      logger: this.logger,
      ...(guard ? { guard } : {}),
    });
  }

  /**
   * Drop everything a report froze (its print snapshots and its frozen content). The ONE entry point for clearing:
   * Edit Report, Reject from Provisional, Error Reported, return for repeat and Re-Run all call it, so the two kinds
   * of frozen data cannot be cleared differently. The next validate freezes them afresh.
   */
  private async clearReportFreeze(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
  ): Promise<void> {
    await clearReportFreeze(tx, tenantId, reportIds);
  }

  /**
   * Take the approval and publish details off a report that has just been reopened (see {@link reopenedReportData}). The row
   * passed in was written under the lock, so an Approve that won a race is cleared too.
   */
  private async clearApprovalStamps<
    R extends Parameters<typeof reopenedReportData>[0] & { id: string },
  >(tx: Prisma.TransactionClient, report: R) {
    const data = reopenedReportData(report);
    if (Object.keys(data).length === 0) return report;
    return tx.labReport.update({ where: { id: report.id }, data });
  }

  /** Validation Pending | Result Done | Approved -> Saved (send back for correction). */
  async editReport(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('editReport', report.status);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      await this.assertTransitionUnderLock(tx, id, 'editReport');
      await this.clearReportFreeze(tx, tenantId, [id]);
      const updated = await tx.labReport.update({
        where: { id },
        data: { status: LabReportStatus.SAVED },
      });
      const reopened = await this.clearApprovalStamps(tx, updated);
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.SAVED,
        'edit_report',
        actorId,
      );
      return reopened;
    });
  }

  async reject(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    notes: string,
  ) {
    if (!notes) throw new LabReportNotesRequiredException('reject this report');
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('reject', report.status);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      await this.assertTransitionUnderLock(tx, id, 'reject');
      // A rejected result must not stay printable: end the provisional copy and drop the frozen print
      // (a Provisional report had one; the next Validate freezes it afresh).
      await this.endLiveVersion(
        tx,
        tenantId,
        id,
        LabReportVersionEndState.REJECTED,
        actorId,
        notes,
      );
      if (report.status === LabReportStatus.PROVISIONAL) {
        await this.clearReportFreeze(tx, tenantId, [id]);
      }
      const updated = await tx.labReport.update({
        where: { id },
        data: { status: LabReportStatus.RESULT_REJECTED },
      });
      await tx.labReportNote.create({
        data: {
          tenantId,
          labReportId: id,
          category: 'RESULT_REJECTED',
          body: notes,
          createdBy: actorId,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.RESULT_REJECTED,
        'reject',
        actorId,
        notes,
      );
      return updated;
    });
  }

  /**
   * Result Rejected | Error Reported -> Saved: the report is reopened for correction.
   *
   * Its values, Overall Result and notes can be changed only while it is Pending, Partial Pending or Saved
   * (`LAB_REPORT_RESULT_EDIT_STATUSES`), so it goes back to Saved, like Edit Report, and the corrected
   * report is then sent for validation by the normal Submit (Saved -> Validation Pending), which stamps
   * `submittedAt` / `submittedBy`. Sending it straight to Validation Pending (the old behaviour) put the
   * same wrong result back in front of the validator with no way to correct it.
   */
  async resubmit(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('resubmit', report.status);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // The status was read before the lock: look again, so a Re-run (or a second Resubmit) that won the
      // lock is not overwritten (the shared W7 recheck; it hands back the status it found).
      const lockedStatus = await this.assertTransitionUnderLock(
        tx,
        id,
        'resubmit',
      );
      const fromStatus = lockedStatus ?? report.status;
      // A Saved report is being edited, so it must not keep a frozen print or frozen wording (Error Reported and a
      // Reject from Provisional already dropped them; this keeps the rule whatever the path was).
      await this.clearReportFreeze(tx, tenantId, [id]);
      const updated = await tx.labReport.update({
        where: { id },
        data: { status: LabReportStatus.SAVED },
      });
      const reopened = await this.clearApprovalStamps(tx, updated);
      await this.recordHistory(
        tx,
        tenantId,
        id,
        fromStatus,
        LabReportStatus.SAVED,
        'resubmit',
        actorId,
      );
      return reopened;
    });
  }

  // ── Approve / Publish / Error Reported ─────────────────────────────────────

  /**
   * Validates the DTO's `signatoryAuthority*Id` fields against a freshly
   * re-fetched candidate list (never trusts whatever the client fetched when
   * the Approve modal opened — the department's Person Mapping config could
   * have changed since). Returns the 3 signatory id/type column pairs to
   * write, or throws `InvalidSignatoryAuthorityException` if a submitted id
   * doesn't match any current candidate. Slot 1 is only mandatory when at
   * least one candidate actually exists for this department — a
   * misconfigured/empty department must not block approval entirely.
   */
  private async resolveSignatoryColumns(
    id: string,
    tenantId: string,
    branchId: string,
    dto: ApproveReportDto,
  ): Promise<{
    signatoryAuthority1Id: string | null;
    signatoryAuthority1Type:
      | 'USER'
      | 'CONSULTANT_DOCTOR'
      | 'REPORTING_DOCTOR'
      | null;
    signatoryAuthority2Id: string | null;
    signatoryAuthority2Type:
      | 'USER'
      | 'CONSULTANT_DOCTOR'
      | 'REPORTING_DOCTOR'
      | null;
    signatoryAuthority3Id: string | null;
    signatoryAuthority3Type:
      | 'USER'
      | 'CONSULTANT_DOCTOR'
      | 'REPORTING_DOCTOR'
      | null;
  }> {
    const { candidates } = await this.getSignatoryCandidatesInternal(
      id,
      tenantId,
      branchId,
    );
    const byPersonId = new Map(candidates.map((c) => [c.personId, c]));

    const resolveSlot = (
      personId: string | undefined,
      required: boolean,
    ): {
      id: string | null;
      type: 'USER' | 'CONSULTANT_DOCTOR' | 'REPORTING_DOCTOR' | null;
    } => {
      if (!personId) {
        if (required) throw new InvalidSignatoryAuthorityException('(missing)');
        return { id: null, type: null };
      }
      const candidate = byPersonId.get(personId);
      if (!candidate || !candidate.resolvable) {
        throw new InvalidSignatoryAuthorityException(personId);
      }
      return { id: candidate.personId, type: candidate.type };
    };

    // Slot 1 is mandatory only when the department actually has ≥1 candidate;
    // an empty/misconfigured department must not block approval.
    const slot1 = resolveSlot(dto.signatoryAuthority1Id, candidates.length > 0);
    const slot2 = resolveSlot(dto.signatoryAuthority2Id, false);
    const slot3 = resolveSlot(dto.signatoryAuthority3Id, false);

    return {
      signatoryAuthority1Id: slot1.id,
      signatoryAuthority1Type: slot1.type,
      signatoryAuthority2Id: slot2.id,
      signatoryAuthority2Type: slot2.type,
      signatoryAuthority3Id: slot3.id,
      signatoryAuthority3Type: slot3.type,
    };
  }

  async approve(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: ApproveReportDto = {},
    assertProvisionalAccess?: () => Promise<void>,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('approve', report.status);
    // Finalising a provisional report also needs "Access to provisional" (D-07).
    const wasProvisional = report.status === LabReportStatus.PROVISIONAL;
    if (wasProvisional) await assertProvisionalAccess?.();

    // SRS §5.4/§5.5: block approval while still deferred to a later Reporting
    // session (stamped by validate() when the result landed after cutoff).
    if (
      report.reportingDeferredUntil &&
      report.reportingDeferredUntil > new Date()
    ) {
      throw new ReportingWindowClosedException(report.reportingDeferredUntil);
    }

    const signatoryColumns = await this.resolveSignatoryColumns(
      id,
      tenantId,
      activeBranchId,
      dto,
    );

    // Freeze the Analytical-TAT snapshot at the approval instant, so analytics
    // stay accurate even if the test's TAT config later changes (hybrid
    // storage). Computed before the write so the tat* columns land in the same
    // update as approvedAt.
    //
    // Two flows (see NablTatCronService): a report the NABL cron has been
    // managing (`isNablTat`) is FINALIZED — its accumulated stopwatch is stopped
    // and re-banded, leaving tatStartAt as the cron set it. Every other report
    // (NABL branch that never started, or a non-NABL branch) uses the legacy
    // accepted→approved snapshot unchanged.
    const approvedAt = new Date();
    const tatData: Prisma.LabReportUpdateInput = report.isNablTat
      ? await this.tatService.buildNablFinalize(
          id,
          tenantId,
          activeBranchId,
          approvedAt,
        )
      : await (async () => {
          const s = await this.tatService.buildApprovalSnapshot(
            id,
            tenantId,
            activeBranchId,
            approvedAt,
          );
          return {
            tatStartAt: s.tatStartAt,
            tatNetMinutes: s.tatNetMinutes,
            tatMaxMinutes: s.tatMaxMinutes,
            tatBand: s.tatBand,
          };
        })();

    // An approved report must print the same forever, even if the branch's
    // Notes-print setting is changed later: settle the default selection now.
    const notePrintChoice = await this.freezeNotePrintChoice(tenantId, report);

    // Likewise for who signed it: copy the signatories as they are TODAY (the day of signing), so a later change to
    // the doctor's designation, signature or record never rewrites this report. Read here, outside the transaction
    // below: a query made from inside it would not carry the tenant.
    const frozenSignatories = {
      signatories: await this.resolveStoredSignatories(
        signatoryColumns,
        tenantId,
      ),
      approver: await this.resolveApprovingDoctor(signatoryColumns, tenantId),
    };

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // Look again now that the lock is held: an Edit Report / Error Reported from another tab or user may have
      // committed after the check above. Without this the report is marked Approved on top of it, with its frozen
      // content already cleared and without being validated again.
      const statusNow = await this.assertTransitionUnderLock(tx, id, 'approve');
      // Released as provisional between the check above and the lock.
      if (!wasProvisional && statusNow === LabReportStatus.PROVISIONAL) {
        await assertProvisionalAccess?.();
      }
      // Approving the final report replaces any provisional copy: mark it, and Registration / B2B
      // print the final report from now on.
      await this.endLiveVersion(
        tx,
        tenantId,
        id,
        LabReportVersionEndState.SUPERSEDED_BY_FINAL,
        actorId,
      );
      const updated = await tx.labReport.update({
        where: { id },
        data: {
          status: LabReportStatus.APPROVED,
          approvedAt,
          approvedBy: actorId,
          reportingDeferredUntil: null,
          ...tatData,
          ...signatoryColumns,
          ...notePrintChoice,
        },
      });
      // Onto the report's existing frozen-content row only: an old report with no row keeps resolving live.
      await writeFrozenSignatories(
        tx,
        tenantId,
        id,
        frozenSignatories,
        approvedAt,
      );
      if (dto.notes) {
        await tx.labReportNote.create({
          data: {
            tenantId,
            labReportId: id,
            category: 'TECH',
            body: dto.notes,
            createdBy: actorId,
          },
        });
      }
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.APPROVED,
        'approve',
        actorId,
        dto.notes,
      );
      return updated;
    });
  }

  /**
   * What to store on a report at approval so its Notes print can never change afterwards. While nobody chose
   * (`hasChosenNotePrint` false) the branch setting decided the default live; the approval writes that default
   * down as the report's own choice. Nothing to write when a choice exists already, or for a free-text line
   * (no Notes).
   */
  private async freezeNotePrintChoice(
    tenantId: string,
    report: {
      orderItemId: string;
      branchId: string | null;
      excludedNoteSections: string[];
      hasChosenNotePrint: boolean;
    },
  ): Promise<{
    excludedNoteSections: NoteSectionKey[];
    hasChosenNotePrint: true;
  } | null> {
    if (report.hasChosenNotePrint) return null;
    const orderItem = await this.prisma.orderItem.findFirst({
      where: { id: report.orderItemId, tenantId },
      select: { branchLabPanelId: true, branchLabTestId: true },
    });
    const resolved = await this.resolveNotesPrint(tenantId, {
      branchId: report.branchId,
      excludedNoteSections: report.excludedNoteSections,
      hasChosenNotePrint: false,
      orderItem: orderItem ?? { branchLabPanelId: null, branchLabTestId: null },
    });
    if (!resolved.enabled) return null;
    return {
      excludedNoteSections: normaliseNoteSections(resolved.excludedSections),
      hasChosenNotePrint: true,
    };
  }

  async publish(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('publish', report.status);

    const updated = await this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // Same look-again as Approve: a concurrent Edit Report must not be overwritten by Published.
      await this.assertTransitionUnderLock(tx, id, 'publish');
      const u = await tx.labReport.update({
        where: { id },
        data: {
          status: LabReportStatus.PUBLISHED,
          publishedAt: new Date(),
          publishedBy: actorId,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.PUBLISHED,
        'publish',
        actorId,
      );
      return u;
    });
    // Fire-and-forget: "report ready" to the patient (email + in-app), resolved
    // via order item → order. Handled by ClinicalEventListener.
    void this.eventEmitter.emitAsync('lab-report.published', {
      tenantId,
      branchId,
      reportId: updated.id,
      orderItemId: updated.orderItemId,
    });
    // When this publish completes the order (every live report PUBLISHED), close
    // out the linked appointment: CHECKED_IN / IN_PROGRESS → COMPLETED. No-op for
    // orders without an appointment, or when other reports are still pending.
    await this.maybeCompleteAppointmentOnPublish(
      tenantId,
      updated.orderItemId,
      actorId,
    );
    return updated;
  }

  /**
   * Close out an appointment once its order is fully reported. When the order
   * linked to this report's item has an appointment and EVERY live `LabReport`
   * for that order is `PUBLISHED`, transition the appointment to COMPLETED
   * (guarded + idempotent in `AppointmentService.completeIfAllDoneInTx`, so two
   * reports publishing at once can't double-complete). No-op when the order has
   * no appointment or any report is still pending. Runs in its own tenant-scoped
   * transaction after the publish commits; a failure here is logged and never
   * blocks the publish itself.
   */
  private async maybeCompleteAppointmentOnPublish(
    tenantId: string,
    orderItemId: string,
    actorId: string,
  ): Promise<void> {
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        const item = await tx.orderItem.findFirst({
          where: { id: orderItemId, tenantId, deletedAt: null },
          select: {
            order: {
              select: { id: true, appointmentId: true, branchId: true },
            },
          },
        });
        const order = item?.order;
        if (!order?.appointmentId) return;
        // Completion must cover EVERY sample linked to the appointment, not just
        // the report that triggered this call. A `LabReport` only exists once its
        // sample is accepted, so "all existing reports published" is not enough —
        // a later item whose sample isn't accepted yet has no report row at all
        // and would be silently skipped. Instead, assert over the order's
        // sample-bearing items (those with an `OrderSampleTest` link, i.e. real
        // lab/sample work — radiology/OPD lines carry none): the appointment
        // completes only when there is at least one such item and EACH one is
        // fully reported (has ≥1 live report, all PUBLISHED). An item still
        // awaiting its report (none yet) or carrying a not-yet-published report
        // holds completion back. Removed items (soft-deleted) are excluded.
        const sampleBearingWhere = {
          tenantId,
          orderId: order.id,
          deletedAt: null,
          orderSampleTests: { some: { deletedAt: null } },
        };
        const totalLabItems = await tx.orderItem.count({
          where: sampleBearingWhere,
        });
        if (totalLabItems === 0) return;
        const itemsNotFullyReported = await tx.orderItem.count({
          where: {
            ...sampleBearingWhere,
            OR: [
              // No report created yet (sample not accepted / reported).
              { labReports: { none: { deletedAt: null } } },
              // A live report that hasn't reached PUBLISHED.
              {
                labReports: {
                  some: {
                    deletedAt: null,
                    status: { not: LabReportStatus.PUBLISHED },
                  },
                },
              },
            ],
          },
        });
        if (itemsNotFullyReported > 0) return;
        await this.appointmentService.completeIfAllDoneInTx(
          tx,
          tenantId,
          order.branchId,
          order.appointmentId,
          actorId,
          'All reports published',
        );
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Appointment-completion check failed after publishing report for order item ${orderItemId}: ${message}`,
      );
    }
  }

  async errorReported(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    notes: string,
  ) {
    if (!notes) {
      throw new LabReportNotesRequiredException('flag this report as errored');
    }
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.requireReport(id, tenantId, activeBranchId);
    this.assertTransition('errorReported', report.status);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      await this.assertTransitionUnderLock(tx, id, 'errorReported');
      await this.clearReportFreeze(tx, tenantId, [id]);
      const updated = await tx.labReport.update({
        where: { id },
        data: { status: LabReportStatus.ERROR_REPORTED },
      });
      await tx.labReportNote.create({
        data: {
          tenantId,
          labReportId: id,
          category: 'ERROR_REPORTED',
          body: notes,
          createdBy: actorId,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        report.status,
        LabReportStatus.ERROR_REPORTED,
        'error_reported',
        actorId,
        notes,
      );
      return updated;
    });
  }

  // ── Re-Run (Result Done / Result Rejected / Error Reported -> Pending, clears result values) ──

  /**
   * The Audit Trail note of each report about the values a reset is about to clear (see `describeResultsClearedByRerun`),
   * read in the caller's transaction BEFORE the readings are soft-deleted. Used by every reset that wipes the readings, so
   * they all write the same note. Names are the printed ones frozen with the reading when it has a valid snapshot, else the
   * live parameter's, else its id. A report with no value has no entry.
   * @param tx the caller's transaction
   * @param reportIds the reports about to be reset
   * @param heading how the note starts (which reset it is)
   * @returns report id -> note
   */
  private async describeResultsToClear(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
    heading: string,
  ): Promise<Map<string, string>> {
    const notes = new Map<string, string>();
    if (reportIds.length === 0) return notes;
    const readings = await tx.labReportResultValue.findMany({
      where: { labReportId: { in: reportIds }, tenantId, deletedAt: null },
      select: {
        labReportId: true,
        ...AUDITED_READING_SELECT,
        printSnapshot: true,
      },
    });
    if (readings.length === 0) return notes;
    const liveNames = new Map(
      (
        await tx.labTestResultParam.findMany({
          where: {
            id: { in: [...new Set(readings.map((r) => r.resultParamId))] },
            tenantId,
          },
          select: { id: true, parameterName: true },
        })
      ).map((p) => [p.id, p.parameterName]),
    );
    const byReport = new Map<string, typeof readings>();
    for (const r of readings) {
      byReport.set(r.labReportId, [...(byReport.get(r.labReportId) ?? []), r]);
    }
    for (const [reportId, rows] of byReport) {
      const frozenNames = new Map(
        rows.flatMap((r) => {
          const snap = parseResultPrintSnapshot(r.printSnapshot);
          return snap ? [[r.resultParamId, snap.name] as const] : [];
        }),
      );
      const note = describeResultsClearedByRerun(
        rows,
        (paramId) =>
          frozenNames.get(paramId) ?? liveNames.get(paramId) ?? paramId,
        heading,
      );
      if (note) notes.set(reportId, note);
    }
    return notes;
  }

  /**
   * "No Sample Assigned": a Re-run keeps the tube, so every drawn tube of the test must still carry the Sample Name the test asks
   * for now. When it was changed since, a new sample is assigned first (`SampleAssignmentService`).
   * @throws NoSampleAssignedException
   */
  private async assertTubesMatchTest(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
  ): Promise<void> {
    const tubes = (await findReportTubes(tx, tenantId, reportId)).filter(
      (t) => !NOT_DRAWN_STATUSES.includes(t.status),
    );
    const mismatches = await findSampleMismatches(
      tx,
      tenantId,
      tubes.map((t) => t.id),
    );
    const outdated = tubes.find((t) => mismatches.has(t.id));
    if (!outdated) return;
    throw new NoSampleAssignedException(
      outdated.id,
      noSampleAssignedMessage(mismatches.get(outdated.id)!, !isAway(outdated)),
    );
  }

  /**
   * A new sample was assigned to tests that already have a result: their values stay readable, but only a Re-run may follow
   * (every other status change is refused with `LAB_REPORT_RERUN_REQUIRED`). Call with the reports locked.
   */
  async requireRerunInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportIds: string[],
    actorId: string,
    note: string,
  ): Promise<void> {
    const reports = await tx.labReport.findMany({
      where: { id: { in: reportIds }, tenantId, deletedAt: null },
      select: { id: true, status: true },
    });
    for (const r of reports) {
      await tx.labReport.update({
        where: { id: r.id },
        data: { rerunRequiredAt: new Date() },
      });
      await this.recordHistory(
        tx,
        tenantId,
        r.id,
        r.status,
        r.status,
        'new_sample_assigned',
        actorId,
        note,
      );
    }
  }

  /**
   * Clears all `LabReportResultValue` rows and returns the report to PENDING.
   * Allowed only from Result Done, Result Rejected or Error Reported
   * (`LAB_REPORT_ALLOWED_FROM.reRun`, the manager's rule): from Validation
   * Pending the result is rejected first, from Approved or Published an error is
   * reported first. Refused with `LAB_REPORT_RERUN_NOT_ALLOWED` otherwise.
   * Creating the `ReRunRequest` worklist
   * row is the caller's (worklist service's) responsibility; this method only
   * performs the report-side reset.
   *
   * A re-run starts the notes over too, like a fresh report: the technician's
   * parameter Notes and the Overall Result are soft-deleted and the five Notes-section texts are cleared,
   * so the configured (Master Data) notes show again; the Print choice goes back
   * to the branch's default (every section ticked or none, per the setting). The
   * text that was cleared is NOT kept. The result VALUES are: the Audit Trail line of the re-run lists each one (name and value).
   */
  async resetForRerun(
    id: string,
    tenantId: string,
    branchId: string,
    actorId: string,
    /** Writes that must commit or fail together with the reset (the Re-run request). */
    withinTx?: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId, deletedAt: null },
    });
    if (!report) throw new LabReportNotFoundException(id);
    await assertReportWritable(this.prisma, tenantId, id);
    // A locked test cannot be worked on, not even re-run, until it is unlocked
    // (otherwise it resets to Pending yet stays locked and cannot be entered).
    if (report.isLocked) throw new LabReportLockedException(id);
    this.assertRerunAllowed(id, report.status);

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // The status read above was taken before the row lock: read it again now that
      // the row is ours, so a report that was approved a moment ago is not wiped.
      const current = await tx.labReport.findFirst({
        where: { id, tenantId, deletedAt: null },
        select: { status: true },
      });
      const statusNow = current?.status ?? report.status;
      this.assertRerunAllowed(id, statusNow);
      await this.assertTubesMatchTest(tx, tenantId, id);
      // The result is being redone: a released provisional copy is withdrawn.
      await this.endLiveVersion(
        tx,
        tenantId,
        id,
        LabReportVersionEndState.WITHDRAWN_RERUN,
        actorId,
      );
      const now = new Date();
      // Keep what the report said in the Audit Trail before the readings are cleared (read under the row lock, so a save in
      // between cannot be missed).
      const clearedNote = (
        await this.describeResultsToClear(
          tx,
          tenantId,
          [id],
          RESULTS_CLEARED_BY_RERUN,
        )
      ).get(id);
      // The result is being redone: what the report froze at its validation goes (same helper as Edit Report).
      await this.clearReportFreeze(tx, tenantId, [id]);
      await tx.labReportResultValue.updateMany({
        where: { labReportId: id, deletedAt: null },
        // Same reason as in `resetReportsForReturn`: the soft-deleted row is revived by the next
        // save or analyzer result, so the Default / Highlight / Not Highlight choice starts over.
        data: { deletedAt: now, ...FRESH_FLAG_CHOICE },
      });
      // The technician's own parameter Notes: the configured Note shows again.
      await tx.labReportParameterNote.updateMany({
        where: { labReportId: id, deletedAt: null },
        data: { deletedAt: now },
      });
      // The Overall Result belongs to the result that is being redone: left in place, the old comment would print
      // next to the new values. Cleared like on a sample return (`resetReportsForReturn`); a later save revives the row.
      await tx.labReportOverallResult.updateMany({
        where: { labReportId: id, deletedAt: null },
        data: { deletedAt: now },
      });
      const updated = await tx.labReport.update({
        where: { id },
        data: {
          // The five Notes sections fall back to the configured ones, and the
          // Print choice starts over: the branch's setting decides the default.
          usefulFor: null,
          interpretationOfResults: null,
          limitations: null,
          remarks: null,
          references: null,
          excludedNoteSections: [],
          hasChosenNotePrint: false,
          // The values are wiped, so the group ticks start over (every group ticked).
          unprintedGroups: [],
          rerunRequiredAt: null,
          status: LabReportStatus.PENDING,
          savedAt: null,
          savedBy: null,
          submittedAt: null,
          submittedBy: null,
          validatedAt: null,
          validatedBy: null,
          approvedAt: null,
          approvedBy: null,
          // The earlier approval's signatories go too: a provisional release in the new round must not
          // carry them (they are chosen again at the next Approve).
          signatoryAuthority1Id: null,
          signatoryAuthority1Type: null,
          signatoryAuthority2Id: null,
          signatoryAuthority2Type: null,
          signatoryAuthority3Id: null,
          signatoryAuthority3Type: null,
          publishedAt: null,
          publishedBy: null,
          // Re-run reopens the TAT clock (agreed behaviour): drop the frozen
          // snapshot so TAT recomputes live until the report is re-approved.
          tatStartAt: null,
          tatNetMinutes: null,
          tatMaxMinutes: null,
          tatBand: null,
        },
      });
      await this.recordHistory(
        tx,
        tenantId,
        id,
        statusNow,
        LabReportStatus.PENDING,
        're_run',
        actorId,
        clearedNote,
      );
      await withinTx?.(tx);
      return updated;
    });
  }

  // ── Lock / Unlock ───────────────────────────────────────────────────────────

  /**
   * One place that records a lock or an unlock as a note row (category `LOCK` /
   * `UNLOCK`): who (`createdBy`), when (`createdAt`) and, for a lock, the
   * reason. Written for EVERY lock/unlock, even with no reason, so the history
   * survives `unlock` clearing the report's own lock fields. If this ever moves to
   * a dedicated lock-history table, change it here only.
   */
  private async recordLockEvent(
    tx: Prisma.TransactionClient,
    tenantId: string,
    labReportId: string,
    kind: 'LOCK' | 'UNLOCK',
    actorId: string,
    reason?: string,
  ) {
    await tx.labReportNote.create({
      data: {
        tenantId,
        labReportId,
        category: kind,
        body: reason ?? '',
        createdBy: actorId,
      },
    });
  }

  /**
   * Lock a report against further work. Refused (409) when it is already locked,
   * so a second lock can never overwrite who locked it and why. A reason that is
   * only blank spaces counts as no reason. The reason is stored exactly as typed.
   */
  async lock(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    notes?: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId: activeBranchId, deletedAt: null },
    });
    if (!report) throw new LabReportNotFoundException(id);
    await assertReportWritable(this.prisma, tenantId, id);
    const reason = notes && notes.trim() ? notes : undefined;

    return this.prisma.withTenant(tenantId, async (tx) => {
      await this.lockReportForWrite(tx, tenantId, id);
      // Compare-and-set on `isLocked` so two simultaneous locks cannot both win.
      const { count } = await tx.labReport.updateMany({
        where: {
          id,
          tenantId,
          branchId: activeBranchId,
          deletedAt: null,
          isLocked: false,
        },
        data: {
          isLocked: true,
          lockedAt: new Date(),
          lockedBy: actorId,
          lockNotes: reason ?? null,
        },
      });
      if (count === 0) throw new LabReportAlreadyLockedException(id);
      await this.recordLockEvent(tx, tenantId, id, 'LOCK', actorId, reason);
      return tx.labReport.findUniqueOrThrow({ where: { id } });
    });
  }

  /**
   * Unlock a locked report. Authorised in the controller by the same permission
   * as Lock Test (whoever can lock can unlock). Clears the report's lock fields,
   * but the lock/unlock history stays as `LOCK` / `UNLOCK` note rows. Refused
   * (409) when the report is not locked.
   */
  async unlock(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId: activeBranchId, deletedAt: null },
    });
    if (!report) throw new LabReportNotFoundException(id);
    await assertReportWritable(this.prisma, tenantId, id);

    return this.prisma.withTenant(tenantId, async (tx) => {
      const { count } = await tx.labReport.updateMany({
        where: {
          id,
          tenantId,
          branchId: activeBranchId,
          deletedAt: null,
          isLocked: true,
        },
        data: {
          isLocked: false,
          lockedAt: null,
          lockedBy: null,
          lockNotes: null,
        },
      });
      if (count === 0) throw new LabReportNotLockedException(id);
      await this.recordLockEvent(tx, tenantId, id, 'UNLOCK', actorId);
      return tx.labReport.findUniqueOrThrow({ where: { id } });
    });
  }

  // ── Update Status (generic cross-technician note) ──────────────────────────

  async updateStatus(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    notes: string,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    await this.requireReport(id, tenantId, activeBranchId);

    return this.prisma.labReportNote.create({
      data: {
        tenantId,
        labReportId: id,
        category: 'UPDATE_STATUS',
        body: notes,
        createdBy: actorId,
      },
    });
  }

  // ── Notes & Documents tabs (LABORATORY.docx §4.2) ──────────────────────────
  // Order Notes / Sample Notes / Tech Notes — plain notes visible to every
  // technician who opens the order. "Documents" (the 4th tab) is the
  // attachments feature, a separate, not-yet-built piece (no `/attachments`
  // endpoint exists anywhere in this module today) — not covered here.
  //
  // Bug fix: `LabReportNote.labReportId` ties every row to one specific test's
  // report, but LABORATORY.docx §4.1/§4.2 frame these 3 tabs as living under
  // the *order*-level header strip and being "visible to every technician who
  // opens the order" — not scoped to whichever single test they happened to
  // open. An order with multiple tests (multiple `LabReport`s) previously hid
  // a note added on Test A's tab from Test B's identical tab, confirmed live.
  // Fix: `createNote`/`findNotes` resolve the report's sibling `LabReport`s
  // (same `orderId`, via `orderItem.orderId`) and read/write across all of
  // them — the route/DTO contract (`POST/GET /lab-reports/:id/notes`) is
  // unchanged, `:id` just now means "this order" rather than "this report."
  // The other 9 `LabReportNoteCategory` values (Lock/Delta/Critical Alert/
  // etc.) are untouched — those are genuinely per-test action side-effects,
  // not this order-wide tab system, and keep their existing single-report
  // scoping (see PLAIN_NOTE_CATEGORIES's own doc comment).

  /**
   * All `LabReport.id`s belonging to the same order as `id`, `id` included.
   * `branchId` limits both the report and its siblings to that branch; `null`
   * means every branch (the order-owner's print-all, which reads reports held by
   * other branches).
   */
  private async siblingReportIds(
    id: string,
    tenantId: string,
    branchId: string | null,
  ): Promise<string[]> {
    const branchFilter = branchId ? { branchId } : {};
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, ...branchFilter, deletedAt: null },
      select: { orderItem: { select: { orderId: true } } },
    });
    if (!report) throw new LabReportNotFoundException(id);

    const siblings = await this.prisma.labReport.findMany({
      where: {
        tenantId,
        ...branchFilter,
        deletedAt: null,
        orderItem: { orderId: report.orderItem.orderId },
      },
      select: { id: true },
    });
    return siblings.map((s) => s.id);
  }

  async createNote(
    id: string,
    tenantId: string,
    branchId: string | null,
    actorId: string,
    dto: CreateLabReportNoteDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    // Order and Sample notes are not results: they stay possible while the sample
    // is on Repeat (the usual place to explain why). Tech notes are not.
    await this.requireReport(id, tenantId, activeBranchId, {
      allowAwaitingSample:
        dto.category === 'ORDER' || dto.category === 'SAMPLE',
    });

    return this.prisma.labReportNote.create({
      data: {
        tenantId,
        labReportId: id,
        category: dto.category,
        body: dto.body,
        createdBy: actorId,
      },
    });
  }

  async findNotes(
    id: string,
    tenantId: string,
    branchId: string | null,
    query: ListLabReportNotesDto,
  ) {
    const activeBranchId = this.requireBranch(branchId);
    // Reading notes is allowed on a locked test (adding one is not - see createNote)
    // and on a sent-out / cancelled one (a read, not a write).
    await this.requireReport(id, tenantId, activeBranchId, {
      forRead: true,
      allowLocked: true,
    });
    const reportIds = await this.siblingReportIds(id, tenantId, activeBranchId);

    const rows = await this.prisma.labReportNote.findMany({
      where: {
        tenantId,
        deletedAt: null,
        labReportId: { in: reportIds },
        category: { in: listedNoteCategories(query.category) },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Bug fix: `createdBy` is a logical Person.id (same unenforced-reference
    // pattern as LabReportHistory.actorId, see enrichActorNames) — the
    // Order/Sample/Tech Notes tabs were showing this raw UUID directly
    // instead of a human name. Reuses the same resolve-and-fall-back-to-raw-id
    // convention as `resolveActorNames` (Re-Run's "Re-Run By" column).
    const [nameById, labelByReport] = await Promise.all([
      resolveActorNames(
        this.prisma,
        rows.map((r) => r.createdBy),
      ),
      // Which test (and its sample) each note was written on - the list is
      // order-wide, so the worklist's notes hover tags every note with it.
      resolveReportLabels(
        this.prisma,
        tenantId,
        rows.map((r) => r.labReportId),
      ),
    ]);
    return rows.map((r) => ({
      ...r,
      createdByName: nameById.get(r.createdBy) ?? r.createdBy,
      testName: labelByReport.get(r.labReportId)?.testName ?? null,
      sampleLabel: labelByReport.get(r.labReportId)?.sampleLabel ?? null,
    }));
  }

  // ── Audit trail ─────────────────────────────────────────────────────────────

  async getHistory(id: string, tenantId: string, branchId: string | null) {
    const activeBranchId = this.requireBranch(branchId);
    const report = await this.prisma.labReport.findFirst({
      where: { id, tenantId, branchId: activeBranchId, deletedAt: null },
    });
    if (!report) throw new LabReportNotFoundException(id);

    const rows = await this.prisma.labReportHistory.findMany({
      where: { labReportId: id, tenantId },
      orderBy: { createdAt: 'desc' },
    });
    return this.enrichActorNames(rows);
  }

  /**
   * Attach each actor's human name to history rows. `actorId` is a logical
   * reference to `Person.id` (no Prisma relation — same deliberate pattern as
   * `AuditLog.actorPersonId` in AuditService: an audit trail must survive
   * independent of the referenced person, so it stays unenforced rather than
   * risking a cascade/restrict on Person changes). Person is soft-deleted only
   * (never hard-deleted), so a missing lookup here would indicate bad data,
   * not routine deletion — falls back to `null`, never guessed.
   */
  private async enrichActorNames(
    rows: LabReportHistory[],
  ): Promise<Array<LabReportHistory & { actorName: string | null }>> {
    const actorIds = [...new Set(rows.map((r) => r.actorId))];
    if (actorIds.length === 0) {
      return rows.map((r) => ({ ...r, actorName: null }));
    }

    const persons = await this.prisma.person.findMany({
      where: { id: { in: actorIds } },
      select: { id: true, firstName: true, middleName: true, lastName: true },
    });
    const nameById = new Map(
      persons.map((p) => [
        p.id,
        [p.firstName, p.middleName, p.lastName].filter(Boolean).join(' '),
      ]),
    );

    return rows.map((r) => ({
      ...r,
      actorName: nameById.get(r.actorId) ?? null,
    }));
  }
}
