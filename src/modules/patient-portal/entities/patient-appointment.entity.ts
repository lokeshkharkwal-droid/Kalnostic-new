import type { AppointmentStatus, AppointmentType } from '@prisma/client';

/** Where the visit happens, as the patient sees it. */
export type PatientAppointmentVisit = 'CLINIC' | 'HOME' | 'TELECONSULTATION';

/**
 * One row of the patient's Appointments list. Every row names its business and
 * carries that business's clock (`timeZone`) so the screen shows the time the lab
 * means, not the browser's.
 */
export interface PatientAppointmentListItem {
  /** The order that owns the appointment (stable id for the row). */
  orderId: string;
  /** What the patient sees as the appointment number (external id, else the code). */
  code: string;
  /** The appointment instant (ISO-8601, UTC); `null` only for odd legacy rows. */
  appointmentAt: string | null;
  status: AppointmentStatus | null;
  appointmentType: AppointmentType | null;
  patientId: string;
  patientName: string;
  /** `true` for the logged-in person's own record, `false` for a family member. */
  isSelf: boolean;
  /** Doctor (OPD) with speciality; `null` for lab and radiology visits. */
  doctorName: string | null;
  doctorSpeciality: string | null;
  branchName: string | null;
  visit: PatientAppointmentVisit;
  /** Money already paid on the appointment's bill, and what is left. */
  paidAmount: number;
  netAmount: number;
  balanceAmount: number;
  /** Not stored yet (decision parked), always `null` for now. */
  reason: string | null;
  /** The branch's "cancellation closes N hours before" setting. */
  cancellationCutoffHours: number | null;
  tenantId: string;
  tenantName: string;
  timeZone: string;
}

/** How many appointments each tab would show (for the tab badges). */
export interface PatientAppointmentTabCounts {
  upcoming: number;
  tentative: number;
  confirmed: number;
  history: number;
}
