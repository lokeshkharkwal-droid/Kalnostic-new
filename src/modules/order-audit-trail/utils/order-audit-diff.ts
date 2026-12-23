import { Prisma } from '@prisma/client';
import { formatMoney } from '../../../common/utils/money-format.util';
import { sampleSourceLabel } from '../../../common/utils/sample-source-label.util';
import type {
  OrderAuditChange,
  OrderAuditChangeKind,
  OrderAuditEvent,
  OrderAuditSection,
  OrderAuditValue,
  OrderAuditValueType,
} from '../entities/order-audit-trail.entity';

/**
 * Pure helpers of the Order Audit Trail: turn an order row into a display-ready
 * snapshot, diff two snapshots field by field, and word the result for the
 * `audit_logs` description / Operations › Audit detail. No I/O here, so every
 * rule is unit-tested (order-audit-diff.spec.ts).
 */

/* ------------------------------------------------------------------ */
/* Snapshot                                                            */
/* ------------------------------------------------------------------ */

/** One live order line, display-ready (names frozen at write time). */
export interface OrderAuditItemSnapshot {
  id: string;
  /** "Lab Test" / "Lab Panel" / "Item" (a direct line). */
  kind: string;
  name: string;
  code: string | null;
  price: number;
  /** e.g. `10% (₹50.00)` or `₹50.00`; null = no discount. */
  discount: string | null;
  outsourceCenter: string | null;
  /** Panel: names of the selected member tests (sorted). */
  members: string[];
}

/** The tracked state of an order at one moment. */
export interface OrderAuditSnapshot {
  orderCode: string;
  fields: Record<string, OrderAuditValue>;
  items: OrderAuditItemSnapshot[];
}

/** One tracked order field. `key` indexes {@link OrderAuditSnapshot.fields}. */
interface OrderAuditFieldDef {
  key: string;
  section: OrderAuditSection;
  label: string;
  type: OrderAuditValueType;
}

/**
 * Billing-type sub-form keys (`orders.billing_details` JSON), labelled like the
 * Create Order form. Kept in the order the form shows them.
 */
const BILLING_DETAIL_LABELS: Array<[string, string]> = [
  ['insProvider', 'Insurance Provider'],
  ['insPolicyNo', 'Policy Number'],
  ['insType', 'Insurance Type'],
  ['insPolicyHolder', 'Policy Holder Name'],
  ['insTpaName', 'TPA Name'],
  ['insPolicyStart', 'Policy Valid From'],
  ['insPolicyEnd', 'Policy Valid To'],
  ['insCoverageType', 'Coverage Type'],
  ['insTpaApproval', 'TPA Approval No.'],
  ['insPreAuthStatus', 'Pre-Auth Status'],
  ['insApprovedAmount', 'Approved Amount'],
  ['corpCompany', 'Company Name'],
  ['corpEmployeeId', 'Employee ID'],
  ['corpDepartment', 'Department'],
  ['corpApprovalRequired', 'Approval Required'],
  ['corpApprovalNumber', 'Approval Number'],
  ['govSchemeName', 'Scheme Name'],
  ['govBeneficiaryId', 'Beneficiary ID'],
  ['govVerified', 'Verified'],
  ['tpaDirectName', 'TPA Name (Direct)'],
  ['tpaAuthNumber', 'Authorization Number'],
  ['tpaApprovalStatus', 'Approval Status'],
];

/** Every tracked order field, in display order (section by section). */
export const ORDER_AUDIT_FIELDS: OrderAuditFieldDef[] = [
  // Referral Details
  {
    key: 'referredBy',
    section: 'Referral Details',
    label: 'Referred By',
    type: 'text',
  },
  {
    key: 'referralPanel',
    section: 'Referral Details',
    label: 'Referral Panel',
    type: 'text',
  },
  {
    key: 'b2bClient',
    section: 'Referral Details',
    label: 'B2B Client',
    type: 'text',
  },
  {
    key: 'internalReferral',
    section: 'Referral Details',
    label: 'Int. Referral User',
    type: 'text',
  },
  {
    key: 'externalReferral',
    section: 'Referral Details',
    label: 'External Referral',
    type: 'text',
  },
  {
    key: 'labTestList',
    section: 'Referral Details',
    label: 'Lab Test List',
    type: 'text',
  },
  {
    key: 'labPanelList',
    section: 'Referral Details',
    label: 'Lab Panel List',
    type: 'text',
  },
  // Order Details
  {
    key: 'status',
    section: 'Order Details',
    label: 'Order Status',
    type: 'text',
  },
  {
    key: 'externalOrderId',
    section: 'Order Details',
    label: 'External Order ID',
    type: 'text',
  },
  {
    key: 'orderDate',
    section: 'Order Details',
    label: 'Order Date',
    type: 'date',
  },
  {
    key: 'orderTime',
    section: 'Order Details',
    label: 'Order Time',
    type: 'text',
  },
  {
    key: 'orderType',
    section: 'Order Details',
    label: 'Order Type',
    type: 'text',
  },
  {
    key: 'billingType',
    section: 'Order Details',
    label: 'Billing Type',
    type: 'text',
  },
  ...BILLING_DETAIL_LABELS.map(
    ([k, label]): OrderAuditFieldDef => ({
      key: `billingDetails.${k}`,
      section: 'Order Details',
      label,
      type: 'text',
    }),
  ),
  {
    key: 'isUrgentBill',
    section: 'Order Details',
    label: 'Urgent Bill',
    type: 'boolean',
  },
  {
    key: 'isEmergencyPricing',
    section: 'Order Details',
    label: 'Emergency Pricing',
    type: 'boolean',
  },
  {
    key: 'isPregnant',
    section: 'Order Details',
    label: 'Pregnant',
    type: 'boolean',
  },
  {
    key: 'isBillGenerated',
    section: 'Order Details',
    label: 'Generate Bill',
    type: 'boolean',
  },
  {
    key: 'orderNotes',
    section: 'Order Details',
    label: 'Order Notes',
    type: 'text',
  },
  {
    key: 'appointmentAt',
    section: 'Order Details',
    label: 'Appointment Date & Time',
    type: 'datetime',
  },
  {
    key: 'quotationStatus',
    section: 'Order Details',
    label: 'Quotation Status',
    type: 'text',
  },
  {
    key: 'quotationValidTill',
    section: 'Order Details',
    label: 'Quotation Valid Till',
    type: 'date',
  },
  // Diagnostics (order lines are diffed separately, by line id)
  {
    key: 'sampleSource',
    section: 'Diagnostics',
    label: 'Sample Source',
    type: 'text',
  },
  {
    key: 'sampleCollectionCharges',
    section: 'Diagnostics',
    label: 'Sample Collection Charges',
    type: 'money',
  },
  {
    key: 'logisticsSuppliedBy',
    section: 'Diagnostics',
    label: 'Logistics Supplied By',
    type: 'text',
  },
  {
    key: 'isFasting',
    section: 'Diagnostics',
    label: 'Fasting',
    type: 'boolean',
  },
  {
    key: 'isHomeVisit',
    section: 'Diagnostics',
    label: 'Home Visit',
    type: 'boolean',
  },
  {
    key: 'collectionAddress',
    section: 'Diagnostics',
    label: 'Collection Address',
    type: 'text',
  },
  {
    key: 'phlebotomist',
    section: 'Diagnostics',
    label: 'Phlebotomist',
    type: 'text',
  },
  {
    key: 'visitCharges',
    section: 'Diagnostics',
    label: 'Visit Charges',
    type: 'money',
  },
  {
    key: 'collectionAt',
    section: 'Diagnostics',
    label: 'Collection Date & Time',
    type: 'datetime',
  },
  {
    key: 'diagnosticPanel',
    section: 'Diagnostics',
    label: 'Diagnostic Panel',
    type: 'text',
  },
  {
    key: 'prescription',
    section: 'Diagnostics',
    label: 'Prescription',
    type: 'text',
  },
  // OPD
  { key: 'opdDoctor', section: 'OPD', label: 'Doctor Name', type: 'text' },
  { key: 'opdDepartment', section: 'OPD', label: 'Department', type: 'text' },
  {
    key: 'opdConsultantType',
    section: 'OPD',
    label: 'Consultation Type',
    type: 'text',
  },
  { key: 'opdVisitType', section: 'OPD', label: 'Visit Type', type: 'text' },
  {
    key: 'opdConsultationAt',
    section: 'OPD',
    label: 'Consultation Date & Time',
    type: 'datetime',
  },
  // Radiology
  {
    key: 'radiologist',
    section: 'Radiology',
    label: 'Radiologist Name',
    type: 'text',
  },
  {
    key: 'radiologyTechnician',
    section: 'Radiology',
    label: 'Technician Name',
    type: 'text',
  },
  {
    key: 'radiologyAppointmentAt',
    section: 'Radiology',
    label: 'Appointment Date & Time',
    type: 'datetime',
  },
  // Billing (derived rollups the save recomputed)
  {
    key: 'grossAmount',
    section: 'Billing',
    label: 'Gross Amount',
    type: 'money',
  },
  {
    key: 'discountAmount',
    section: 'Billing',
    label: 'Discount',
    type: 'money',
  },
  { key: 'netAmount', section: 'Billing', label: 'Net Amount', type: 'money' },
  {
    key: 'paidAmount',
    section: 'Billing',
    label: 'Paid Amount',
    type: 'money',
  },
  {
    key: 'balanceAmount',
    section: 'Billing',
    label: 'Due Amount',
    type: 'money',
  },
  {
    key: 'refundedAmount',
    section: 'Billing',
    label: 'Refunded Amount',
    type: 'money',
  },
  {
    key: 'cancellationCharge',
    section: 'Billing',
    label: 'Cancellation Charge',
    type: 'money',
  },
  {
    key: 'paymentStatus',
    section: 'Billing',
    label: 'Payment Status',
    type: 'text',
  },
  {
    key: 'refundStatus',
    section: 'Billing',
    label: 'Refund Status',
    type: 'text',
  },
];

/** Prisma `select` that loads everything {@link toOrderAuditSnapshot} needs. */
export const ORDER_AUDIT_SELECT = {
  id: true,
  orderCode: true,
  status: true,
  externalOrderId: true,
  orderDate: true,
  orderTime: true,
  orderType: true,
  billingType: true,
  billingDetails: true,
  isUrgentBill: true,
  isEmergencyPricing: true,
  isPregnant: true,
  isBillGenerated: true,
  orderNotes: true,
  appointmentAt: true,
  quotationStatus: true,
  quotationValidTill: true,
  b2bClient: true,
  branchLabTestListId: true,
  branchLabPanelListId: true,
  grossAmount: true,
  discountAmount: true,
  netAmount: true,
  paidAmount: true,
  balanceAmount: true,
  refundedAmount: true,
  cancellationCharge: true,
  paymentStatus: true,
  refundStatus: true,
  referredByDoctor: {
    select: { firstName: true, middleName: true, lastName: true },
  },
  referralPanel: { select: { name: true } },
  internalReferral: {
    select: { firstName: true, lastName: true, fullName: true },
  },
  externalReferral: { select: { name: true } },
  items: {
    where: { deletedAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      direct: true,
      unitPrice: true,
      discount: true,
      discountMode: true,
      discountValue: true,
      selectedMemberBranchLabTestIds: true,
      branchLabTest: { select: { testName: true, testCode: true } },
      branchLabPanel: { select: { panelName: true, panelCode: true } },
      outsourceCenter: { select: { name: true } },
    },
  },
  diagnostics: {
    select: {
      deletedAt: true,
      prescriptionUrl: true,
      sampleSource: true,
      sampleCollectionCharges: true,
      logisticsSuppliedBy: true,
      isFasting: true,
      isHomeVisit: true,
      collectionAddress: true,
      visitCharges: true,
      collectionAt: true,
      diagnosticPanel: { select: { panelName: true } },
      phlebotomist: {
        select: { firstName: true, middleName: true, lastName: true },
      },
    },
  },
  opd: {
    select: {
      deletedAt: true,
      consultantType: true,
      visitType: true,
      consultationAt: true,
      doctor: { select: { firstName: true, lastName: true } },
      department: { select: { name: true } },
    },
  },
  radiology: {
    select: {
      deletedAt: true,
      appointmentAt: true,
      radiologist: {
        select: { firstName: true, middleName: true, lastName: true },
      },
      radiologyTechnician: {
        select: { firstName: true, middleName: true, lastName: true },
      },
    },
  },
} satisfies Prisma.OrderSelect;

/** An order row loaded with {@link ORDER_AUDIT_SELECT}. */
export type OrderAuditRow = Prisma.OrderGetPayload<{
  select: typeof ORDER_AUDIT_SELECT;
}>;

/** Names the row itself can't carry (logical refs without a relation). */
export interface OrderAuditLookups {
  labTestListName?: string | null;
  labPanelListName?: string | null;
  /** branch_lab_tests id → test name, for panel member selections. */
  memberTestNames?: Map<string, string>;
}

/** `ENUM_VALUE` → `Enum Value`. */
export function humanizeEnum(value: string | null | undefined): string | null {
  if (!value) return null;
  return value
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

const ORDER_STATUS_LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  QUOTE: 'Quotation',
  APPOINTMENT: 'Appointment',
  ORDER: 'Order',
  CANCELLED: 'Cancelled',
};
const ORDER_TYPE_LABEL: Record<string, string> = {
  WALK_IN: 'Walk-in',
  APP: 'App',
  WEBSITE: 'Website',
};
const BILLING_TYPE_LABEL: Record<string, string> = {
  CASH_CLIENT: 'Cash Client',
  INSURANCE: 'Insurance',
  CORPORATE: 'Corporate',
  GOVERNMENT_SCHEME: 'Government Scheme',
  TPA: 'TPA',
};

/** `First Middle Last`, skipping blanks; null when nothing is left. */
export function personName(
  p:
    | {
        firstName?: string | null;
        middleName?: string | null;
        lastName?: string | null;
      }
    | null
    | undefined,
): string | null {
  if (!p) return null;
  const name = [p.firstName, p.middleName, p.lastName]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' ');
  return name || null;
}

/** A @db.Date column as `YYYY-MM-DD`. */
function dateOnly(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

/** A timestamp as an ISO string (the frontend formats it in local time). */
function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

/** The file name of an uploaded prescription URL (last path segment). */
function fileNameOf(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  const last =
    (url.split('?')[0] ?? url).split('/').filter(Boolean).pop() ?? url;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Display text of a line discount: `10% (₹50.00)` / `₹50.00`; null = none. */
export function discountText(
  amount: number,
  mode: string | null | undefined,
  value: number | null | undefined,
): string | null {
  if (!amount && !value) return null;
  if (mode === 'PERCENT' && value != null) {
    return `${value}% (₹${formatMoney(amount)})`;
  }
  return `₹${formatMoney(amount)}`;
}

/**
 * Build the display-ready snapshot of an order row: every tracked field becomes
 * a name / label / ISO string / number, and every live line one item.
 * @param row the order loaded with {@link ORDER_AUDIT_SELECT}
 * @param lookups names of logical references (lists, panel member tests)
 */
export function toOrderAuditSnapshot(
  row: OrderAuditRow,
  lookups: OrderAuditLookups = {},
): OrderAuditSnapshot {
  const billingDetails =
    row.billingDetails && typeof row.billingDetails === 'object'
      ? (row.billingDetails as Record<string, unknown>)
      : {};
  const diag =
    row.diagnostics && !row.diagnostics.deletedAt ? row.diagnostics : null;
  const opd = row.opd && !row.opd.deletedAt ? row.opd : null;
  const rad = row.radiology && !row.radiology.deletedAt ? row.radiology : null;
  const internal = row.internalReferral;

  const fields: Record<string, OrderAuditValue> = {
    referredBy: personName(row.referredByDoctor),
    referralPanel: row.referralPanel?.name ?? null,
    b2bClient: humanizeEnum(row.b2bClient),
    internalReferral: internal
      ? internal.fullName?.trim() || personName(internal)
      : null,
    externalReferral: row.externalReferral?.name ?? null,
    labTestList: lookups.labTestListName ?? null,
    labPanelList: lookups.labPanelListName ?? null,
    status: ORDER_STATUS_LABEL[row.status] ?? humanizeEnum(row.status),
    externalOrderId: row.externalOrderId,
    orderDate: dateOnly(row.orderDate),
    orderTime: row.orderTime,
    orderType: ORDER_TYPE_LABEL[row.orderType] ?? humanizeEnum(row.orderType),
    billingType:
      BILLING_TYPE_LABEL[row.billingType] ?? humanizeEnum(row.billingType),
    isUrgentBill: row.isUrgentBill,
    isEmergencyPricing: row.isEmergencyPricing,
    isPregnant: row.isPregnant,
    isBillGenerated: row.isBillGenerated,
    orderNotes: row.orderNotes,
    appointmentAt: isoOrNull(row.appointmentAt),
    quotationStatus: humanizeEnum(row.quotationStatus),
    quotationValidTill: dateOnly(row.quotationValidTill),
    sampleSource: diag ? sampleSourceLabel(diag.sampleSource) || null : null,
    sampleCollectionCharges: diag?.sampleCollectionCharges ?? 0,
    logisticsSuppliedBy: diag?.logisticsSuppliedBy ?? null,
    isFasting: diag?.isFasting ?? false,
    isHomeVisit: diag?.isHomeVisit ?? false,
    collectionAddress: diag?.collectionAddress ?? null,
    phlebotomist: personName(diag?.phlebotomist),
    visitCharges: diag?.visitCharges ?? 0,
    collectionAt: isoOrNull(diag?.collectionAt),
    diagnosticPanel: diag?.diagnosticPanel?.panelName ?? null,
    prescription: fileNameOf(diag?.prescriptionUrl),
    opdDoctor: personName(opd?.doctor),
    opdDepartment: opd?.department?.name ?? null,
    opdConsultantType: humanizeEnum(opd?.consultantType),
    opdVisitType: humanizeEnum(opd?.visitType),
    opdConsultationAt: isoOrNull(opd?.consultationAt),
    radiologist: personName(rad?.radiologist),
    radiologyTechnician: personName(rad?.radiologyTechnician),
    radiologyAppointmentAt: isoOrNull(rad?.appointmentAt),
    grossAmount: row.grossAmount,
    discountAmount: row.discountAmount,
    netAmount: row.netAmount,
    paidAmount: row.paidAmount,
    balanceAmount: row.balanceAmount,
    refundedAmount: row.refundedAmount,
    cancellationCharge: Number(row.cancellationCharge ?? 0),
    paymentStatus: humanizeEnum(row.paymentStatus),
    refundStatus: humanizeEnum(row.refundStatus),
  };
  for (const [k] of BILLING_DETAIL_LABELS) {
    const v = billingDetails[k];
    fields[`billingDetails.${k}`] =
      v === undefined || v === null
        ? null
        : typeof v === 'string' ||
            typeof v === 'number' ||
            typeof v === 'boolean'
          ? String(v)
          : JSON.stringify(v);
  }

  const memberNames = lookups.memberTestNames ?? new Map<string, string>();
  const items: OrderAuditItemSnapshot[] = row.items.map((it) => {
    const isPanel = !!it.branchLabPanel;
    const isTest = !!it.branchLabTest;
    return {
      id: it.id,
      kind: isPanel ? 'Lab Panel' : isTest ? 'Lab Test' : 'Item',
      name:
        it.branchLabPanel?.panelName ??
        it.branchLabTest?.testName ??
        it.direct ??
        'Item',
      code: it.branchLabPanel?.panelCode ?? it.branchLabTest?.testCode ?? null,
      price: it.unitPrice,
      discount: discountText(
        Number(it.discount ?? 0),
        it.discountMode,
        it.discountValue,
      ),
      outsourceCenter: it.outsourceCenter?.name ?? null,
      members: isPanel
        ? it.selectedMemberBranchLabTestIds
            .map((id) => memberNames.get(id) ?? id)
            .sort((a, b) => a.localeCompare(b))
        : [],
    };
  });

  return { orderCode: row.orderCode, fields, items };
}

/* ------------------------------------------------------------------ */
/* Diff                                                                */
/* ------------------------------------------------------------------ */

/** Normalise one value of a given type so equal values compare equal. */
function normalize(
  type: OrderAuditValueType,
  v: OrderAuditValue | undefined,
): OrderAuditValue {
  switch (type) {
    case 'boolean':
      return v === true;
    case 'money': {
      const n = Number(v ?? 0);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
    }
    default: {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      return s === '' ? null : s;
    }
  }
}

/** Nothing worth showing for a brand-new order (blank text, false, ₹0). */
function isBlank(type: OrderAuditValueType, v: OrderAuditValue): boolean {
  if (v === null) return true;
  if (type === 'boolean') return v === false;
  if (type === 'money') return v === 0;
  return false;
}

/** ADDED when there was no value, REMOVED when there is none now, else CHANGED. */
function kindOf(
  type: OrderAuditValueType,
  oldValue: OrderAuditValue,
  newValue: OrderAuditValue,
): OrderAuditChangeKind {
  if (type === 'boolean' || type === 'money') return 'CHANGED';
  if (oldValue === null) return 'ADDED';
  if (newValue === null) return 'REMOVED';
  return 'CHANGED';
}

/**
 * Compare one field. Returns the change, or null when the normalised values
 * are equal. Shared with the patient / payment trails.
 */
export function fieldChange(
  section: OrderAuditSection,
  field: string,
  label: string,
  type: OrderAuditValueType,
  before: OrderAuditValue | undefined,
  after: OrderAuditValue | undefined,
): OrderAuditChange | null {
  const oldValue = normalize(type, before);
  const newValue = normalize(type, after);
  if (oldValue === newValue) return null;
  return {
    section,
    field,
    label,
    type,
    change: kindOf(type, oldValue, newValue),
    oldValue,
    newValue,
  };
}

/** `Complete Blood Count (CBC) — ₹500.00` */
export function itemText(it: OrderAuditItemSnapshot): string {
  const code = it.code ? ` (${it.code})` : '';
  return `${it.name}${code} — ₹${formatMoney(it.price)}`;
}

/** Changes of the order lines: added / removed lines, then edits of kept lines. */
function diffItems(
  before: OrderAuditItemSnapshot[],
  after: OrderAuditItemSnapshot[],
): OrderAuditChange[] {
  const beforeById = new Map(before.map((i) => [i.id, i]));
  const afterIds = new Set(after.map((i) => i.id));
  const out: OrderAuditChange[] = [];

  for (const it of after) {
    if (beforeById.has(it.id)) continue;
    out.push({
      section: 'Diagnostics',
      field: `item:${it.id}`,
      label: it.kind,
      type: 'text',
      change: 'ADDED',
      oldValue: null,
      newValue: itemText(it),
    });
  }
  for (const it of before) {
    if (afterIds.has(it.id)) continue;
    out.push({
      section: 'Diagnostics',
      field: `item:${it.id}`,
      label: it.kind,
      type: 'text',
      change: 'REMOVED',
      oldValue: itemText(it),
      newValue: null,
    });
  }
  for (const now of after) {
    const was = beforeById.get(now.id);
    if (!was) continue;
    const prefix = `${now.name} › `;
    const edits = [
      fieldChange(
        'Diagnostics',
        `item:${now.id}:price`,
        `${prefix}Price`,
        'money',
        was.price,
        now.price,
      ),
      fieldChange(
        'Diagnostics',
        `item:${now.id}:discount`,
        `${prefix}Discount`,
        'text',
        was.discount,
        now.discount,
      ),
      fieldChange(
        'Diagnostics',
        `item:${now.id}:outsourceCenter`,
        `${prefix}Outsource Center`,
        'text',
        was.outsourceCenter,
        now.outsourceCenter,
      ),
      fieldChange(
        'Diagnostics',
        `item:${now.id}:members`,
        `${prefix}Panel Tests`,
        'list',
        was.members.join(', '),
        now.members.join(', '),
      ),
    ];
    for (const e of edits) if (e) out.push(e);
  }
  return out;
}

/** Display order of the sections in a change list. */
const SECTION_ORDER: OrderAuditSection[] = [
  'Patient Details',
  'Referral Details',
  'Order Details',
  'Diagnostics',
  'OPD',
  'Radiology',
  'Payment',
  'Billing',
  'Notes',
];

/**
 * Field-by-field difference between two snapshots of one order. With no
 * `before` (a new order) every filled-in field and every line is ADDED.
 * Order lines are matched by their id, so a kept line is never reported as
 * removed + re-added.
 * @param before the order before the change (null = just created)
 * @param after the order after the change
 */
export function diffOrderSnapshots(
  before: OrderAuditSnapshot | null,
  after: OrderAuditSnapshot,
): OrderAuditChange[] {
  const out: OrderAuditChange[] = [];
  for (const f of ORDER_AUDIT_FIELDS) {
    const next = normalize(f.type, after.fields[f.key]);
    if (!before) {
      if (isBlank(f.type, next)) continue;
      out.push({
        section: f.section,
        field: f.key,
        label: f.label,
        type: f.type,
        change: 'ADDED',
        oldValue: null,
        newValue: next,
      });
      continue;
    }
    const c = fieldChange(
      f.section,
      f.key,
      f.label,
      f.type,
      before.fields[f.key],
      after.fields[f.key],
    );
    if (c) out.push(c);
  }
  out.push(...diffItems(before?.items ?? [], after.items));
  return sortChanges(out);
}

/** Stable sort by section (field order inside a section is kept). */
export function sortChanges(changes: OrderAuditChange[]): OrderAuditChange[] {
  return changes
    .map((c, i) => ({ c, i }))
    .sort(
      (a, b) =>
        SECTION_ORDER.indexOf(a.c.section) -
          SECTION_ORDER.indexOf(b.c.section) || a.i - b.i,
    )
    .map(({ c }) => c);
}

/* ------------------------------------------------------------------ */
/* Wording                                                             */
/* ------------------------------------------------------------------ */

/** One value as plain text (for the Operations › Audit detail). */
export function auditValueText(
  type: OrderAuditValueType,
  v: OrderAuditValue,
): string {
  if (v === null || v === '') return '—';
  switch (type) {
    case 'money':
      return `₹${formatMoney(Number(v))}`;
    case 'boolean':
      return v ? 'Yes' : 'No';
    case 'datetime': {
      const d = new Date(String(v));
      return Number.isNaN(d.getTime())
        ? String(v)
        : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    }
    default:
      return String(v);
  }
}

/** Most changes listed one per line in the previous/new text summaries. */
const SUMMARY_LINE_LIMIT = 40;

/**
 * Plain-text "Previous Value" / "New Value" summaries, one `Label: value`
 * line per change, for the Operations › Audit detail dialog.
 */
export function summarizeChanges(changes: OrderAuditChange[]): {
  previousValue: string | null;
  newValue: string | null;
} {
  if (changes.length === 0) return { previousValue: null, newValue: null };
  const shown = changes.slice(0, SUMMARY_LINE_LIMIT);
  const more =
    changes.length > shown.length
      ? [`… and ${changes.length - shown.length} more`]
      : [];
  const line = (c: OrderAuditChange, v: OrderAuditValue) =>
    `${c.label}: ${auditValueText(c.type, v)}`;
  return {
    previousValue: [...shown.map((c) => line(c, c.oldValue)), ...more].join(
      '\n',
    ),
    newValue: [...shown.map((c) => line(c, c.newValue)), ...more].join('\n'),
  };
}

const EVENT_VERB: Record<OrderAuditEvent, string> = {
  ORDER_CREATED: 'Created order',
  ORDER_UPDATED: 'Updated order',
  ORDER_CANCELLED: 'Cancelled order',
  ORDER_REFUNDED: 'Refunded order',
  NOTE_ADDED: 'Added a note on order',
  PAYMENT_ADDED: 'Added a payment on order',
  PAYMENT_EDITED: 'Edited a payment on order',
  PAYMENT_REVERTED: 'Reverted a payment on order',
  PAYMENT_DELETED: 'Deleted a payment on order',
  COLLECTION_RESCHEDULED: 'Rescheduled the sample collection of order',
  PATIENT_UPDATED: 'Updated the patient details on order',
  PRICES_SYNCED: 'Synced prices on order',
};

/** Most field names listed in a description before "+N more". */
const DESCRIPTION_FIELD_LIMIT = 6;

/**
 * The audit row's one-line description, e.g.
 * `Updated order ORD-00012: Referred By, Order Notes, +1 Lab Test, −1 Lab Panel`.
 * Billing rollups are left out of the list (they follow from the other changes).
 */
export function describeOrderAudit(
  event: OrderAuditEvent,
  orderCode: string,
  changes: OrderAuditChange[],
): string {
  const head = `${EVENT_VERB[event]} ${orderCode}`;
  if (event === 'ORDER_CREATED') {
    const counts = countItems(changes, 'ADDED');
    return counts.length ? `${head} (${counts.join(', ')})` : head;
  }
  const lineChanges = changes.filter((c) => /^item:[^:]+$/.test(c.field));
  const fieldLabels = [
    ...new Set(
      changes
        .filter((c) => !/^item:[^:]+$/.test(c.field) && c.section !== 'Billing')
        .map((c) => c.label),
    ),
  ];
  const parts = fieldLabels.slice(0, DESCRIPTION_FIELD_LIMIT);
  if (fieldLabels.length > parts.length) {
    parts.push(`+${fieldLabels.length - parts.length} more`);
  }
  parts.push(
    ...countItems(lineChanges, 'ADDED').map((s) => `+${s}`),
    ...countItems(lineChanges, 'REMOVED').map((s) => `−${s}`),
  );
  if (parts.length === 0 && changes.length > 0) {
    parts.push(...new Set(changes.map((c) => c.label)));
  }
  if (parts.length === 0) {
    return event === 'ORDER_UPDATED' ? `${head} (no tracked changes)` : head;
  }
  return `${head}: ${parts.join(', ')}`;
}

/** `["2 Lab Tests", "1 Lab Panel"]` for the order lines of one kind of change. */
function countItems(
  changes: OrderAuditChange[],
  kind: OrderAuditChangeKind,
): string[] {
  const counts = new Map<string, number>();
  for (const c of changes) {
    if (c.change !== kind || !/^item:[^:]+$/.test(c.field)) continue;
    counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
  }
  return [...counts].map(([label, n]) => `${n} ${label}${n === 1 ? '' : 's'}`);
}
