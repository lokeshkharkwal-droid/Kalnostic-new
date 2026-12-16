import { Injectable, Logger } from '@nestjs/common';
import {
  AdapterAction,
  AdapterStatus,
  LabAdapter,
  LabReportStatus,
  OrderStatus,
  Prisma,
  ResultValueSource,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import { AdapterLogsService } from '../adapter-logs/adapter-logs.service';
import {
  SubmitResultBody,
  EmiTestResult,
  EmiTestResultSupplement,
} from './dto/submit-result.dto';
import {
  EMI,
  EMI_STATUS,
  UPDATE_TEST_STATUS,
  NOT_ACCEPTED_MESSAGE,
  BRANCH_NOT_LINKED_MESSAGE,
  TEST_NOT_LINKED_MESSAGE,
  EmiOrderRow,
  EmiOrdersResponse,
  EmiReportLog,
  EmiSubmitResponse,
} from './entities/emi-response.entity';
import {
  genderInitial,
  matchKey,
  parseDataUri,
  parseResultDate,
  toAuditString,
  toEpochSeconds,
} from './util/emi-format';
import { REPORTABLE_SAMPLE_STATUSES } from '../accession/constants/sample-transitions.constant';
import { isReportSentOut } from '../lab-report/utils/sent-out-report.util';
import { recomputeAfterMachineValues } from '../lab-report/utils/recompute-calculated-values';
import { lockAndReadReports } from '../lab-report/utils/report-row-lock.util';
import {
  ANALYZER_RESULT_CHANGED_AFTER_VALIDATION_ACTION,
  AUDITED_READING_SELECT,
  describeAnalyzerChangeAfterValidation,
  diffReadings,
} from '../lab-report/utils/result-edit-after-validation.util';
import { formatMomentForAudit } from '../lab-report/utils/result-value-save.util';
import { TenantTimeZoneService } from '../tenant/tenant-timezone.service';

/** Report statuses that may still be (re)filled by a machine. */
const FILLABLE_STATUSES: ReadonlySet<LabReportStatus> = new Set([
  LabReportStatus.PENDING,
  LabReportStatus.PARTIAL_PENDING,
  LabReportStatus.SAVED,
]);

/** The order graph the EMI endpoints need: patient, referring doctor, items. */
const ORDER_INCLUDE = {
  patient: {
    select: {
      id: true,
      umId: true,
      firstName: true,
      lastName: true,
      gender: true,
      dateOfBirth: true,
    },
  },
  referredByDoctor: { select: { firstName: true, lastName: true } },
  items: {
    where: { deletedAt: null },
    include: {
      branchLabTest: {
        select: {
          id: true,
          testName: true,
          testCode: true,
          sourceLabTestId: true,
        },
      },
      branchLabPanel: { select: { id: true, panelName: true } },
      labReports: { where: { deletedAt: null } },
    },
  },
} satisfies Prisma.OrderInclude;

type EmiOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

/**
 * An order resolved from a scanned **sample barcode**, together with the tests
 * carried by that barcode's sample group. `selectedItems` scopes the
 * exposed/fillable tests to just the scanned specimen group (mirrors the legacy
 * `OrderSpecimenGroup` → `getUniqueTestIdsFromSpecimenProducts` narrowing).
 *
 * Keyed by `OrderItem.id` → the set of member `labTestId`s (each a
 * `LabTest.id`/`sourceLabTestId`, as accession records on `OrderSampleTest.labTestId`)
 * carried by the scanned barcode. For a standalone test that is its single source
 * id; for a **panel** item — one `OrderItem` backing several member-test reports —
 * it is the subset of member tests the scanned barcode covers, which narrows the
 * panel's reports to just the scanned specimen group. A set containing `null`
 * means no member-level id was recorded, so fall back to whole-item matching
 * (legacy behaviour).
 */
interface ResolvedSampleOrder {
  order: EmiOrder;
  selectedItems: Map<string, Set<string | null>>;
  /**
   * Whether the scanned barcode's sample group is in a state that may receive
   * results — i.e. at least one `OrderSample` carrying the barcode is in a
   * {@link REPORTABLE_SAMPLE_STATUSES} status (accepted by Accession AND still
   * active in the workflow). A group that is only Collected — or that has been
   * accepted but is now Halted / Errored / Repeat / Discarded / Returned — leaves
   * this `false`, and the LIS must not fill results onto it (mirrors the
   * Accession → Technician Reporting gate). See §A.9.
   */
  sampleReportable: boolean;
  /**
   * The branch of the sample that physically carries the scanned barcode. Used
   * only as the branch-gate fallback for a not-yet-accepted (reportless) item —
   * an accepted test is gated on its `LabReport.branchId` (the branch currently
   * processing it), which an internal transfer rehomes to follow the specimen.
   */
  scannedBranchId: string | null;
}

/**
 * The adapter's resolved integration context: which branches it serves and which
 * branch lab tests it reports (its "prefered tests").
 *
 * An adapter is mapped on **branch-scoped** `BranchLabTest` ids, but an order is
 * processed with the `BranchLabTest` id of the branch it was *created* at. After
 * an internal transfer those two branches differ, so the exact id never matches.
 * The context therefore also carries the **branch-agnostic** identity of the
 * mapped tests — the tenant-level source `LabTest` ids and normalised name/code
 * keys — so the same logical test is recognised whichever branch's row an order
 * happens to reference. See {@link EmiService.testMapped}.
 */
interface AdapterContext {
  branchIds: string[];
  /** Set of `BranchLabTest.id` the adapter is configured to report (exact rows). */
  mappedTestIds: Set<string>;
  /**
   * Same-branch test identity: the `sourceLabTestId` (branch Master Data
   * `LabTest.id`) of every mapped `BranchLabTest`. A report records this same id as
   * `labTestId`. NOTE: Master Data is **per-branch**, so a report created at branch
   * X carries X's MD test id while an adapter mapped at branch Y carries Y's — these
   * differ, so this set only matches same-branch. Cross-branch identity rides on
   * {@link mappedMasterTestIds} / {@link mappedTestKeys} below.
   */
  mappedSourceLabTestIds: Set<string>;
  /**
   * **Cross-branch** test identity: the `sourceMasterLabTestId` (the shared Tenant
   * Master Data `LabTest.id`) of every mapped test. Both branches' per-branch MD
   * copies, synced from the same Tenant MD test, carry the same
   * `sourceMasterLabTestId` — so this matches a test across branches independently
   * of its (possibly renamed) per-branch name. The reliable cross-branch key.
   */
  mappedMasterTestIds: Set<string>;
  /** Final fallback identity: normalised `testName`/`testCode` keys of the mapped tests. */
  mappedTestKeys: Set<string>;
  /** `{ branchLabTestId: testName }` — the legacy `prefered_test` map. */
  preferedTest: Record<string, string>;
  /** `{ sourceLabTestId: testName }` — the mapped tests' display names, keyed branch-agnostically. */
  preferedBySource: Record<string, string>;
  /** Equipment.code, echoed back as `adapter_code`. */
  equipmentCode: string | null;
}

/** A normalised analyte value extracted from the machine payload. */
interface SubmittedValue {
  uidKey: string;
  nameKey: string;
  displayKey: string;
  value: string;
  unit: string | null;
}

/**
 * EMI (External Machine Interface) service — the lab-analyzer compatibility layer
 * that reproduces the legacy EzHealthTrack `/emi` contract (CLAUDE.md: mirror the
 * reference implementation). A machine authenticates with a `TOKEN` header (an
 * active `LabAdapter.token`), which yields the tenant + branches + prefered tests;
 * there is no JWT, so all work runs inside `prisma.withTenant(adapter.tenantId)`.
 * Every submission is persisted as an `AdapterResult` audit row. Responses use the
 * flat legacy `{ s, m, … }` envelope (built by the controller via `@Res()`), never
 * the standard `{ success, data, meta }` wrapper.
 */
@Injectable()
export class EmiService {
  private readonly logger = new Logger(EmiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploads: UploadsService,
    private readonly adapterLogs: AdapterLogsService,
    private readonly tenantTimeZone: TenantTimeZoneService,
  ) {}

  /**
   * Record a lightweight `adapter_logs` transaction row for one EMI call so it
   * surfaces in the Adapter Logs support listing (Site Admin / Business Admin /
   * Branch Admin). Fire-and-forget via {@link AdapterLogsService.record}; never
   * blocks or fails the machine response. The legacy `s` code maps to the
   * numeric `statusCode` and a textual `status` (`SUCCESS` for 200/199, else
   * `FAILED`). The request payload is stored compactly (no base64 supplements)
   * and both payloads are length-capped.
   * @param adapter the authenticating adapter (tenant + token)
   * @param action which EMI operation (`ORDERS` / `SUBMIT_RESULT`)
   * @param sourceIp caller IP
   * @param request compact request summary (already stringified)
   * @param envelope the legacy `{ s, m, … }` response returned to the machine
   * @param branchId the resolved order's branch (null when not location-bound)
   */
  private recordAdapterLog(
    adapter: LabAdapter,
    action: AdapterAction,
    sourceIp: string | null,
    request: string,
    envelope: { s?: string } | null | undefined,
    branchId: string | null,
  ): void {
    const s = envelope?.s;
    const code = s !== undefined ? Number(s) : NaN;
    const ok = s === EMI.OK || s === EMI.EMPTY;
    this.adapterLogs.record({
      tenantId: adapter.tenantId,
      branchId,
      token: adapter.token,
      action,
      status: ok ? 'SUCCESS' : 'FAILED',
      statusCode: Number.isFinite(code) ? code : null,
      sourceIpAddress: sourceIp,
      request: this.capPayload(request),
      response: this.capPayload(JSON.stringify(envelope ?? {})),
    });
  }

  /** Cap a stored request/response payload so a huge machine body can't bloat the log row. */
  private capPayload(text: string): string {
    const MAX = 8000;
    return text.length > MAX ? `${text.slice(0, MAX)}… [truncated]` : text;
  }

  /**
   * Resolve the authenticating adapter from the raw `TOKEN` header value. Because
   * `lab_adapters` is RLS-scoped and no tenant context exists yet, the lookup runs
   * in a transaction that sets `app.adapter_token` so the dedicated token-lookup
   * policy (prisma/rls.sql) makes exactly the matching row visible. Only
   * `status: ONLINE` resolves — REPORT_ONLY and INACTIVE both reject an EMI
   * call identically (401 via the null return, same as before the tri-state
   * existed) since neither is wired for live instrument submission.
   * @param token the `TOKEN` header value (may be undefined/empty)
   * @returns the ONLINE adapter, or `null` when missing/unknown/not ONLINE
   */
  async resolveAdapterByToken(
    token: string | undefined,
  ): Promise<LabAdapter | null> {
    const value = token?.trim();
    if (!value) {
      return null;
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.adapter_token', ${value}, true)`;
        return tx.labAdapter.findFirst({
          where: {
            token: value,
            status: AdapterStatus.ONLINE,
            deletedAt: null,
          },
        });
      });
    } catch (e) {
      this.logger.error(
        `Adapter token lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /**
   * `GET /emi/orders` — return the order + patient + pending-test info for a
   * scanned **sample barcode**. In our system the scanned `specimen_id` is the
   * accession sample's `OrderSample.barcode`; the order and the scanned group's
   * tests are derived from it (mirrors the legacy `OrderSpecimenGroup` specimen-id
   * lookup — the tests are scoped to the scanned specimen group, not the whole
   * order).
   * @param adapter the authenticated adapter (tenant + branch scope)
   * @param specimenId the scanned id (= `OrderSample.barcode`)
   * @returns the legacy `{ s, orders: [...] }` envelope
   */
  async getOrders(
    adapter: LabAdapter,
    specimenId: string | undefined,
    sourceIp: string | null = null,
  ): Promise<EmiOrdersResponse> {
    const code = specimenId?.trim();
    let branchId: string | null = null;

    const envelope: EmiOrdersResponse = !code
      ? { s: EMI.BAD_REQUEST, m: 'Missing specimen id' }
      : await this.prisma.withTenant(adapter.tenantId, async (tx) => {
          const ctx = await this.resolveContext(tx, adapter);
          const resolved = await this.findOrderByBarcode(
            tx,
            adapter.tenantId,
            code,
          );
          if (!resolved) {
            return { s: EMI.BAD_REQUEST, m: 'Specimen id not found' };
          }
          const { order, selectedItems, scannedBranchId } = resolved;
          branchId = order.branchId;

          // Accession gate: don't expose the order/tests for result entry unless
          // the scanned sample group is accepted AND still active (a merely
          // Collected — or Halted/Errored/Repeat/Discarded/Returned — sample must
          // not flow into the machine workflow). Mirrors the submit gate below.
          if (!resolved.sampleReportable) {
            return { s: EMI.BAD_REQUEST, m: NOT_ACCEPTED_MESSAGE };
          }

          // Shared Tenant-MD provenance of every test on the order, so a test
          // processed at a different branch than the adapter is mapped on still
          // matches by its `sourceMasterLabTestId` (see `testMapped` tier 3).
          const masterByLabTestId = await this.resolveMasterTestIds(
            tx,
            this.collectOrderLabTestIds(order),
          );

          // Mapping gate (branch + lab test): reject the whole request up-front
          // when the adapter is authorised for NONE of the scanned order's
          // in-scope tests — i.e. none is a mapped test processed at a linked
          // branch. Keyed on THIS adapter's `LabAdapterBranch` / `LabAdapterTest`
          // mappings and the branch CURRENTLY processing each test, so an order
          // created at a linked Branch A but transferred to an unlinked Branch B
          // is rejected (Branch A's mapping never authorises Branch B). No order
          // row is exposed when this fires. A partially-mapped order (≥1 valid
          // test) passes and the per-test loop below still skips the rest.
          const rejection = this.adapterScopeRejection(
            this.evaluateAdapterScope(
              ctx,
              order,
              selectedItems,
              masterByLabTestId,
              scannedBranchId,
            ),
          );
          if (rejection) {
            return { s: EMI.BAD_REQUEST, m: rejection };
          }

          const tenant = await tx.tenant.findUnique({
            where: { id: adapter.tenantId },
            select: { name: true },
          });

          // ut_ids: for each mapped + still-fillable test on this order, the test's
          // display NAME plus each of its result-parameter NAMES (deduped) — the
          // legacy `getFormattedOrder` shape the analyzers are calibrated against
          // (they send these same strings back as `universal_test_id` on submit).
          const utIds: string[] = [];
          const pushUnique = (name: string | null | undefined): void => {
            const v = name?.trim();
            if (v && !utIds.includes(v)) {
              utIds.push(v);
            }
          };
          for (const item of order.items) {
            const members = selectedItems.get(item.id);
            if (!members) {
              continue; // this item isn't part of the scanned sample group
            }
            // A panel is a single OrderItem (`branchLabPanelId` set,
            // `branchLabTestId` null) whose member tests live on its reports as
            // `memberBranchLabTestId` (each a `BranchLabTest.id` — the key the
            // adapter is mapped on). Resolve per report so panel members are
            // expanded. A standalone item not yet accepted has no report, so fall
            // back to a single reportless unit to preserve the legacy
            // "pending test" behaviour (a panel pre-acceptance has no mapped id
            // there and contributes nothing, as before).
            const reports =
              item.labReports.length > 0 ? item.labReports : [null];
            for (const report of reports) {
              const mappedTestId =
                report?.memberBranchLabTestId ?? item.branchLabTestId;
              const sourceLabTestId =
                report?.labTestId ??
                item.branchLabTest?.sourceLabTestId ??
                null;

              // Test gate (branch-agnostic): is this one of the adapter's
              // prefered tests, matched by its tenant-level identity (so an order
              // created at a different branch than the adapter is mapped on still
              // matches)?
              if (
                !this.testMapped(ctx, {
                  branchLabTestId: mappedTestId,
                  sourceLabTestId,
                  masterLabTestId: sourceLabTestId
                    ? masterByLabTestId.get(sourceLabTestId)
                    : null,
                  testName: item.branchLabTest?.testName,
                  testCode: item.branchLabTest?.testCode,
                })
              ) {
                continue;
              }

              // Branch gate: only expose the test when the branch CURRENTLY
              // PROCESSING it is one this adapter serves. A report's branch is
              // rehomed to follow the specimen on an internal transfer, so it is
              // the processing branch — not the order-creation branch. A reportless
              // (not-yet-accepted) unit falls back to the scanned sample's branch.
              const processingBranchId = report
                ? report.branchId
                : scannedBranchId;
              if (!this.branchLinked(ctx, processingBranchId)) {
                continue;
              }

              if (report && !this.reportInScannedGroup(members, report)) {
                continue;
              }
              const fillable =
                !report ||
                (FILLABLE_STATUSES.has(report.status) && !report.isLocked);
              if (!fillable) {
                continue;
              }
              // Panel member has no `item.branchLabTest`; its display name is the
              // mapped test's name, resolved branch-agnostically by source id
              // (`preferedBySource`) and finally by the exact BranchLabTest id.
              pushUnique(
                item.branchLabTest?.testName ??
                  (sourceLabTestId
                    ? ctx.preferedBySource[sourceLabTestId]
                    : undefined) ??
                  (mappedTestId ? ctx.preferedTest[mappedTestId] : undefined),
              );
              const params = await this.resolveParams(
                tx,
                sourceLabTestId,
                item,
              );
              for (const p of params) {
                pushUnique(p.parameterName);
              }
            }
          }

          const doctor = order.referredByDoctor;
          const doctorName = doctor
            ? [doctor.firstName, doctor.lastName]
                .filter(Boolean)
                .join(' ')
                .trim()
            : '';

          const row: EmiOrderRow = {
            specimen_id: code,
            order_date: toEpochSeconds(order.orderDate),
            patient_id: order.patient.umId ?? order.patient.id,
            patient_name: order.patient.firstName,
            patient_surname: order.patient.lastName ?? '',
            birth_date: toEpochSeconds(order.patient.dateOfBirth),
            patient_gender: genderInitial(order.patient.gender),
            admission_number: order.orderCode,
            sender_organization: tenant?.name ?? '',
            sender_doctor: doctorName,
            ut_ids: utIds,
          };

          return { s: EMI.OK, orders: [row] };
        });

    this.recordAdapterLog(
      adapter,
      AdapterAction.ORDERS,
      sourceIp,
      JSON.stringify({ specimen_id: code ?? specimenId ?? null }),
      envelope,
      branchId,
    );
    return envelope;
  }

  /**
   * `POST /emi/submitResult` — fill the machine's result values onto the order's
   * reports. Mirrors the legacy `AdapterResult::processAdapterResult`: only
   * fillable, adapter-mapped reports are updated (value written with
   * `source = ADAPTER`, report moved to `SAVED`); non-fillable/unmapped reports
   * are skipped with a `report_log` note. Never approves/publishes — human
   * sign-off is unchanged. Always writes an `AdapterResult` audit row.
   * @param adapter the authenticated adapter
   * @param body the (leniently parsed) machine payload
   * @param sourceIp the caller IP (for the audit row)
   * @returns the legacy submit envelope
   */
  async submitResult(
    adapter: LabAdapter,
    body: SubmitResultBody,
    sourceIp: string | null,
  ): Promise<EmiSubmitResponse> {
    const testResults = Array.isArray(body.test_results)
      ? body.test_results
      : [];
    const supplements = Array.isArray(body.test_result_suplement)
      ? body.test_result_suplement
      : [];
    const emiCode = this.emiStatusCode(body, testResults);

    // Captured from inside the tx so histogram images upload to S3 AFTER it
    // commits — never hold the interactive tx open across slow network I/O (its
    // 5s timeout would roll back the fill).
    const filledReportIds: string[] = [];
    let filledOrderCode = '';
    let loggedBranchId: string | null = null;

    // The lab's own time zone, for the "sent at" time in an Audit Trail line. Read before the transaction (a separate connection);
    // a failed read must never fail the machine's result, so it falls back to UTC.
    const labTimezone = await this.tenantTimeZone
      .getTimeZone(adapter.tenantId)
      .catch(() => 'UTC');

    const envelope = await this.prisma.withTenant(
      adapter.tenantId,
      async (tx) => {
        const ctx = await this.resolveContext(tx, adapter);
        // `tube_no` is the scanned sample barcode (the analyzer echoes back the
        // same specimen id it received from `/emi/orders`).
        const code = body.tube_no?.trim() ?? '';
        const resolved = code
          ? await this.findOrderByBarcode(tx, adapter.tenantId, code)
          : null;
        const order = resolved?.order ?? null;
        const selectedItems =
          resolved?.selectedItems ?? new Map<string, Set<string | null>>();
        const sampleReportable = resolved?.sampleReportable ?? false;
        loggedBranchId = order?.branchId ?? null;

        // Common audit-row writer (one row per submission).
        const writeAudit = (
          orderId: string | null,
          branchId: string | null,
          updateTestStatus: string | null,
        ): Promise<unknown> =>
          tx.adapterResult.create({
            data: {
              tenantId: adapter.tenantId,
              branchId,
              orderId,
              tokenId: adapter.token,
              adapterId: adapter.id,
              adapterCode: ctx.equipmentCode,
              equipmentId: adapter.equipmentId,
              tubeInformationId: toAuditString(body.tube_information_id),
              tubeNo: toAuditString(body.tube_no),
              originalTubeNo: toAuditString(body.original_tube_no),
              specimenType: toAuditString(body.specimen_type),
              resultDate: toAuditString(body.result_date),
              sent: toAuditString(body.sent),
              sentDate: toAuditString(body.sent_date),
              status: toAuditString(body.status),
              localDbStatus: toAuditString(body.local_db_status),
              comment: toAuditString(body.comment),
              testResults: testResults as unknown as Prisma.InputJsonValue,
              testResultSupplement:
                supplements as unknown as Prisma.InputJsonValue,
              emiStatus: emiCode,
              updateTestStatus,
              sourceIp,
            },
          });

        // Order not found.
        if (!order) {
          await writeAudit(null, null, UPDATE_TEST_STATUS.ORDER_NOT_FOUND);
          return {
            s: EMI.OK,
            m: 'Result added successfully',
            emi_status: this.emiStatusLabel(emiCode),
            test_status: 'Order not found.',
            prefered_test: ctx.preferedTest,
            unique_test_ids: {},
          };
        }

        // Order already closed (our terminal state is CANCELLED; per-report
        // fillability guards the rest — a completed order's reports are APPROVED/
        // PUBLISHED and therefore not fillable below).
        if (order.status === OrderStatus.CANCELLED) {
          await writeAudit(
            order.id,
            order.branchId,
            UPDATE_TEST_STATUS.ALREADY_COMPLETE,
          );
          return {
            s: EMI.OK,
            m: 'Result added successfully',
            emi_status: this.emiStatusLabel(emiCode),
            test_status: 'Test already marked as complete',
            prefered_test: ctx.preferedTest,
            unique_test_ids: {},
          };
        }

        // Accession acceptance gate: results may only be filled onto a sample the
        // Accession module has accepted AND that is still active in the workflow
        // (REPORTABLE_SAMPLE_STATUSES). A Collected-only sample — or one that was
        // accepted but is now Halted / Errored / Repeat / Discarded / Returned —
        // is rejected here: the same rule that keeps it out of Technician
        // Reporting, now enforced at the LIS/backend level instead of relying on
        // frontend visibility alone.
        if (!sampleReportable) {
          await writeAudit(
            order.id,
            order.branchId,
            UPDATE_TEST_STATUS.NOT_ACCEPTED,
          );
          return {
            s: EMI.OK,
            m: 'Result added successfully',
            emi_status: this.emiStatusLabel(emiCode),
            test_status: NOT_ACCEPTED_MESSAGE,
            prefered_test: ctx.preferedTest,
            unique_test_ids: {},
          };
        }

        // Shared Tenant-MD provenance of every test on the order, so a test
        // processed at a different branch than the adapter is mapped on still
        // matches by its `sourceMasterLabTestId` (see `testMapped` tier 3).
        const masterByLabTestId = await this.resolveMasterTestIds(
          tx,
          this.collectOrderLabTestIds(order),
        );

        // Mapping gate (branch + lab test): reject BEFORE any write when the
        // adapter is authorised for NONE of the scanned order's in-scope tests —
        // i.e. none is a mapped test processed at a linked branch. Keyed on THIS
        // adapter's branch/test mappings and the branch CURRENTLY processing each
        // test, so an order created at a linked Branch A but transferred to an
        // unlinked Branch B is rejected (Branch A's mapping never authorises
        // Branch B). Per requirement, NO records are written on this failure — the
        // rejection returns before `writeAudit`, so no `AdapterResult` row and no
        // report/value mutation occur. A partially-mapped order (≥1 valid test)
        // passes and the per-report loop below still skips the unmapped rest.
        const rejection = this.adapterScopeRejection(
          this.evaluateAdapterScope(
            ctx,
            order,
            selectedItems,
            masterByLabTestId,
            resolved?.scannedBranchId ?? null,
          ),
        );
        if (rejection) {
          return {
            s: EMI.BAD_REQUEST,
            m: rejection,
            emi_status: this.emiStatusLabel(emiCode),
            test_status: rejection,
            prefered_test: ctx.preferedTest,
            unique_test_ids: {},
          };
        }

        const submitted = this.normaliseSubmitted(testResults);
        if (submitted.length === 0) {
          await writeAudit(
            order.id,
            order.branchId,
            UPDATE_TEST_STATUS.MISSING_VALUES,
          );
          return {
            s: EMI.OK,
            m: 'Result added successfully',
            emi_status: this.emiStatusLabel(emiCode),
            test_status: 'No test result submitted',
            prefered_test: ctx.preferedTest,
            unique_test_ids: {},
          };
        }

        const now = new Date();
        const enteredAt = parseResultDate(body.result_date) ?? now;
        const log: EmiReportLog[] = [];
        let updatedCount = 0;

        // W7: lock every report of this order (order row, then reports by id: the shared lock order), THEN read each report's
        // status and lock flag. The order was loaded before the lock, so a Submit / Validate that committed in between would
        // otherwise be invisible here: the machine would overwrite the value of a report that is already submitted and move
        // it back to Saved. Anything that changed while we waited is seen in `fresh`, and the loop below uses it.
        const fresh = await lockAndReadReports(
          tx,
          adapter.tenantId,
          order.items.flatMap((i) => i.labReports.map((r) => r.id)),
        );

        // Each item now carries one report (non-panel/grandfathered-panel) or
        // several (one per member test, for a panel created after the
        // per-member-test breakdown shipped) — loop every report, not just
        // the first, so a multi-report panel item still gets one log line
        // and one fill attempt per member test instead of silently only
        // handling the first.
        for (const item of order.items) {
          const members = selectedItems.get(item.id);
          for (const loaded of item.labReports) {
            // The report as it is NOW (after the lock), not as it was when the order was loaded. A report that vanished while we
            // waited (soft-deleted) is treated as not fillable.
            const live = fresh.get(loaded.id);
            const report = {
              ...loaded,
              status: live?.status ?? loaded.status,
              isLocked: live ? live.isLocked : true,
            };
            // For a panel member report, `memberBranchLabTestId` is the mapped
            // BranchLabTest id; for a standalone report it's null and the item's
            // own `branchLabTestId` applies. `labTestId` is the branch-agnostic
            // tenant source identity recorded on the report.
            const mappedTestId =
              report.memberBranchLabTestId ?? item.branchLabTestId;
            const sourceLabTestId = report.labTestId;
            const memberName =
              (mappedTestId != null
                ? ctx.preferedTest[mappedTestId]
                : undefined) ??
              (sourceLabTestId != null
                ? ctx.preferedBySource[sourceLabTestId]
                : undefined);
            const reportName =
              item.branchLabTest?.testName ??
              memberName ??
              item.branchLabPanel?.panelName ??
              '';
            const base: EmiReportLog = {
              report_id: report.id,
              report_name: reportName,
              status: report.status,
              before_report_status: report.status,
              available_branches: ctx.branchIds,
              // The branch CURRENTLY processing this report (rehomed on transfer).
              branch_id: report.branchId,
              fill_status: '',
            };

            // Not fillable (terminal status / locked).
            if (!FILLABLE_STATUSES.has(report.status) || report.isLocked) {
              log.push({
                ...base,
                fill_status: 'Not filled due to report status is not pending.',
              });
              continue;
            }

            // View-only: this report's sample was sent to another branch and has
            // not been received yet. The scanned barcode group can still hold a
            // reportable sibling sample, so check the report itself.
            if (await isReportSentOut(tx, adapter.tenantId, report)) {
              log.push({
                ...base,
                fill_status:
                  'Not filled because the sample was sent to another branch.',
              });
              continue;
            }

            // Branch gate: results may only be filled onto a test the adapter is
            // authorised for AT THE BRANCH CURRENTLY PROCESSING IT. `report.branchId`
            // follows the specimen on an internal transfer (rehomed), so an order
            // created at a linked branch but transferred to an UNLINKED one — and
            // the reverse — is handled here, not by the order-creation branch.
            if (!this.branchLinked(ctx, report.branchId)) {
              log.push({
                ...base,
                fill_status: `${reportName} not processed at a branch linked to this adapter`,
              });
              continue;
            }

            // Not one of the adapter's prefered (mapped) tests, or not part of
            // the scanned specimen group. The test gate is branch-agnostic (by
            // tenant source identity) so a transferred test still matches. (Legacy
            // narrows `preferedTest` to the scanned group's tests, so a non-group
            // test lands in this same "Not in prefered test list" branch.)
            if (
              !this.testMapped(ctx, {
                branchLabTestId: mappedTestId,
                sourceLabTestId,
                masterLabTestId: sourceLabTestId
                  ? masterByLabTestId.get(sourceLabTestId)
                  : null,
                testName: item.branchLabTest?.testName,
                testCode: item.branchLabTest?.testCode,
              }) ||
              !members ||
              !this.reportInScannedGroup(members, report)
            ) {
              log.push({
                ...base,
                fill_status: `${reportName} Not in prefered test list`,
              });
              continue;
            }

            const params = await this.resolveParams(tx, report.labTestId, item);
            // A panel member has no `item.branchLabTest`; give matchValues the
            // member's name so the single-analyte name fallback still works.
            const testForMatch =
              item.branchLabTest ??
              (memberName
                ? { testCode: memberName, testName: memberName }
                : null);
            const matches = this.matchValues(params, submitted, testForMatch);
            if (matches.length === 0) {
              log.push({
                ...base,
                fill_status: 'No matching result value for this report',
              });
              continue;
            }

            // First, the guarded status write. The report was locked and re-read above and is still fillable, so this cannot move
            // a Submitted / Validated report back to Saved; the status in the WHERE is a second guard. If it ever matches nothing,
            // the report is skipped BEFORE any value is written, so a report that moved on is never half-filled.
            const moved = await tx.labReport.updateMany({
              where: {
                id: report.id,
                tenantId: adapter.tenantId,
                status: { in: [...FILLABLE_STATUSES] },
                isLocked: false,
              },
              data: {
                status: LabReportStatus.SAVED,
                savedAt: now,
                savedBy: adapter.id,
              },
            });
            if (moved.count === 0) {
              log.push({
                ...base,
                fill_status: 'Not filled due to report status is not pending.',
              });
              continue;
            }

            // A value a technician typed by hand may be replaced by the machine while the report is still fillable (the existing
            // behaviour, kept). Remember which ones, so the replacement is written to the report's history (W7).
            const replacedManual = await this.findManualValuesToReplace(
              tx,
              adapter.tenantId,
              report.id,
              params,
              matches,
            );

            // A report that was validated before (it was reopened with Edit Report) says something to whoever already received
            // it, so what the machine changes on it must stay provable. Keep its readings as they are now; the changes are
            // written to the history below, only once the values and the recalculation have been written in this transaction.
            const validatedBefore = !!live?.validatedAt;
            const readingsBefore = validatedBefore
              ? await tx.labReportResultValue.findMany({
                  where: {
                    labReportId: report.id,
                    tenantId: adapter.tenantId,
                    deletedAt: null,
                  },
                  select: AUDITED_READING_SELECT,
                })
              : [];

            for (const match of matches) {
              await tx.labReportResultValue.upsert({
                where: {
                  labReportId_resultParamId: {
                    labReportId: report.id,
                    resultParamId: match.resultParamId,
                  },
                },
                create: {
                  tenantId: adapter.tenantId,
                  labReportId: report.id,
                  resultParamId: match.resultParamId,
                  observed1: match.value,
                  unit: match.unit,
                  source: ResultValueSource.ADAPTER,
                  enteredAt,
                  enteredBy: adapter.id,
                },
                update: {
                  observed1: match.value,
                  unit: match.unit,
                  source: ResultValueSource.ADAPTER,
                  enteredAt,
                  enteredBy: adapter.id,
                  deletedAt: null,
                },
              });
            }

            // A value the machine just sent may be an input of a calculated parameter (e.g. P3 = P1 * P2 + 500): re-derive
            // it now, in the same transaction, so the stored value, the report view, print and approval never show the
            // number it had before the machine's new result. (Before, only a technician's Save recalculated.) A calculated
            // value the technician overrode by hand, or one this machine sent itself, is left as it is.
            if (report.labTestId) {
              await recomputeAfterMachineValues(tx, {
                labReportId: report.id,
                tenantId: adapter.tenantId,
                labTestId: report.labTestId,
                adapterId: adapter.id,
                sentParamIds: new Set(matches.map((m) => m.resultParamId)),
                now,
              });
            }

            for (const r of replacedManual) {
              await tx.labReportHistory.create({
                data: {
                  tenantId: adapter.tenantId,
                  labReportId: report.id,
                  fromStatus: report.status,
                  toStatus: LabReportStatus.SAVED,
                  action: 'ANALYZER_REPLACED_MANUAL_VALUE',
                  actorId: adapter.id,
                  notes: `${r.parameterName}: the value typed by the technician (${r.before}) was replaced by the analyzer's value (${r.after})`,
                },
              });
            }

            // The analyzer's changes to a report validated before: one entry per parameter whose value actually changed (a
            // value the analyzer sent, or a calculated value that moved because one of its inputs changed). A typed value the
            // analyzer replaced already has its entry above and is not written twice; an unchanged value writes nothing.
            if (validatedBefore) {
              const readingsAfter = await tx.labReportResultValue.findMany({
                where: {
                  labReportId: report.id,
                  tenantId: adapter.tenantId,
                  deletedAt: null,
                },
                select: AUDITED_READING_SELECT,
              });
              const changes = diffReadings(
                readingsBefore,
                readingsAfter,
                new Set(replacedManual.map((r) => r.resultParamId)),
              );
              if (changes.length > 0) {
                const names = new Map(
                  (
                    await tx.labTestResultParam.findMany({
                      where: {
                        id: { in: changes.map((c) => c.resultParamId) },
                      },
                      select: { id: true, parameterName: true },
                    })
                  ).map((p) => [p.id, p.parameterName]),
                );
                const analyzer = {
                  name: adapter.name,
                  sentAt: formatMomentForAudit(enteredAt, labTimezone),
                };
                for (const change of changes) {
                  await tx.labReportHistory.create({
                    data: {
                      tenantId: adapter.tenantId,
                      labReportId: report.id,
                      fromStatus: report.status,
                      toStatus: LabReportStatus.SAVED,
                      action: ANALYZER_RESULT_CHANGED_AFTER_VALIDATION_ACTION,
                      actorId: adapter.id,
                      notes: describeAnalyzerChangeAfterValidation(
                        change,
                        names.get(change.resultParamId) ?? change.resultParamId,
                        analyzer,
                      ),
                    },
                  });
                }
              }
            }

            updatedCount += 1;
            filledReportIds.push(report.id);
            filledOrderCode = order.orderCode;
            log.push({
              ...base,
              status: LabReportStatus.SAVED,
              fill_status: 'Report filled',
            });
          }
        }

        const reportLog = {
          order_id: order.orderCode,
          datetime: this.formatDateTime(now),
          log,
        };

        if (updatedCount > 0) {
          // Success path: audit row with no error status.
          await writeAudit(order.id, order.branchId, null);
          return {
            s: EMI.OK,
            m: 'Result updated successfully',
            emi_status: this.emiStatusLabel(emiCode),
            test_status: `${updatedCount} test updated`,
            report_log: reportLog,
            prefered_test: ctx.preferedTest,
            unique_test_ids: {},
          };
        }

        await writeAudit(
          order.id,
          order.branchId,
          UPDATE_TEST_STATUS.TOKEN_MISMATCH,
        );
        return {
          s: EMI.OK,
          m: 'Result added successfully',
          emi_status: this.emiStatusLabel(emiCode),
          test_status: 'no test match found for requested token',
          report_log: reportLog,
          prefered_test: ctx.preferedTest,
          unique_test_ids: {},
        };
      },
    );

    // Persist the analyzer's histogram images (base64) to S3 and link them to the
    // filled report(s). Outside the tx; failures are logged, never fatal.
    if (filledReportIds.length > 0 && supplements.length > 0) {
      await this.saveHistograms(
        adapter,
        filledOrderCode,
        filledReportIds,
        supplements,
      );
    }

    this.recordAdapterLog(
      adapter,
      AdapterAction.SUBMIT_RESULT,
      sourceIp,
      JSON.stringify({
        tube_no: body.tube_no ?? null,
        test_results: testResults,
      }),
      envelope,
      loggedBranchId,
    );
    return envelope;
  }

  /**
   * Upload the analyzer's histogram images (base64 data-URIs) to S3 and link each
   * as a `LabReportAttachment` on every report filled in this submission. Runs
   * AFTER the fill transaction (S3 I/O must not block it). Each image is
   * independent: a decode/S3 failure is logged and skipped — it never fails the
   * already-committed result fill (e.g. `UploadNotConfiguredException` when AWS
   * credentials are unset).
   */
  private async saveHistograms(
    adapter: LabAdapter,
    orderCode: string,
    reportIds: string[],
    supplements: EmiTestResultSupplement[],
  ): Promise<void> {
    // 1. Decode + upload each image (no DB tx held during network I/O).
    const uploaded: Array<{ type: string; url: string; ext: string }> = [];
    for (const [i, s] of supplements.entries()) {
      const decoded = parseDataUri(s?.data);
      if (!decoded) {
        continue;
      }
      const rawType = typeof s?.type === 'string' ? s.type.trim() : '';
      const type = rawType || `image-${i + 1}`;
      try {
        const { url } = await this.uploads.uploadBuffer(
          decoded.buffer,
          decoded.contentType,
          decoded.ext,
          adapter.tenantId,
        );
        uploaded.push({ type, url, ext: decoded.ext });
      } catch (e) {
        this.logger.error(
          `EMI histogram upload failed (${type}): ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    if (uploaded.length === 0) {
      return;
    }

    // 2. Link them to the filled report(s) in one short tenant transaction.
    const codePart = orderCode ? `${orderCode}-` : '';
    try {
      await this.prisma.withTenant(adapter.tenantId, async (tx) => {
        for (const reportId of reportIds) {
          for (const img of uploaded) {
            await tx.labReportAttachment.create({
              data: {
                tenantId: adapter.tenantId,
                labReportId: reportId,
                kind: 'image',
                fileUrl: img.url,
                fileName: `${codePart}${img.type}${img.ext}`,
                notes: `${img.type} histogram`,
                uploadedBy: adapter.id,
              },
            });
          }
        }
      });
    } catch (e) {
      this.logger.error(
        `EMI histogram attach failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────────────

  /** Resolve the adapter's branches, mapped tests, and equipment code. */
  private async resolveContext(
    tx: Prisma.TransactionClient,
    adapter: LabAdapter,
  ): Promise<AdapterContext> {
    const [branchRows, testRows, equipment] = await Promise.all([
      tx.labAdapterBranch.findMany({
        where: {
          labAdapterId: adapter.id,
          tenantId: adapter.tenantId,
          deletedAt: null,
        },
        select: { branchId: true },
      }),
      tx.labAdapterTest.findMany({
        where: {
          labAdapterId: adapter.id,
          tenantId: adapter.tenantId,
          deletedAt: null,
        },
        select: { branchLabTestId: true },
      }),
      tx.equipment.findFirst({
        where: { id: adapter.equipmentId, deletedAt: null },
        select: { code: true },
      }),
    ]);

    const mappedTestIds = new Set(testRows.map((t) => t.branchLabTestId));
    const mappedSourceLabTestIds = new Set<string>();
    const mappedMasterTestIds = new Set<string>();
    const mappedTestKeys = new Set<string>();
    const preferedTest: Record<string, string> = {};
    const preferedBySource: Record<string, string> = {};
    if (mappedTestIds.size > 0) {
      const tests = await tx.branchLabTest.findMany({
        where: {
          id: { in: [...mappedTestIds] },
          tenantId: adapter.tenantId,
          deletedAt: null,
        },
        select: {
          id: true,
          testName: true,
          testCode: true,
          sourceLabTestId: true,
        },
      });
      for (const t of tests) {
        preferedTest[t.id] = t.testName;
        if (t.sourceLabTestId) {
          mappedSourceLabTestIds.add(t.sourceLabTestId);
          preferedBySource[t.sourceLabTestId] = t.testName;
        }
        const nameKey = matchKey(t.testName);
        if (nameKey) mappedTestKeys.add(nameKey);
        const codeKey = matchKey(t.testCode);
        if (codeKey) mappedTestKeys.add(codeKey);
      }
      // Resolve the shared Tenant-MD provenance of each mapped test so a test
      // transferred to (and processed at) a DIFFERENT branch still matches: both
      // branches' per-branch MD copies share `sourceMasterLabTestId`.
      const masterIds = await this.resolveMasterTestIds(tx, [
        ...mappedSourceLabTestIds,
      ]);
      for (const id of masterIds.values()) {
        if (id) mappedMasterTestIds.add(id);
      }
    }

    return {
      branchIds: branchRows.map((b) => b.branchId),
      mappedTestIds,
      mappedSourceLabTestIds,
      mappedMasterTestIds,
      mappedTestKeys,
      preferedTest,
      preferedBySource,
      equipmentCode: equipment?.code ?? null,
    };
  }

  /**
   * Evaluate whether the scanned order carries at least one test THIS adapter is
   * authorised to handle — a test that is **mapped** to the adapter
   * (`LabAdapterTest`) AND processed at a **linked** branch (`LabAdapterBranch`).
   * It iterates the same in-scope units (expanded panel-member reports, with a
   * reportless fallback) and reuses the exact per-test gates ({@link branchLinked},
   * {@link testMapped}) as the fill/listing loops, so the up-front mapping
   * validation can never diverge from what those loops would actually process.
   *
   * Returned flags feed {@link adapterScopeRejection}:
   * - `hasMappedAtLinkedBranch` — ≥1 in-scope test is both mapped and at a linked
   *   branch (the request is authorised; proceed).
   * - `hasLinkedBranch` — ≥1 in-scope test is processed at a linked branch
   *   (distinguishes a branch-mapping failure from a test-mapping failure).
   * - `hasCandidate` — ≥1 in-scope unit existed at all.
   *
   * @param ctx the adapter's resolved mappings (branches + mapped-test identity)
   * @param order the resolved order graph
   * @param selectedItems per-item member `labTestId` sets carried by the scanned group
   * @param masterByLabTestId per-branch MD id → shared Tenant-MD provenance
   * @param scannedBranchId branch of the sample carrying the scanned barcode
   *   (branch-gate fallback for a not-yet-accepted, reportless unit)
   */
  private evaluateAdapterScope(
    ctx: AdapterContext,
    order: EmiOrder,
    selectedItems: Map<string, Set<string | null>>,
    masterByLabTestId: Map<string, string | null>,
    scannedBranchId: string | null,
  ): {
    hasMappedAtLinkedBranch: boolean;
    hasLinkedBranch: boolean;
    hasCandidate: boolean;
  } {
    let hasMappedAtLinkedBranch = false;
    let hasLinkedBranch = false;
    let hasCandidate = false;

    for (const item of order.items) {
      const members = selectedItems.get(item.id);
      if (!members) {
        continue; // this item isn't part of the scanned sample group
      }
      const reports = item.labReports.length > 0 ? item.labReports : [null];
      for (const report of reports) {
        if (report && !this.reportInScannedGroup(members, report)) {
          continue;
        }
        hasCandidate = true;

        const mappedTestId =
          report?.memberBranchLabTestId ?? item.branchLabTestId;
        const sourceLabTestId =
          report?.labTestId ?? item.branchLabTest?.sourceLabTestId ?? null;
        // Branch currently processing this test (rehomed on transfer); a
        // reportless unit falls back to the scanned sample's branch.
        const processingBranchId = report ? report.branchId : scannedBranchId;

        const branchOk = this.branchLinked(ctx, processingBranchId);
        const testOk = this.testMapped(ctx, {
          branchLabTestId: mappedTestId,
          sourceLabTestId,
          masterLabTestId: sourceLabTestId
            ? masterByLabTestId.get(sourceLabTestId)
            : null,
          testName: item.branchLabTest?.testName,
          testCode: item.branchLabTest?.testCode,
        });

        if (branchOk) {
          hasLinkedBranch = true;
        }
        if (branchOk && testOk) {
          hasMappedAtLinkedBranch = true;
        }
      }
    }

    return { hasMappedAtLinkedBranch, hasLinkedBranch, hasCandidate };
  }

  /**
   * Turn an {@link evaluateAdapterScope} result into the up-front mapping-gate
   * rejection message, or `null` when the request is authorised (≥1 mapped test at
   * a linked branch). When nothing is authorised, the message distinguishes the
   * two failure modes so the machine operator gets a clear reason:
   * - no in-scope test is at a linked branch → {@link BRANCH_NOT_LINKED_MESSAGE}
   *   (the requesting/processing branch isn't registered with this adapter);
   * - a branch IS linked but no in-scope test is mapped → {@link TEST_NOT_LINKED_MESSAGE}.
   * @param scope the flags from {@link evaluateAdapterScope}
   * @returns the rejection message, or `null` to proceed
   */
  private adapterScopeRejection(scope: {
    hasMappedAtLinkedBranch: boolean;
    hasLinkedBranch: boolean;
    hasCandidate: boolean;
  }): string | null {
    if (scope.hasMappedAtLinkedBranch) {
      return null;
    }
    return scope.hasLinkedBranch
      ? TEST_NOT_LINKED_MESSAGE
      : BRANCH_NOT_LINKED_MESSAGE;
  }

  /**
   * Whether a branch is one the adapter serves — the core authorisation check for
   * requirement "LIS access depends on the branch currently processing the test".
   * An adapter with **no** branch mapping is treated as unrestricted (legacy
   * semantics — the old sample lookup only filtered when `branchIds.length > 0`),
   * and a `null` (tenant-level, branch-less) report is universally visible, as the
   * old lookup explicitly included null-branch samples.
   * @param ctx the adapter context (its mapped branch ids)
   * @param branchId the branch currently processing the test (`LabReport.branchId`)
   */
  private branchLinked(ctx: AdapterContext, branchId: string | null): boolean {
    if (ctx.branchIds.length === 0) {
      return true;
    }
    if (branchId === null) {
      return true;
    }
    return ctx.branchIds.includes(branchId);
  }

  /**
   * Whether a report's test is one the adapter is configured to report, matched
   * **branch-agnostically**. An order created at branch X carries X's
   * `BranchLabTest` id (and X's per-branch Master Data `sourceLabTestId`), while an
   * adapter mapped at branch Y carries Y's — different rows for the same logical
   * test — so those ids only match same-branch. The moment a specimen is transferred
   * to another branch for processing, the match must fall back to a shared identity.
   * Matching precedence (any hit = mapped):
   * 1. exact `BranchLabTest.id` (same-branch fast path, unchanged behaviour);
   * 2. per-branch source `LabTest` id (`report.labTestId` ↔
   *    `BranchLabTest.sourceLabTestId`) — same-branch only (MD is per-branch);
   * 3. **shared Tenant-MD provenance** (`sourceMasterLabTestId`) — the reliable
   *    CROSS-branch identity: both branches' MD copies synced from one Tenant MD
   *    test share it, independent of any per-branch rename;
   * 4. normalised test name / code key — final fallback for tests with no shared
   *    provenance (e.g. independently hand-created at each branch with the same name).
   * @param ctx the adapter context (its mapped-test identity sets)
   * @param t the candidate test's ids/labels pulled from the report + order item
   */
  private testMapped(
    ctx: AdapterContext,
    t: {
      branchLabTestId: string | null;
      sourceLabTestId: string | null;
      masterLabTestId?: string | null;
      testName?: string | null;
      testCode?: string | null;
    },
  ): boolean {
    if (t.branchLabTestId != null && ctx.mappedTestIds.has(t.branchLabTestId)) {
      return true;
    }
    if (
      t.sourceLabTestId != null &&
      ctx.mappedSourceLabTestIds.has(t.sourceLabTestId)
    ) {
      return true;
    }
    if (
      t.masterLabTestId != null &&
      ctx.mappedMasterTestIds.has(t.masterLabTestId)
    ) {
      return true;
    }
    const nameKey = matchKey(t.testName);
    if (nameKey && ctx.mappedTestKeys.has(nameKey)) {
      return true;
    }
    const codeKey = matchKey(t.testCode);
    return !!codeKey && ctx.mappedTestKeys.has(codeKey);
  }

  /**
   * Batch-resolve per-branch Master Data `LabTest` ids to their shared Tenant-MD
   * provenance (`sourceMasterLabTestId`). Used to match a report's test to the
   * adapter's mapped tests across branches (see {@link testMapped}, tier 3). Returns
   * a `Map<labTestId, sourceMasterLabTestId | null>` — `null` for a hand-created MD
   * test with no Tenant-MD source. An empty input yields an empty map (no query).
   * @param tx tenant-scoped transaction client
   * @param labTestIds the per-branch MD `LabTest` ids to resolve
   */
  private async resolveMasterTestIds(
    tx: Prisma.TransactionClient,
    labTestIds: string[],
  ): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const ids = [...new Set(labTestIds.filter((id): id is string => !!id))];
    if (ids.length === 0) {
      return out;
    }
    const rows = await tx.labTest.findMany({
      where: { id: { in: ids } },
      select: { id: true, sourceMasterLabTestId: true },
    });
    for (const r of rows) {
      out.set(r.id, r.sourceMasterLabTestId);
    }
    return out;
  }

  /**
   * Every per-branch Master Data `LabTest` id referenced by an order's items — each
   * report's `labTestId` plus each standalone item's `branchLabTest.sourceLabTestId`
   * (the reportless-fallback source). Fed to {@link resolveMasterTestIds} so the
   * shared Tenant-MD provenance can be resolved in one batch per EMI call.
   */
  private collectOrderLabTestIds(order: EmiOrder): string[] {
    const ids: string[] = [];
    for (const item of order.items) {
      if (item.branchLabTest?.sourceLabTestId) {
        ids.push(item.branchLabTest.sourceLabTestId);
      }
      for (const report of item.labReports) {
        if (report.labTestId) {
          ids.push(report.labTestId);
        }
      }
    }
    return ids;
  }

  /**
   * Resolve an order from a scanned **sample barcode** (the specimen id the
   * analyzer sends), tenant-scoped (branch authorisation is enforced per test by
   * the callers, not here — see the doc below). Mirrors the
   * legacy `OrderSpecimenGroup::getFranchiseLatestGroupBySpecimenId`: the barcode
   * identifies a sample group — one-or-more `OrderSample` rows sharing that
   * `barcode` (Accession assigns one shared barcode per grouping bucket) — from
   * which the parent order and the specific order items carried by the group are
   * derived. Samples never group across orders, so the most-recent sample's order
   * is taken and only that order's items are collected into `selectedItemIds`.
   * @param tx active Prisma transaction client (already tenant-scoped)
   * @param tenantId tenant scope
   * @param barcode the scanned sample barcode (= `OrderSample.barcode`)
   * @returns the order + the per-item member `labTestId` sets carried by the
   *   scanned group (see {@link ResolvedSampleOrder}), or `null` when no active
   *   sample carries the barcode in the tenant
   *
   * The order is resolved **tenant-wide**, deliberately NOT filtered by the
   * adapter's branches: the barcode only ever lives on the origin sample (the
   * internal-transfer clone is created barcode-less), so filtering here would hide
   * a specimen the moment it was transferred to another branch — the exact bug
   * being fixed. Adapter-branch authorisation is instead enforced per test, on the
   * branch **currently processing** it (`LabReport.branchId`), in the callers.
   */
  private async findOrderByBarcode(
    tx: Prisma.TransactionClient,
    tenantId: string,
    barcode: string,
  ): Promise<ResolvedSampleOrder | null> {
    const samples = await tx.orderSample.findMany({
      where: { barcode, tenantId, deletedAt: null },
      select: {
        orderId: true,
        branchId: true,
        // `status` drives the LIS result gate — only an accepted-and-still-active
        // sample is reportable (see `sampleReportable` below).
        status: true,
        tests: {
          where: { deletedAt: null },
          select: { orderItemId: true, labTestId: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (samples.length === 0) {
      return null;
    }

    // A barcode belongs to one order's sample group (Accession never groups
    // across orders — Critical Rule #1); take the most-recent sample's order and
    // collect, per order item, the member `labTestId`s carried by every sample of
    // that order sharing this barcode. The per-item member set is what narrows a
    // panel (one OrderItem, many member-test reports) to just the scanned tests.
    const orderId = samples[0]!.orderId;
    const scannedBranchId = samples[0]!.branchId;
    const selectedItems = new Map<string, Set<string | null>>();
    // The scanned group is reportable when any of its samples is accepted AND
    // still active (a REPORTABLE_SAMPLE_STATUSES status). Collected-only samples,
    // and once-accepted samples now Halted / Errored / Repeat / Discarded /
    // Returned, leave this false, gating result entry in the callers.
    let sampleReportable = false;
    for (const sample of samples) {
      if (sample.orderId !== orderId) {
        continue;
      }
      if (REPORTABLE_SAMPLE_STATUSES.has(sample.status)) {
        sampleReportable = true;
      }
      for (const test of sample.tests) {
        const members =
          selectedItems.get(test.orderItemId) ?? new Set<string | null>();
        members.add(test.labTestId);
        selectedItems.set(test.orderItemId, members);
      }
    }

    const order = await tx.order.findFirst({
      where: { id: orderId, tenantId, deletedAt: null },
      include: ORDER_INCLUDE,
    });
    if (!order) {
      return null;
    }
    return { order, selectedItems, sampleReportable, scannedBranchId };
  }

  /**
   * Whether a report belongs to the scanned barcode's sample group. A panel
   * `OrderItem` backs several reports (one per member test); the scanned barcode
   * carries only a subset of members, recorded as their `labTestId`s (source ids)
   * on `OrderSampleTest`. A report matches when its `labTestId` is in that set.
   * When no member id was recorded (the set holds `null` — a standalone or legacy
   * sample), don't narrow: the whole item is in scope (legacy behaviour).
   */
  private reportInScannedGroup(
    members: Set<string | null>,
    report: { labTestId: string | null },
  ): boolean {
    if (members.has(null)) {
      return true;
    }
    return report.labTestId != null && members.has(report.labTestId);
  }

  /**
   * Resolve the result parameters of a report's test. For a single test this is
   * its `LabTestResultParam`s; for a panel report (no `labTestId`) it expands the
   * panel's member tests (mirrors `LabReportService.getResultParams`).
   */
  private async resolveParams(
    tx: Prisma.TransactionClient,
    labTestId: string | null,
    item: { branchLabPanelId: string | null },
  ): Promise<
    Array<{
      id: string;
      parameterName: string;
      parameterCode: string;
      reportingUnit: string | null;
    }>
  > {
    if (labTestId) {
      return tx.labTestResultParam.findMany({
        where: { labTestId, deletedAt: null },
        select: {
          id: true,
          parameterName: true,
          parameterCode: true,
          reportingUnit: true,
        },
        orderBy: { sortOrder: 'asc' },
      });
    }
    if (!item.branchLabPanelId) {
      return [];
    }
    const panelTests = await tx.branchLabPanelTest.findMany({
      where: { branchLabPanelId: item.branchLabPanelId, deletedAt: null },
      select: { branchLabTestId: true },
      orderBy: { sortOrder: 'asc' },
    });
    const branchLabTestIds = panelTests.map((t) => t.branchLabTestId);
    if (branchLabTestIds.length === 0) {
      return [];
    }
    const memberTests = await tx.branchLabTest.findMany({
      where: { id: { in: branchLabTestIds } },
      select: { sourceLabTestId: true },
    });
    const sourceLabTestIds = memberTests
      .map((t) => t.sourceLabTestId)
      .filter((id): id is string => id != null);
    if (sourceLabTestIds.length === 0) {
      return [];
    }
    return tx.labTestResultParam.findMany({
      where: { labTestId: { in: sourceLabTestIds }, deletedAt: null },
      select: {
        id: true,
        parameterName: true,
        parameterCode: true,
        reportingUnit: true,
      },
      orderBy: { sortOrder: 'asc' },
    });
  }

  /**
   * The values on this report that were typed by a technician (stored source MANUAL, not empty) and that the machine's new
   * value is about to replace with a DIFFERENT value. The machine may replace them while the report is still fillable; the
   * caller writes each one to the report's history so the replacement is never silent (W7). Reads only.
   * @param params the report's live parameters (for the names in the history line)
   * @param matches the machine values about to be written
   * @returns one entry per replaced value: parameter name, the old and the new text
   */
  private async findManualValuesToReplace(
    tx: Prisma.TransactionClient,
    tenantId: string,
    reportId: string,
    params: Array<{ id: string; parameterName: string }>,
    matches: Array<{ resultParamId: string; value: string }>,
  ): Promise<
    Array<{
      resultParamId: string;
      parameterName: string;
      before: string;
      after: string;
    }>
  > {
    if (matches.length === 0) return [];
    const stored = await tx.labReportResultValue.findMany({
      where: {
        tenantId,
        labReportId: reportId,
        deletedAt: null,
        source: ResultValueSource.MANUAL,
        resultParamId: { in: matches.map((m) => m.resultParamId) },
      },
      select: { resultParamId: true, observed1: true },
    });
    const nameById = new Map(params.map((p) => [p.id, p.parameterName]));
    const out: Array<{
      resultParamId: string;
      parameterName: string;
      before: string;
      after: string;
    }> = [];
    for (const row of stored) {
      const before = row.observed1?.trim() ?? '';
      const match = matches.find((m) => m.resultParamId === row.resultParamId);
      if (!match || before === '' || before === match.value.trim()) continue;
      out.push({
        resultParamId: row.resultParamId,
        parameterName: nameById.get(row.resultParamId) ?? row.resultParamId,
        before,
        after: match.value,
      });
    }
    return out;
  }

  /**
   * Match submitted analyte values to a report's params. Matches a param by
   * `parameterCode`/`parameterName` against the machine's
   * `universal_test_id`/`test_name`; when the report has a single param and none
   * matched, falls back to a value whose id/name matches the TEST itself
   * (`testCode`/`testName`) — covering single-analyte tests where the machine
   * sends the test name as the universal id (e.g. glucose).
   */
  private matchValues(
    params: Array<{
      id: string;
      parameterName: string;
      parameterCode: string;
      reportingUnit: string | null;
    }>,
    submitted: SubmittedValue[],
    test: { testCode: string; testName: string } | null,
  ): Array<{ resultParamId: string; value: string; unit: string | null }> {
    const out: Array<{
      resultParamId: string;
      value: string;
      unit: string | null;
    }> = [];
    if (params.length === 0) {
      return out;
    }

    for (const param of params) {
      const codeKey = matchKey(param.parameterCode);
      const nameKey = matchKey(param.parameterName);
      const hit = submitted.find(
        (s) =>
          (s.uidKey && (s.uidKey === codeKey || s.uidKey === nameKey)) ||
          (s.nameKey && s.nameKey === nameKey) ||
          (s.displayKey && s.displayKey === nameKey),
      );
      if (hit) {
        out.push({
          resultParamId: param.id,
          value: hit.value,
          unit: hit.unit ?? param.reportingUnit,
        });
      }
    }

    if (out.length === 0 && params.length === 1 && test) {
      const testKeys = new Set([
        matchKey(test.testCode),
        matchKey(test.testName),
      ]);
      const hit = submitted.find(
        (s) =>
          testKeys.has(s.uidKey) ||
          testKeys.has(s.nameKey) ||
          testKeys.has(s.displayKey),
      );
      const only = params[0];
      if (hit && only) {
        out.push({
          resultParamId: only.id,
          value: hit.value,
          unit: hit.unit ?? only.reportingUnit,
        });
      }
    }

    return out;
  }

  /** Normalise the machine's `test_results[]` into comparable values. */
  private normaliseSubmitted(testResults: EmiTestResult[]): SubmittedValue[] {
    const out: SubmittedValue[] = [];
    for (const tr of testResults) {
      const value = tr.test_result ?? tr.original_test_result;
      if (value === undefined || value === null || `${value}` === '') {
        continue;
      }
      out.push({
        uidKey: matchKey(tr.universal_test_id),
        nameKey: matchKey(tr.test_name),
        displayKey: matchKey(tr.display_name),
        value: `${value}`,
        unit: typeof tr.unit === 'string' && tr.unit !== '' ? tr.unit : null,
      });
    }
    return out;
  }

  /** Legacy `getEMIStatus`: complete when at least one result + a tube number. */
  private emiStatusCode(
    body: SubmitResultBody,
    testResults: EmiTestResult[],
  ): string {
    return testResults.length > 0 && !!body.tube_no?.trim() ? '1' : '0';
  }

  /** Map the emi status code to the label the adapter app displays. */
  private emiStatusLabel(code: string): string {
    return code === '1' ? EMI_STATUS.COMPLETE : EMI_STATUS.INCOMPLETE;
  }

  /** Format a timestamp as the legacy `Y-m-d H:i:s` string. */
  private formatDateTime(date: Date): string {
    const pad = (n: number): string => `${n}`.padStart(2, '0');
    return (
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    );
  }
}
