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
 * in Share & Inform). The Communication page counts and lists these as In-App.
 */
export const LAB_REPORT_SHARED_IAM_VERB = 'lab_report_shared';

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
