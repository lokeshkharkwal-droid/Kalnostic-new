import { CommunicationLog } from '@prisma/client';

/**
 * The persisted communication log/queue row. Re-exported from the generated
 * Prisma types so controllers/services share one canonical entity shape
 * (the module has no ORM-entity classes — Prisma is the only data layer).
 */
export type CommunicationLogEntity = CommunicationLog;

/**
 * One row of an order's "Past Notifications" list (Share & Inform). A slim
 * projection of {@link CommunicationLog}: the `payload` column (which carries
 * the base64 PDF attachments) is never selected.
 */
export type OrderNotificationView = Pick<
  CommunicationLog,
  | 'id'
  | 'channel'
  | 'status'
  | 'feature'
  | 'recipientType'
  | 'recipientName'
  | 'toAddress'
  | 'subject'
  | 'body'
  | 'statusMessage'
  | 'scheduledAt'
  | 'sentAt'
  | 'createdAt'
> & {
  /** Human label of `feature` (e.g. "Order Bill as Attachment"); null when none. */
  featureLabel: string | null;
  /** True for system-raised event notifications (vs. a user's manual share). */
  isAutomatic: boolean;
};

/**
 * `notifications.verb` of a lab report shared in-app ("Send In-App" / "Send All"
 * in Order Console › Share & Inform).
 */
export const LAB_REPORT_SHARED_IAM_VERB = 'lab_report_shared';

/**
 * `notifications.verb` of each order document shared in-app from a Share & Inform
 * popup: bill (Billings), quotation, appointment confirmation and TRF (accession).
 * `OrderService`'s share kinds write exactly these, so what is stored and what the
 * Communication page counts can never drift apart.
 */
export const ORDER_SHARE_IAM_VERBS = {
  bill: 'bill_shared',
  quote: 'quotation_shared',
  appointment: 'appointment_shared',
  trf: 'trf_shared',
} as const;

/**
 * Every in-app share verb (lab report + order documents). The Communication page
 * counts and lists these as In-App — one per share made with "Send In-App" /
 * "Send All" in any Share & Inform popup.
 */
export const SHARE_IAM_VERBS: readonly string[] = [
  LAB_REPORT_SHARED_IAM_VERB,
  ...Object.values(ORDER_SHARE_IAM_VERBS),
];

/** Per-channel counts of one Communication page card. */
export interface ChannelCount {
  /** Every message of the channel: queued + sent + failed + cancelled. */
  total: number;
  /** Accepted by the Exchange gateway (SENT); In-App: every share. */
  sent: number;
  /** Waiting in the queue (PENDING — includes scheduled ones). */
  queued: number;
  /** Not delivered: FAILED + CANCELLED (always 0 for In-App). */
  failed: number;
}

/**
 * The Communication page's channel cards, counted in the database over ALL of the
 * tenant's messages (never over a page of rows): Email / SMS / WhatsApp from
 * `communication_logs`, In-App from the in-app shares (`SHARE_IAM_VERBS`).
 */
export interface CommunicationSummary {
  EMAIL: ChannelCount;
  SMS: ChannelCount;
  WHATSAPP: ChannelCount;
  IN_APP: ChannelCount;
}

/** One in-app share on the Communication page's In-App list. */
export interface InAppShareView {
  id: string;
  subject: string | null;
  body: string;
  createdAt: Date;
  /** Who pressed Send In-App (person name; null when unknown). */
  senderName: string | null;
  /** Names of the people it was delivered to (unknown ids are left out). */
  recipientNames: string[];
  recipientCount: number;
}
