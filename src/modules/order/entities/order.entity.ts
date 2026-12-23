import {
  LabReportStatus,
  OrderStatus,
  OrderSection as PrismaOrderSection,
  PaymentStatus,
  Prisma,
  QuotationStatus,
  RadiologyStudyStatus,
  RefundStatus,
  TatUnit,
} from '@prisma/client';
import { effectiveReportStatus } from '../../../common/utils/effective-report-status.util';
import {
  roundToTwoDecimalPlaces,
  type CollectionProgress,
  type NoteCounts,
} from '../../../common/utils';
import type { OrderReportStatus } from '../../../common/utils/derive-report-status.util';

/**
 * Derive an order's {@link PaymentStatus} from its payment ledger totals — the
 * summed `netAmount` and `paidAmount` across active `PaymentDetails` rows.
 * `PAID` when nothing is owed (`net <= 0` — a fully-discounted or zero-value
 * order has nothing left to collect, regardless of `paid`), `NOT_PAID` when
 * something is owed and nothing has been paid, `PAID` once the paid amount
 * covers the net, otherwise `PARTIALLY_PAID`. Kept as a pure helper so the
 * order create and the payment-details writes agree on the stored value (and
 * the FE mapper's `deriveStatus` mirrors it — see `mapBill.ts`).
 * @param net summed net amount
 * @param paid summed paid amount
 */
export function derivePaymentStatus(net: number, paid: number): PaymentStatus {
  if (net <= 0) return PaymentStatus.PAID;
  if (paid <= 0) return PaymentStatus.NOT_PAID;
  if (paid >= net) return PaymentStatus.PAID;
  return PaymentStatus.PARTIALLY_PAID;
}

/**
 * Whether "Generate Bill" is effectively true for this order/quote — the flag
 * that decides whether the payment ledger carries real money or is zeroed and
 * forced PAID (see `OrderService.create`/`update`). Always `true` for a
 * `QUOTE`: the lean Create/Edit-Quote form has no such concept and never
 * sends this field, so a quotation's ledger must never be zeroed by an
 * omitted or stale stored value. For every other status, an explicit
 * `false` (on this request, else the previously stored value) means "no
 * bill"; omitted everywhere else defaults to `true` (bill generated).
 * @param status the order's effective status (`dto.status` on create; `dto.status ?? existing.status` on update)
 * @param dtoValue `isBillGenerated` as sent on this request, if any
 * @param existingValue the order's currently stored `isBillGenerated` (update only)
 */
export function resolveBillGenerated(
  status: OrderStatus | undefined,
  dtoValue: boolean | undefined,
  existingValue?: boolean | null,
): boolean {
  if (status === OrderStatus.QUOTE) return true;
  return dtoValue ?? existingValue ?? true;
}

/**
 * The order's **effective paid** amount (minor units) — the money the lab has
 * legitimately retained after any cancellation charge and refunds:
 * `paidSum − cancellationCharge − refundSum − refundChargeSum`. Floored at 0.
 * This is the value the billing list shows as "Paid" and the base
 * {@link derivePaymentStatus} runs against so a cancelled/refunded order's
 * status reflects reality.
 * @param p summed `paidAmount` across PAYMENT rows
 * @param cancellationCharge the order's retained cancellation fee
 * @param refundSum summed `refundAmount` across REFUND rows (returned to patient)
 * @param refundChargeSum summed `refundCharge` across REFUND rows (retained fee)
 */
export function computeEffectivePaid(
  p: number,
  cancellationCharge: number,
  refundSum: number,
  refundChargeSum: number,
): number {
  return roundToTwoDecimalPlaces(
    Math.max(0, p - cancellationCharge - refundSum - refundChargeSum),
  );
}

/**
 * Derive an order's {@link RefundStatus} from its payment ledger totals. `NONE`
 * when nothing has been refunded; otherwise `FULLY_REFUNDED` once the retained
 * (effective) paid amount has been fully returned, else `PARTIALLY_REFUNDED`.
 * Reuses {@link computeEffectivePaid} so it stays in lock-step with the stored
 * `paymentStatus` — this is what lets the UI fold the refund state into the
 * single Status label (a fully-paid-then-refunded order reads "Refunded", not
 * "Not Paid"). Recomputed wherever a refund ledger row is written.
 * @param paidSum summed `paidAmount` across PAYMENT rows
 * @param cancellationCharge the order's retained cancellation fee
 * @param refundSum summed `refundAmount` across REFUND rows (returned to patient)
 * @param refundChargeSum summed `refundCharge` across REFUND rows (retained fee)
 */
export function deriveRefundStatus(
  paidSum: number,
  cancellationCharge: number,
  refundSum: number,
  refundChargeSum: number,
): RefundStatus {
  if (refundSum <= 0) return RefundStatus.NONE;
  const effectivePaid = computeEffectivePaid(
    paidSum,
    cancellationCharge,
    refundSum,
    refundChargeSum,
  );
  return effectivePaid <= 0
    ? RefundStatus.FULLY_REFUNDED
    : RefundStatus.PARTIALLY_REFUNDED;
}

// Moved to common/utils so the Accession filters can reuse the exact same rule;
// re-exported here so existing imports keep working.
import { deriveReportStatus } from '../../../common/utils/derive-report-status.util';
export { deriveReportStatus };
export type { OrderReportStatus } from '../../../common/utils/derive-report-status.util';

/**
 * The ten {@link LabReportStatus} values in their canonical display order —
 * the same order (and colour coding) the technician worklist renders. The Order
 * Console's "Report Status" column shows per-status counts in this order so
 * every row reads consistently.
 */
export const LAB_REPORT_STATUS_ORDER: readonly LabReportStatus[] = [
  LabReportStatus.PENDING,
  LabReportStatus.PARTIAL_PENDING,
  LabReportStatus.SAVED,
  LabReportStatus.VALIDATION_PENDING,
  LabReportStatus.RESULT_DONE,
  LabReportStatus.PROVISIONAL,
  LabReportStatus.APPROVED,
  LabReportStatus.PUBLISHED,
  LabReportStatus.ERROR_REPORTED,
  LabReportStatus.RESULT_REJECTED,
];

/** Per-{@link LabReportStatus} report counts for one order (all ten keys present). */
export type ReportStatusCounts = Record<LabReportStatus, number>;

/**
 * Count the order's actual `LabReport`s grouped by their {@link LabReportStatus}.
 * Counts one per **report** — exactly the rows the technician worklist lists — so
 * the Order Console's per-status counts reconcile with that view with no double
 * counting. An item with no report yet (sample not accepted at Accession, so no
 * `LabReport` exists) contributes nothing, mirroring the worklist. Every one of
 * the ten statuses is always present in the result (zero when none), so the
 * frontend can render a consistent, ordered column.
 * @param items the order's active items with their `labReports[].status`
 * @returns a map of every {@link LabReportStatus} to its report count
 */
export function deriveReportStatusCounts(
  items: {
    labReports: {
      status: LabReportStatus;
      /** The live released Provisional version, when any (CR-04): counts the report as PROVISIONAL. */
      lastReleasedVersionId?: string | null;
    }[];
  }[],
): ReportStatusCounts {
  const counts = Object.fromEntries(
    LAB_REPORT_STATUS_ORDER.map((s) => [s, 0]),
  ) as ReportStatusCounts;
  for (const item of items) {
    for (const report of item.labReports) {
      counts[effectiveReportStatus(report)] += 1;
    }
  }
  return counts;
}

/**
 * The display names of an order's active items, in order — a panel's name, else
 * the test's name, else the `direct` free-text value. Drives the Order Console's
 * "Order Item" column and its "+N more" overflow tooltip, so the frontend never
 * has to carry the raw catalogue refs just to render names.
 * @param items the order's active items with their resolved test/panel refs
 */
export function orderItemNames(
  items: {
    direct: string | null;
    branchLabTest: { testName: string; isBillOnlyTest?: boolean } | null;
    branchLabPanel: { panelName: string; isBillOnlyTest?: boolean } | null;
    branchRadiologyTest?: { testName: string; isBillOnlyTest?: boolean } | null;
    branchRadiologyPanel?: {
      panelName: string;
      isBillOnlyTest?: boolean;
    } | null;
  }[],
): string[] {
  return (
    items
      // Bill-only tests/panels are billed but never enter the lab/radiology
      // workflow, so they don't belong in the Order Console's workflow item column.
      .filter(
        (it) =>
          !it.branchLabTest?.isBillOnlyTest &&
          !it.branchLabPanel?.isBillOnlyTest &&
          !it.branchRadiologyTest?.isBillOnlyTest &&
          !it.branchRadiologyPanel?.isBillOnlyTest,
      )
      .map(
        (it) =>
          it.branchLabPanel?.panelName ??
          it.branchLabTest?.testName ??
          it.branchRadiologyPanel?.panelName ??
          it.branchRadiologyTest?.testName ??
          it.direct ??
          '—',
      )
  );
}

/** One Order Console "Order Item" entry: the display name plus, for a panel line, its ordered tests. */
export interface OrderItemDetail {
  name: string;
  /** True for a lab panel line (even one with no member tests), so the screen can label it. */
  isPanel: boolean;
  /** Names of the panel's member tests that were ordered; empty for a test/direct line. */
  panelTests: string[];
}

/**
 * Same entries, in the same order, as {@link orderItemNames}, each with the member tests of a panel
 * line. A panel ordered in full (no stored subset) lists all of its members; a partially ordered panel
 * lists only the tests actually ordered (`selectedMemberBranchLabTestIds`).
 * @param items the order's active items with their resolved test/panel refs
 * @param membersByPanel each panel's member tests (id + name) in the panel's own order
 */
export function orderItemDetails(
  items: {
    direct: string | null;
    selectedMemberBranchLabTestIds?: string[];
    branchLabTest: { testName: string; isBillOnlyTest?: boolean } | null;
    branchLabPanel: {
      id: string;
      panelName: string;
      isBillOnlyTest?: boolean;
    } | null;
  }[],
  membersByPanel: Map<string, { id: string; name: string }[]>,
): OrderItemDetail[] {
  return items
    .filter(
      (it) =>
        !it.branchLabTest?.isBillOnlyTest && !it.branchLabPanel?.isBillOnlyTest,
    )
    .map((it) => {
      const name =
        it.branchLabPanel?.panelName ??
        it.branchLabTest?.testName ??
        it.direct ??
        '—';
      if (!it.branchLabPanel) return { name, isPanel: false, panelTests: [] };
      const members = membersByPanel.get(it.branchLabPanel.id) ?? [];
      const ordered = it.selectedMemberBranchLabTestIds ?? [];
      const shown =
        ordered.length > 0
          ? members.filter((m) => ordered.includes(m.id))
          : members;
      return { name, isPanel: true, panelTests: shown.map((m) => m.name) };
    });
}

/** Join a staff/doctor's name parts into a single display string, or null. */
function joinName(
  p: { firstName?: string | null; lastName?: string | null } | null | undefined,
): string | null {
  if (!p) return null;
  const name = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
  return name || null;
}

/**
 * The order's "Consultant / Radiologist" for the combined Order Console: the
 * radiologist (a staff Person) when the order has a radiology relation, else the
 * OPD consultant (a Doctor), else null. `designation` is the parenthesised label
 * shown next to the name — the radiologist's `designation`/department/category, or
 * the OPD doctor's `signatoryDesignation`. A pure diagnostics order has neither, so
 * both are null.
 * @param order the order with its optional `opd` / `radiology` relation refs
 */
export function deriveConsultant(order: {
  opd?: {
    doctor?: {
      firstName?: string | null;
      lastName?: string | null;
      signatoryDesignation?: string | null;
    } | null;
  } | null;
  radiology?: {
    radiologist?: {
      firstName?: string | null;
      lastName?: string | null;
      designation?: string | null;
    } | null;
    radiologistDepartment?: { name?: string | null } | null;
    radiologistCategory?: { name?: string | null } | null;
  } | null;
}): { name: string | null; designation: string | null } {
  const rad = order.radiology;
  const radName = joinName(rad?.radiologist);
  if (radName) {
    const designation =
      rad?.radiologist?.designation ??
      rad?.radiologistCategory?.name ??
      rad?.radiologistDepartment?.name ??
      null;
    return { name: radName, designation };
  }
  const doc = order.opd?.doctor;
  const docName = joinName(doc);
  if (docName) {
    return { name: docName, designation: doc?.signatoryDesignation ?? null };
  }
  return { name: null, designation: null };
}

/** One item's TAT value + unit pair (min or max end), carried from its catalogue ref. */
type TatPair = { value: number | null; unit: TatUnit | null };
/** Aggregated TAT for an order: the shortest minimum and the longest maximum. */
export interface OrderTat {
  tatMinValue: number | null;
  tatMinUnit: TatUnit | null;
  tatMaxValue: number | null;
  tatMaxUnit: TatUnit | null;
}

/** Normalise a TAT value+unit to whole minutes for comparison (null = unknown). */
function tatToMinutes(
  value: number | null,
  unit: TatUnit | null,
): number | null {
  if (value == null) return null;
  switch (unit) {
    case 'DAYS':
      return value * 1440;
    case 'HOURS':
      return value * 60;
    case 'MINUTES':
    case null:
    default:
      return value;
  }
}

/**
 * Aggregate a representative TAT across an order's workflow items: the shortest
 * `tatMin` and the longest `tatMax` found on any item's catalogue ref (lab or
 * radiology test/panel). Each end keeps its own original value+unit so the
 * frontend renders it with the same `formatTat` logic used in create-order /
 * add-tests. Returns all-null when no item carries TAT.
 * @param items the order's active items, each with its resolved test/panel ref
 */
export function deriveOrderTat(
  items: Array<{
    branchLabTest?: {
      tatMinValue?: number | null;
      tatMinUnit?: TatUnit | null;
      tatMaxValue?: number | null;
      tatMaxUnit?: TatUnit | null;
    } | null;
    branchLabPanel?: {
      tatMinValue?: number | null;
      tatMinUnit?: TatUnit | null;
      tatMaxValue?: number | null;
      tatMaxUnit?: TatUnit | null;
    } | null;
    branchRadiologyTest?: {
      tatMinValue?: number | null;
      tatMinUnit?: TatUnit | null;
      tatMaxValue?: number | null;
      tatMaxUnit?: TatUnit | null;
    } | null;
    branchRadiologyPanel?: {
      tatMinValue?: number | null;
      tatMinUnit?: TatUnit | null;
      tatMaxValue?: number | null;
      tatMaxUnit?: TatUnit | null;
    } | null;
  }>,
): OrderTat {
  const refs = items
    .map(
      (it) =>
        it.branchLabPanel ??
        it.branchLabTest ??
        it.branchRadiologyPanel ??
        it.branchRadiologyTest ??
        null,
    )
    .filter((r): r is NonNullable<typeof r> => r != null);

  let min: TatPair | null = null;
  let max: TatPair | null = null;
  for (const r of refs) {
    const rMin: TatPair = {
      value: r.tatMinValue ?? null,
      unit: r.tatMinUnit ?? null,
    };
    const rMax: TatPair = {
      value: r.tatMaxValue ?? null,
      unit: r.tatMaxUnit ?? null,
    };
    const rMinM = tatToMinutes(rMin.value, rMin.unit);
    const rMaxM = tatToMinutes(rMax.value, rMax.unit);
    if (
      rMinM != null &&
      (min == null || rMinM < (tatToMinutes(min.value, min.unit) ?? Infinity))
    ) {
      min = rMin;
    }
    if (
      rMaxM != null &&
      (max == null || rMaxM > (tatToMinutes(max.value, max.unit) ?? -Infinity))
    ) {
      max = rMax;
    }
  }
  return {
    tatMinValue: min?.value ?? null,
    tatMinUnit: min?.unit ?? null,
    tatMaxValue: max?.value ?? null,
    tatMaxUnit: max?.unit ?? null,
  };
}

/**
 * One sub-order row of a grouped ("All" console) order — a single service line
 * (Diagnostics / Radiology / OPD) with its own items, consultant, status and TaT.
 * A standalone order has exactly one; a combined order has one per CHILD.
 */
export interface OrderSubRow {
  /** The sub-order's own order id — used by the row's per-service print/share actions. */
  id: string;
  section: OrderSection | null;
  itemNames: string[];
  consultantName: string | null;
  consultantDesignation: string | null;
  /** Diagnostics "Order Status" (per-test reporting progress) for this sub-order. */
  reportStatus: OrderReportStatus;
  /** Radiology "Order Status" (aggregated study stage); null for non-radiology. */
  radiologyStatus: RadiologyStudyStatus | null;
  tatMinValue: number | null;
  tatMinUnit: TatUnit | null;
  tatMaxValue: number | null;
  tatMaxUnit: TatUnit | null;
}

/**
 * Build one {@link OrderSubRow} from a standalone order row or a CHILD sub-order.
 * Reuses the shared structural helpers ({@link orderItemNames},
 * {@link deriveConsultant}, {@link deriveOrderTat}, {@link deriveReportStatus},
 * {@link deriveOrderSections}) so a sub-row is classified identically to a full
 * row. `radiologyStatusById` must cover `src.id`; `panelMemberCounts` every panel.
 */
export function buildSubRow(
  src: {
    id: string;
    section?: OrderSection | null;
    items: Array<{
      direct: string | null;
      branchLabTest: {
        testName: string;
        isBillOnlyTest?: boolean;
        tatMinValue?: number | null;
        tatMinUnit?: TatUnit | null;
        tatMaxValue?: number | null;
        tatMaxUnit?: TatUnit | null;
      } | null;
      branchLabPanel: {
        id: string;
        panelName: string;
        isBillOnlyTest?: boolean;
        tatMinValue?: number | null;
        tatMinUnit?: TatUnit | null;
        tatMaxValue?: number | null;
        tatMaxUnit?: TatUnit | null;
      } | null;
      branchRadiologyTest?: {
        testName: string;
        isBillOnlyTest?: boolean;
        tatMinValue?: number | null;
        tatMinUnit?: TatUnit | null;
        tatMaxValue?: number | null;
        tatMaxUnit?: TatUnit | null;
      } | null;
      branchRadiologyPanel?: {
        panelName: string;
        isBillOnlyTest?: boolean;
        tatMinValue?: number | null;
        tatMinUnit?: TatUnit | null;
        tatMaxValue?: number | null;
        tatMaxUnit?: TatUnit | null;
      } | null;
      branchRadiologyTestId?: string | null;
      branchRadiologyPanelId?: string | null;
      labReports: {
        status: LabReportStatus;
        memberBranchLabTestId: string | null;
      }[];
    }>;
    opd?: Parameters<typeof deriveConsultant>[0]['opd'];
    radiology?: Parameters<typeof deriveConsultant>[0]['radiology'];
  },
  radiologyStatusById: Map<string, RadiologyStudyStatus>,
  panelMemberCounts: Map<string, number>,
): OrderSubRow {
  const workflowItems = src.items.filter(
    (it) =>
      !it.branchLabTest?.isBillOnlyTest && !it.branchLabPanel?.isBillOnlyTest,
  );
  const consultant = deriveConsultant(src);
  const tat = deriveOrderTat(src.items);
  const sections = deriveOrderSections(src.items, src.opd != null);
  return {
    id: src.id,
    section: src.section ?? sections[0] ?? null,
    itemNames: orderItemNames(workflowItems),
    consultantName: consultant.name,
    consultantDesignation: consultant.designation,
    reportStatus: deriveReportStatus(workflowItems, panelMemberCounts),
    radiologyStatus: radiologyStatusById.get(src.id) ?? null,
    ...tat,
  };
}

/**
 * Prisma `include` for a fully-composed order read: patient ref, the referral
 * refs (referral doctor / panel and internal / external referral records),
 * catalogue items (active only, with their resolved test/panel — `direct` items
 * carry their free-text value on the row), the three optional sections with
 * their resolved refs (the radiology technician is a `Person`), and the active
 * payment ledger.
 */
export const ORDER_INCLUDE = {
  patient: {
    select: {
      id: true,
      firstName: true,
      middleName: true,
      lastName: true,
      salutation: true,
      mobile: true,
      gender: true,
      age: true,
      ageType: true,
      dateOfBirth: true,
      bloodGroup: true,
      email: true,
      alternateMobileNumber: true,
      alternateEmail: true,
      umId: true,
      addressLine1: true,
    },
  },
  branch: { select: { id: true, name: true, code: true } },
  referredByDoctor: {
    select: { id: true, firstName: true, lastName: true },
  },
  referralPanel: {
    select: {
      id: true,
      name: true,
      code: true,
      // Accounts-person contact — drives the `accounts_biling` document + the
      // panel recipient of the order-bill "Share and Inform" flow.
      accountsPersonName: true,
      accountsPersonEmail: true,
      accountsPersonMobile: true,
      // Cash / Prepaid / Postpaid: a Credit (postpaid) panel's order lets the patient's
      // payment be refunded (Billings > Refund).
      clientType: true,
    },
  },
  internalReferral: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      fullName: true,
      // Logical ref to persons.id — the in-app (IAM) share target for an
      // internal-referral party.
      employeeId: true,
    },
  },
  externalReferral: { select: { id: true, name: true } },
  items: {
    where: { deletedAt: null },
    include: {
      branchLabTest: {
        select: {
          id: true,
          // The pricing list the line's row belongs to (drives `priceSyncPending`).
          listId: true,
          testName: true,
          testCode: true,
          priceMsrp: true,
          listPrice: true,
          // Emergency Price — the create-order edit form mirrors the server's
          // re-pricing of kept lines for an emergency-priced order
          // (`Order.isEmergencyPricing`).
          emergencyPrice: true,
          // Billed-only test: excluded from the workflow (no sample/report), so
          // the FE can hide it from the Order Console's workflow item list.
          isBillOnlyTest: true,
          // Drives the create-order edit/reorder discount input (disabled when false).
          isAllowDiscounts: true,
          scheduleDays: true,
          scheduleFrom: true,
          scheduleTo: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      branchLabPanel: {
        select: {
          id: true,
          listId: true,
          panelName: true,
          panelCode: true,
          priceMsrp: true,
          listPrice: true,
          isBillOnlyTest: true,
          // Panel discount flag (inverse of the FE `isAllowDiscounts` option).
          isDisableDiscount: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      // Radiology item refs (parallel to the lab refs) — names + pricing/discount
      // flags so the create-order EDIT form can re-hydrate radiology test/panel
      // lines (label, Original Price, discount-allowed) exactly like lab lines.
      branchRadiologyTest: {
        select: {
          id: true,
          testName: true,
          testCode: true,
          priceMsrp: true,
          listPrice: true,
          isBillOnlyTest: true,
          isAllowDiscounts: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      branchRadiologyPanel: {
        select: {
          id: true,
          panelName: true,
          panelCode: true,
          priceMsrp: true,
          listPrice: true,
          isBillOnlyTest: true,
          isDisableDiscount: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      // Reporting progress of this item's report(s) — one LabReport for a
      // non-panel/grandfathered-panel item, several (one per member test) for a
      // post-breakdown panel item; created lazily once a linked sample is
      // accepted, empty until then. `approvedAt` is null until the report is
      // approved in Technician Reporting. Lets the Order Overview's Test Details
      // surface each sample's report Approved Date & Time + Report Status. We
      // also select `labTestId` (the member's source `LabTest` id) — the same id
      // an accession sample's `OrderSampleTest.labTestId` carries — so the Order
      // Console overview can join each EXPANDED panel-member row to its OWN
      // LabReport (status/approvedAt differ per member), not to a single
      // per-order-item value. `id` lets the Order Console print that one report
      // directly (`POST /lab-reports/:id/print`), mirroring Technician Reporting.
      labReports: {
        where: { deletedAt: null },
        select: {
          id: true,
          status: true,
          approvedAt: true,
          memberBranchLabTestId: true,
          labTestId: true,
          // CR-04: lets the Order Overview print the last released Provisional copy and name the file
          lastReleasedVersionId: true,
          provisionalCount: true,
        },
      },
    },
  },
  diagnostics: {
    include: {
      diagnosticPanel: { select: { id: true, panelName: true } },
      phlebotomist: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          designation: true,
        },
      },
    },
  },
  opd: {
    include: {
      department: { select: { id: true, name: true } },
      category: { select: { id: true, name: true } },
      doctor: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  radiology: {
    include: {
      radiologist: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          designation: true,
          qualification: true,
        },
      },
      radiologistDepartment: { select: { id: true, name: true } },
      radiologistCategory: { select: { id: true, name: true } },
      radiologyTechnician: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          designation: true,
          qualification: true,
        },
      },
    },
  },
  payments: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } },
  // The order(s) this quote was converted into — used to surface "View Order"
  // on a CONVERTED quotation. Empty for ordinary (non-quote) orders.
  convertedOrder: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true, orderCode: true, externalOrderId: true },
  },
  // Parent/child sub-order links (combined diagnostic + radiology orders). A
  // PARENT order lists its two CHILD sub-orders (section + code + per-sub-order
  // status) so the combined Order Overview can render each section; a CHILD
  // carries a light ref back to its parent for the Main Order ID.
  parentOrder: {
    select: { id: true, orderCode: true, externalOrderId: true },
  },
  childOrders: {
    where: { deletedAt: null },
    select: {
      id: true,
      section: true,
      orderCode: true,
      billId: true,
      billStatus: true,
      paymentStatus: true,
      refundStatus: true,
    },
  },
} satisfies Prisma.OrderInclude;

/** A fully-composed order (the get-one / create / update response shape). */
export type OrderWithRelations = Prisma.OrderGetPayload<{
  include: typeof ORDER_INCLUDE;
}> & {
  /**
   * Whether an invoice has been generated for this order — true when an active
   * (non-deleted) `InvoiceSourceOrder` link to a non-deleted invoice exists.
   * Drives the frontend "invoice-locked" restriction (an invoiced order can no
   * longer be updated or cancelled) and the backend update/cancel guards.
   * Independent of the invoice's payment status; a cancelled invoice
   * soft-deletes its links, so this returns to false.
   */
  hasInvoice: boolean;
  /** The invoice number of the active invoice linked to this order, if any. */
  invoiceCode: string | null;
  /**
   * Why the lab side stops this order being cancelled right now: `RESULT_DONE`
   * (a test, at any branch, is Result Done / Approved / Published); null when
   * cancelling is allowed. Drives the disabled Cancel action;
   * `OrderService.cancel` enforces the same rule.
   */
  cancelBlockedReason: 'RESULT_DONE' | null;
  /**
   * Ids of the order lines (`items[].id`) whose removal the server refuses
   * because a report on them is already released (Result Done, Provisional,
   * Approved, Published, Error Reported). The edit form locks the remove button
   * for these lines; `OrderService.update` enforces the same rule.
   */
  removeBlockedItemIds: string[];
  /**
   * True when some priced line was last reconciled against a different pricing list
   * than the order's current one - the Referral Panel changed and "Sync price" has not
   * been run yet. The edit form shows a "Prices not synced with the new panel" notice.
   * Derived from stored data (`OrderItem.rateListId` / `priceReviewedListId` / the line's
   * own list, against `Order.branchLabTestListId` / `branchLabPanelListId`).
   */
  priceSyncPending: boolean;
  /** The Patient Category the order was priced with (name resolved now), or null. */
  ptCategory: { id: string; categoryName: string } | null;
  /**
   * Authoritative billing rollups (minor units) — the SAME derivation the
   * Billings list exposes (`findAll` → `billingRollups` → `computeBillingTotals`):
   * a PERCENT order-discount is recomputed against the current item total so
   * these never go stale relative to the items. Consumers (e.g. the Order
   * Overview) must read these instead of summing the raw payment ledger.
   */
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  /** Money actually collected across the active payment ledger (Σ paidAmount). */
  paidAmount: number;
  /**
   * The module sections this order spans (item-derived; see {@link OrderListRow}).
   * Mirrored on the detail response so the Billing detail view / Order Overview
   * label the module identically to the list.
   */
  sections: OrderSection[];
};

/**
 * Derive the module sections an order spans from its items (+ an OPD relation):
 * `DIAGNOSTICS` for any lab test/panel or free-text item, `RADIOLOGY` for any
 * radiology test/panel item, `OPD` when an OPD relation is present. Shared by the
 * list (`findAll`) and detail (`findById`) so both classify an order identically.
 */
export function deriveOrderSections(
  items: Array<{
    branchLabTestId?: string | null;
    branchLabPanelId?: string | null;
    branchLabTest?: unknown;
    branchLabPanel?: unknown;
    direct?: string | null;
    branchRadiologyTestId?: string | null;
    branchRadiologyPanelId?: string | null;
  }>,
  hasOpd: boolean,
): OrderSection[] {
  const hasRadiology = items.some(
    (it) =>
      it.branchRadiologyTestId != null || it.branchRadiologyPanelId != null,
  );
  const hasDiagnostics = items.some(
    (it) =>
      it.branchLabTestId != null ||
      it.branchLabPanelId != null ||
      it.branchLabTest != null ||
      it.branchLabPanel != null ||
      it.direct != null,
  );
  const sections: OrderSection[] = [];
  if (hasDiagnostics) sections.push('DIAGNOSTICS');
  if (hasRadiology) sections.push('RADIOLOGY');
  if (hasOpd) sections.push('OPD');
  return sections;
}

/**
 * Aggregated Billing/Collection metrics (whole rupees) for the Finance → Reports
 * summary cards. `due` is the sum of each order's floored `net − paid`. The
 * payment-mode fields break `paid` down by mode (Collection mapping: `CASH`→cash,
 * `UPI`→upi, `BANK_TRANSFER`→bankTransfer, `CARD`→debitCard, `CREDIT`→creditCard;
 * WALLET excluded) — for a collection report `paid === cash + upi + bankTransfer
 * + debitCard + creditCard`.
 */
export interface BillingSummary {
  gross: number;
  discount: number;
  net: number;
  paid: number;
  due: number;
  tds: number;
  cash: number;
  upi: number;
  bankTransfer: number;
  debitCard: number;
  creditCard: number;
  /** Σ of REFUND ledger rows' refund amount (Refund report). */
  refundAmount: number;
  /** Σ of the orders' cancellation charges (Cancel report). */
  cancelAmount: number;
}

/**
 * One user-wise Billing aggregate row — the same totals as {@link BillingSummary}
 * grouped by the order's creator (`Order.createdBy`), plus the order count and
 * the resolved display name. `userId` is `''` for the (single) bucket of orders
 * with no recorded creator.
 */
export interface BillingSummaryByUserRow extends BillingSummary {
  userId: string;
  userName: string;
  orderCount: number;
}

/**
 * One row of a **grouped** Billing summary (`b2b` / `ref-by` / `lab-test` /
 * `lab-panel`). `id`/`name` identify the group (referral panel, referring doctor,
 * lab test, or lab panel). For the order-level dimensions (`b2b`, `ref-by`) every
 * money field is meaningful; for the item-level dimensions (`lab-test`,
 * `lab-panel`) only `gross`/`discount`/`net`/`orderCount` are — `paid`/`due`/`tds`
 * are order-level and returned as 0 (the UI disables those columns there).
 */
export interface BillingGroupRow extends BillingSummary {
  id: string;
  name: string;
  orderCount: number;
}

/**
 * `include` for listing rows: patient ref (with age/gender for display), the
 * referral refs (name only), the active payment ledger (amount fields only) so
 * the row can carry gross/discount/net rollups, plus the section refs (items with
 * their test/panel names, and the diagnostics / OPD / radiology sections with
 * their display refs) and the linked appointment's lifecycle status. This lets
 * the order/quotation lists AND the appointments list render every column without
 * a second fetch.
 */
export const ORDER_LIST_INCLUDE = {
  patient: {
    select: {
      id: true,
      firstName: true,
      middleName: true,
      lastName: true,
      mobile: true,
      email: true, // Share and Inform: auto-fill the Email recipient
      whatsappNumber: true, // Share and Inform: auto-fill the WhatsApp recipient
      gender: true,
      age: true,
      ageType: true,
      dateOfBirth: true,
      umId: true,
    },
  },
  branch: { select: { id: true, name: true, code: true } },
  referredByDoctor: {
    select: { id: true, firstName: true, lastName: true, mobileNumber: true },
  },
  referralPanel: {
    // `clientType` (Cash / Prepaid / Postpaid): on a Credit (postpaid) panel's order the
    // patient's payment is refundable (Billings > Refund).
    select: {
      id: true,
      name: true,
      code: true,
      directorMobile: true,
      clientType: true,
    },
  },
  internalReferral: {
    select: { id: true, fullName: true, mobileNumber: true },
  },
  externalReferral: { select: { id: true, name: true, mobileNumber: true } },
  appointment: {
    // `createdAt` = when the appointment record was created (Appointments list
    // "Appointment Created Date & Time"). It can postdate the order's own
    // `createdAt` when a DRAFT is later saved as an appointment.
    select: { id: true, status: true, code: true, createdAt: true },
  },
  items: {
    where: { deletedAt: null },
    select: {
      id: true,
      direct: true,
      // Pricing fields needed for authoritative gross/discount/net computation
      // in both the Billings list and Finance reports (computeBillingTotals).
      unitPrice: true,
      discount: true,
      // A panel line's ordered subset of member tests (empty = all members) —
      // lets the Order Console hover list only the tests actually ordered.
      selectedMemberBranchLabTestIds: true,
      branchLabTest: {
        select: {
          id: true,
          testName: true,
          testCode: true,
          isBillOnlyTest: true,
          // TAT metadata — aggregated per order for the combined Order Console's
          // "TaT" column (same source + display logic as create-order/add-tests).
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      branchLabPanel: {
        select: {
          id: true,
          panelName: true,
          panelCode: true,
          isBillOnlyTest: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      // Radiology item refs (radiology orders) — resolved names for the Radiology
      // Order Console's "Radiology Items" column. Ids let the FE tell a radiology
      // order apart; a lab order leaves these null.
      branchRadiologyTestId: true,
      branchRadiologyPanelId: true,
      branchRadiologyTest: {
        select: {
          id: true,
          testName: true,
          testCode: true,
          isBillOnlyTest: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      branchRadiologyPanel: {
        select: {
          id: true,
          panelName: true,
          panelCode: true,
          isBillOnlyTest: true,
          tatMinValue: true,
          tatMinUnit: true,
          tatMaxValue: true,
          tatMaxUnit: true,
        },
      },
      // Reporting progress of this test's report(s) — one LabReport for a
      // non-panel/grandfathered-panel item, or several (one per member test)
      // for a panel item created after the per-member-test breakdown shipped.
      // Created lazily once a linked sample is accepted; empty until then —
      // that's a "not yet reported" test. Drives the order-level `reportStatus`.
      // `memberBranchLabTestId` (null on a non-panel or grandfathered report)
      // lets `deriveReportStatus` tell those apart from a per-member report.
      labReports: {
        where: { deletedAt: null },
        select: {
          status: true,
          memberBranchLabTestId: true,
          lastReleasedVersionId: true,
        },
      },
    },
  },
  diagnostics: {
    select: {
      id: true,
      appointmentAt: true,
      collectionAt: true,
      collectionAddress: true,
      isHomeVisit: true,
      sampleSource: true,
      visitCharges: true,
      sampleCollectionCharges: true,
      diagnosticPanel: { select: { id: true, panelName: true } },
      phlebotomist: { select: { id: true, firstName: true, lastName: true } },
    },
  },
  opd: {
    select: {
      id: true,
      appointmentAt: true,
      consultantType: true,
      visitType: true,
      department: { select: { id: true, name: true } },
      // Consultant (OPD doctor, a Doctor master) for the combined Order Console's
      // "Consultant / Radiologist" column — `signatoryDesignation` is the
      // parenthesised designation shown next to the name.
      doctor: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          signatoryDesignation: true,
        },
      },
    },
  },
  radiology: {
    select: {
      id: true,
      appointmentAt: true,
      // Radiologist (a staff Person) + designation / department / category — the
      // combined Order Console's "Consultant / Radiologist" column.
      radiologist: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          designation: true,
        },
      },
      radiologistDepartment: { select: { id: true, name: true } },
      radiologistCategory: { select: { id: true, name: true } },
      radiologyTechnician: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  },
  payments: {
    where: { deletedAt: null },
    select: {
      id: true,
      totalAmount: true,
      orderDiscount: true,
      orderDiscountMode: true,
      orderDiscountValue: true,
      netAmount: true,
      paidAmount: true,
      tdsDeduction: true,
      paymentMode: true,
      entryType: true,
      refundAmount: true,
      refundCharge: true,
      reference: true,
      paymentDate: true,
      createdAt: true,
      // Set on a row the system wrote to carry an invoice receipt onto this order. Its
      // `tdsDeduction` is the TDS part of that share: it settles the order but is not
      // cash collected (see `OrderService.orderLevelFigures`).
      invoicePaymentId: true,
      // The staff Person who recorded this ledger row — the Finance Collection
      // report shows the collector, and the Refund report the refunder.
      collectedBy: true,
    },
  },
  // The order(s) this quote was converted into — used to surface "View Order"
  // on a CONVERTED quotation. Empty for ordinary (non-quote) orders.
  convertedOrder: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true, orderCode: true, externalOrderId: true },
  },
  // Parent (main) order of a combined sub-order row — lets a CHILD billing/console
  // row display the Main Order ID it belongs to. Null for STANDALONE orders.
  parentOrder: {
    select: { id: true, orderCode: true, externalOrderId: true },
  },
  // CHILD sub-orders of a combined (PARENT) order, with the item + payment fields
  // needed to aggregate the parent's billing figures for the grouped Billings
  // "All" row (a PARENT carries no items/payments of its own). Empty for
  // STANDALONE / CHILD rows, so this adds no weight to section-scoped lists.
  childOrders: {
    where: { deletedAt: null },
    select: {
      id: true,
      section: true,
      status: true,
      cancellationCharge: true,
      items: {
        where: { deletedAt: null },
        select: {
          id: true,
          direct: true,
          unitPrice: true,
          discount: true,
          branchLabTest: {
            select: {
              id: true,
              testName: true,
              isBillOnlyTest: true,
              // TAT + reports so a combined PARENT's per-section sub-row (the "All"
              // console grouping) can show its own TaT and Order Status.
              tatMinValue: true,
              tatMinUnit: true,
              tatMaxValue: true,
              tatMaxUnit: true,
            },
          },
          branchLabPanel: {
            select: {
              id: true,
              panelName: true,
              isBillOnlyTest: true,
              tatMinValue: true,
              tatMinUnit: true,
              tatMaxValue: true,
              tatMaxUnit: true,
            },
          },
          branchRadiologyTestId: true,
          branchRadiologyPanelId: true,
          branchRadiologyTest: {
            select: {
              id: true,
              testName: true,
              isBillOnlyTest: true,
              tatMinValue: true,
              tatMinUnit: true,
              tatMaxValue: true,
              tatMaxUnit: true,
            },
          },
          branchRadiologyPanel: {
            select: {
              id: true,
              panelName: true,
              isBillOnlyTest: true,
              tatMinValue: true,
              tatMinUnit: true,
              tatMaxValue: true,
              tatMaxUnit: true,
            },
          },
          // Per-item reports → the child's own "Order Status" (diagnostics).
          labReports: {
            where: { deletedAt: null },
            select: { status: true, memberBranchLabTestId: true },
          },
        },
      },
      // Consultant / Radiologist per child sub-order (for the grouped sub-row).
      opd: {
        select: {
          doctor: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              signatoryDesignation: true,
            },
          },
        },
      },
      radiology: {
        select: {
          radiologist: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              designation: true,
            },
          },
          radiologistDepartment: { select: { id: true, name: true } },
          radiologistCategory: { select: { id: true, name: true } },
        },
      },
      payments: {
        where: { deletedAt: null },
        select: {
          totalAmount: true,
          orderDiscount: true,
          orderDiscountMode: true,
          orderDiscountValue: true,
          netAmount: true,
          paidAmount: true,
          tdsDeduction: true,
          refundAmount: true,
          refundCharge: true,
        },
      },
    },
  },
} satisfies Prisma.OrderInclude;

/**
 * `include` for the Finance → Billing endpoints: the order-list display refs PLUS
 * each item's `unitPrice` / `discount` / test / panel ids, so the shared
 * financial-allocation layer can split order-level money across the test/panel
 * lines (see `OrderService.allocateOrderLines`).
 */
export const BILLING_ORDER_INCLUDE = {
  ...ORDER_LIST_INCLUDE,
  items: {
    where: { deletedAt: null },
    select: {
      id: true,
      direct: true,
      unitPrice: true,
      discount: true,
      branchLabTestId: true,
      branchLabPanelId: true,
      branchLabTest: {
        select: {
          id: true,
          testName: true,
          testCode: true,
          sourceLabTestId: true,
          departmentId: true,
          categoryId: true,
          subCategoryId: true,
        },
      },
      branchLabPanel: {
        select: {
          id: true,
          panelName: true,
          panelCode: true,
          sourceLabPanelId: true,
          departmentId: true,
          categoryId: true,
        },
      },
    },
  },
} satisfies Prisma.OrderInclude;

/** A billing order with item prices + payments, ready for allocation. */
export type BillingOrder = Prisma.OrderGetPayload<{
  include: typeof BILLING_ORDER_INCLUDE;
}>;

/**
 * One detailed-records row for a Billing dimension: the order's display refs plus
 * the money figures **for that dimension** — order-level for `all`/`userwise`/
 * `b2b`/`ref-by`, and the sum of the order's allocated test/panel lines for
 * `lab-test`/`lab-panel`. Field names mirror {@link OrderListRow} so the frontend
 * mapper is shared.
 */
export type BillingRecordRow = BillingOrder & {
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  tdsAmount: number;
  dueAmount: number;
  paidAmount: number;
  /** Collection payment-mode breakdown of the row's paid (whole rupees). */
  cash: number;
  upi: number;
  bankTransfer: number;
  debitCard: number;
  creditCard: number;
  /** Refund total (Refund report) + cancellation charge (Cancel report). */
  refundAmount: number;
  cancelAmount: number;
  /**
   * Settlement reservation info (Collection report). How much of this record's
   * collected amount is already reserved by non-rejected settlements, and the
   * remaining unsettled amount. Used to disable fully-settled records from
   * Create-Settlement selection.
   */
  settlementSettled?: number;
  settlementRemaining?: number;
  /**
   * Per-payment identity (Collection report only — the report is re-grained to one
   * row per collected payment). `paymentId` is the record's identity + the
   * settlement source; the rest describe that single receipt. Absent on the other
   * reports (which stay order-grained).
   */
  paymentId?: string;
  paymentMode?: string;
  paymentReference?: string | null;
  paymentDate?: Date | null;
  /** When this payment was recorded (Collection report only) — its true time of day. */
  paymentRecordedAt?: Date;
  /**
   * The `Person.id` who recorded this collected payment (Collection report only —
   * from the source `PaymentDetails.collectedBy`). Resolved to a name in
   * {@link responsibleUser}; falls back to the order's creator when the payment
   * never captured a collector.
   */
  paymentCollectedById?: string | null;
  /**
   * Finance-report display fields (attached by `billingRecords`, every report):
   * `dateTimeDisplay` is the row's localised `"YYYY-MM-DD HH:mm"` moment (the
   * order's date+time, or the payment's for Collection) — fixes the FE showing
   * `00:00` from the date-only `orderDate`. `responsibleUser` is the name of the
   * person the report holds responsible: the order creator (Billing/Outstanding),
   * the payment collector (Collection), the refunder (Refund) or the canceller
   * (Cancel). Null when no actor was recorded (historical rows).
   */
  dateTimeDisplay?: string;
  responsibleUser?: string | null;
  /**
   * The `Person.id` that {@link responsibleUser} was resolved from (same actor:
   * order creator / payment collector / refunder / canceller). Keys the
   * frontend's Userwise PDF grouping so two users sharing a display name are
   * never merged. Null when no actor was recorded.
   */
  responsibleUserId?: string | null;
  /**
   * The resolved display name of the order's ORIGINAL creator (`Order.createdBy`),
   * attached by `billingRecords` for EVERY report. Distinct from
   * {@link responsibleUser}, which on Collection/Refund/Cancel is the
   * action-performer (collector / refunder / canceller) — this is always the order
   * creator, so each Finance page can show a consistent "Order Created By" column.
   * Null when the order has no recorded creator (never a made-up name).
   */
  orderCreatedByName?: string | null;
  /**
   * Invoice-lock (Outstanding report). Whether an active invoice has already been
   * generated for this order, and that invoice's number. Drives the frontend's
   * disabled "Create Invoice" selection checkbox so a record can't be invoiced
   * twice (the backend double-invoice guard is the non-bypassable backstop).
   * Absent on the other reports (which don't drive invoice creation).
   */
  hasInvoice?: boolean;
  invoiceCode?: string | null;
};

/**
 * One order row for the listing endpoint: the order + refs + item count, plus
 * the payment rollups (`grossAmount`/`discountAmount`/`netAmount`) and the
 * `effectiveQuotationStatus` (stored `quotationStatus` upgraded to EXPIRED when
 * `quotationValidTill` has passed).
 */
export type OrderListRow = Prisma.OrderGetPayload<{
  include: typeof ORDER_LIST_INCLUDE;
}> & {
  itemCount: number;
  /**
   * Count of the order's active items with a `collectedAt` timestamp. Only the
   * Order Overview's Collect stamps it, so do NOT use it for "Sample Status" —
   * use {@link OrderListRow.collectionStatus}.
   */
  collectedItemCount: number;
  /**
   * Sample Status: `PENDING` / `PARTIAL` / `COLLECTED`, derived from the order's
   * samples (`OrderSample.collectedAt`, cancelled and removed-test samples left
   * out) so every collect path counts. Same rule as the Accession list's
   * `collectionStatus` and the `sampleStatus` filter.
   */
  collectionStatus: CollectionProgress;
  /**
   * Order-level reporting progress, derived per-test from each item's LabReport
   * ({@link deriveReportStatus}). This is the Order Console's "Order Status".
   */
  reportStatus: OrderReportStatus;
  /**
   * Per-{@link LabReportStatus} report counts for this order ({@link
   * deriveReportStatusCounts}) — all nine statuses, counted per report so they
   * reconcile with the technician worklist. Drives the Order Console's "Report
   * Status" column (count-per-status, each in its status colour).
   */
  reportStatusCounts: ReportStatusCounts;
  /**
   * Display names of the order's active items, in order ({@link orderItemNames})
   * — drives the Order Console's "Order Item" column and its "+N more" tooltip.
   */
  itemNames: string[];
  /**
   * The same entries as `itemNames` (same order), each with the ordered member tests of a panel line
   * ({@link orderItemDetails}) — drives the Order Console's panel hover.
   */
  itemDetails: OrderItemDetail[];
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  /** Sum of `tdsDeduction` across the active payment ledger (TDS withheld). */
  tdsAmount: number;
  /** Outstanding balance for the row: `netAmount − paidAmount`, floored at 0. */
  dueAmount: number;
  /**
   * Gross sum of `paidAmount` across the active payment ledger (money collected;
   * unaffected by cancellation charges/refunds — those are reported separately so
   * every existing consumer keeps its meaning).
   */
  paidAmount: number;
  /** Sum of `refundAmount` across REFUND rows — money returned to the patient. */
  refundedAmount: number;
  /** Sum of `refundCharge` across REFUND rows — fee retained on standalone refunds. */
  refundChargeTotal: number;
  effectiveQuotationStatus: QuotationStatus | null;
  /**
   * Runtime-computed quotation expiry (Quotations screen only): the order date
   * (or `createdAt`) plus the branch's current validity window. Null on
   * non-quotation listings or when no branch/settings are resolvable.
   */
  computedQuotationExpiryAt: Date | null;
  /**
   * The order this quote was converted into (most recent active one), or null.
   * `convertedOrderCode` prefers the user-facing external id, falling back to the
   * internal order code — used to surface the "View Order" link on a CONVERTED
   * quotation row.
   */
  convertedOrderId: string | null;
  convertedOrderCode: string | null;
  /**
   * Whether an invoice has been generated for this order — true when an active
   * (non-deleted) `InvoiceSourceOrder` link to a non-deleted invoice exists.
   * Drives the frontend "invoice-locked" restriction (an invoiced order can no
   * longer be updated or cancelled), regardless of the invoice's payment status.
   * A cancelled invoice soft-deletes its links, so this returns to false.
   */
  hasInvoice: boolean;
  /** The invoice number of the active invoice linked to this order, if any. */
  invoiceCode: string | null;
  /**
   * Radiology "Order Status": the aggregated current stage of the order's
   * `RadiologyStudy` rows (the least-advanced active study, or CANCELLED when all
   * are cancelled). Null for non-radiology orders (no studies). Drives the
   * Radiology Order Console's Order Status column.
   */
  radiologyStatus: RadiologyStudyStatus | null;
  /**
   * The distinct department names of the order's radiology studies (resolved
   * from each test's `departmentId`). Empty for non-radiology orders. Drives the
   * Radiology Order Console's Department column.
   */
  radiologyDepartments: string[];
  /**
   * The order's "Consultant / Radiologist" for the combined Order Console: the
   * radiologist's name (radiology orders) else the OPD consultant's name, else
   * null (a pure diagnostics order has neither). See {@link deriveConsultant}.
   */
  consultantName: string | null;
  /** The consultant/radiologist's designation (parenthesised next to the name). */
  consultantDesignation: string | null;
  /**
   * Aggregated turnaround time across the order's items — the shortest `tatMin`
   * and the longest `tatMax`, each keeping its own value+unit so the frontend
   * formats it with the same logic as create-order/add-tests. All null when no
   * item carries TAT. Drives the combined Order Console's "TaT" column.
   * See {@link deriveOrderTat}.
   */
  tatMinValue: number | null;
  tatMinUnit: TatUnit | null;
  tatMaxValue: number | null;
  tatMaxUnit: TatUnit | null;
  /**
   * The order's per-section sub-orders for the combined ("All") Order Console,
   * where each logical order is ONE grouped row stacking its sub-orders. A
   * standalone order yields a single entry (itself); a combined PARENT yields one
   * per CHILD sub-order (Diagnostics / Radiology / OPD). Only populated in grouped
   * mode (`groupCombined=true`); absent/undefined otherwise. See
   * {@link buildOrderSubRows}.
   */
  subOrders?: OrderSubRow[];
  /**
   * The module sections this order spans, derived from its items (and the OPD
   * relation): `DIAGNOSTICS` when it has any lab test/panel or free-text item,
   * `RADIOLOGY` when it has any radiology test/panel item, `OPD` when it has an OPD
   * relation. A mixed lab+radiology order carries both. The frontend uses this to
   * route a row into the Diagnostics vs Radiology panels and to label the Billing
   * "Module" column (showing "Combined" when more than one section is present).
   */
  sections: OrderSection[];
  /**
   * Why the lab side stops this order being cancelled right now: `RESULT_DONE`
   * (a test, at any branch, is Result Done / Approved / Published); null when
   * cancelling is allowed. Drives the disabled Cancel action;
   * `OrderService.cancel` enforces the same rule.
   */
  cancelBlockedReason: 'RESULT_DONE' | null;
  /**
   * How many notes `GET /orders/:id/notes` lists per category - the Order
   * Console's notes icons (Order Notes beside the Order ID; Sample / Technician
   * Notes beside the Sample Status). Only present when the list was asked with
   * `includeNoteCounts=true`.
   */
  noteCounts?: NoteCounts;
};

/**
 * A module section an order can belong to, derived from its items/relations.
 * Re-exports the Prisma `OrderSection` enum (DIAGNOSTICS / RADIOLOGY / OPD) so
 * the derived `sections` arrays and the stored child-order `section` column
 * share one type.
 */
export type OrderSection = PrismaOrderSection;

/**
 * One branch's row in the Create Order cross-branch dues breakdown: the patient's
 * outstanding total at that branch, how many orders carry it, and the oldest such
 * order's date. `isCurrentBranch` pins the active branch to the top and is the
 * only branch where dues can be collected (`Collect Here = Yes`); `isActive`
 * reflects the branch's own ACTIVE status so a deactivated branch can be shown as
 * "Inactive here." and never treated as a collection location.
 */
export interface BranchDueRow {
  branchId: string;
  branchName: string;
  isActive: boolean;
  isCurrentBranch: boolean;
  orderCount: number;
  totalDue: number;
  oldestDueOrderDate: Date | null;
}

/**
 * The Create Order patient-dues read: the active-branch outstanding (`outstanding`
 * — drives the clear-dues cap + previous-dues gate), the business-wide total
 * (`businessWideOutstanding` — collapses to `outstanding` without the cross-branch
 * permission), and the per-branch `branches` breakdown for the dues modal.
 */
export interface PatientDuesResult {
  outstanding: number;
  businessWideOutstanding: number;
  branches: BranchDueRow[];
}
