import { AppointmentType } from '@prisma/client';

/** The patient identity shown in the portal header/sidebar. */
export interface PatientPortalIdentity {
  patientId: string;
  /** Full display name including the salutation (e.g. "Mr Sahu Kumar"). */
  name: string;
  /** First name only, no salutation — what the greeting uses ("Good evening, Sahu"). */
  firstName: string;
  /** Uppercase initials for the avatar (e.g. "SK"). */
  initials: string;
  platformMrn: string | null;
  photoUrl: string | null;
  tenantId: string;
  tenantName: string;
}

/**
 * The four home stat tiles. `balanceDue` is whole rupees (Order rollups are Int).
 * All four follow the "Viewing" selection: everyone the person may view (own record
 * plus linked family) when nothing is selected, else only the selected patient.
 */
export interface PatientPortalStats {
  upcomingAppointments: number;
  /** Reports published in the CURRENT CALENDAR MONTH, each lab counted on its own clock. */
  reportsReady: number;
  /** `null` = the patient inbox is not built yet (the screen shows "coming soon"). */
  unreadMessages: number | null;
  balanceDue: number;
  billsCount: number;
}

/** The "Next appointment" card. */
export interface PatientPortalNextAppointment {
  orderCode: string;
  appointmentAt: string | null;
  appointmentType: AppointmentType | null;
  doctorName: string | null;
  /** The doctor's speciality (the doctor's category), when there is a doctor. */
  doctorSpeciality: string | null;
  /** Whose appointment it is (matters once family members are included). */
  patientName: string;
  branchName: string | null;
  /** Not stored yet (decision parked), so always `null`. Never the order's internal staff notes. */
  reason: string | null;
  /** Appointment lifecycle status (e.g. NEW, CONFIRMED) — drives the badge. */
  status: string | null;
  /** The branch's "cancellation closes N hours before" setting. */
  cancellationCutoffHours: number | null;
  /** The business the appointment belongs to. */
  tenantId: string;
  tenantName: string;
  /** That business's own clock, so the date and time show as the lab reads them. */
  timeZone: string;
}

/** One "Reports ready" row. */
export interface PatientPortalReport {
  id: string;
  /** The order the report belongs to — needed to open its PDF. */
  orderId: string;
  testName: string;
  /** The printed order number: the external order id, else the order code. */
  orderNo: string | null;
  /** The ORDER date (`YYYY-MM-DD`), the same date the Lab Orders page shows. */
  orderDate: string | null;
  branchName: string | null;
  branchCity: string | null;
  patientId: string;
  patientName: string;
  publishedAt: string | null;
  /** The business the report belongs to (the PDF route needs it). */
  tenantId: string;
  tenantName: string;
}

/** One "Recent messages" row (empty until a patient inbox exists). */
export interface PatientPortalMessage {
  id: string;
  from: string;
  subject: string;
  date: string | null;
}

/** The composed home-summary payload. */
export interface PatientPortalHome {
  patient: PatientPortalIdentity;
  stats: PatientPortalStats;
  nextAppointment: PatientPortalNextAppointment | null;
  reportsReady: PatientPortalReport[];
  recentMessages: PatientPortalMessage[];
}

/** One selectable business for the lab switcher. */
export interface PatientPortalBusiness {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  shortName: string | null;
  logoUrl: string | null;
}
