import { IsEnum, IsIn, IsISO8601, IsOptional, IsString } from 'class-validator';
import {
  CommunicationStatus,
  MessagingChannel,
  RecipientType,
} from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

/**
 * The state a log row shows on the Communication page (its Status filter):
 * SENT = accepted by the gateway; FAILED = FAILED or CANCELLED; QUEUED = PENDING
 * and due now; SCHEDULED = PENDING with a future `scheduledAt`.
 */
export const COMMUNICATION_LOG_STATES = [
  'SENT',
  'FAILED',
  'QUEUED',
  'SCHEDULED',
] as const;
export type CommunicationLogState = (typeof COMMUNICATION_LOG_STATES)[number];

/** Columns the communication log can be sorted by (always tie-broken by `id`). */
export const COMMUNICATION_SORT_KEYS = [
  'createdAt',
  'channel',
  'recipientName',
] as const;
export type CommunicationSortKey = (typeof COMMUNICATION_SORT_KEYS)[number];

/**
 * Filters for the communication-log list endpoint (extends offset pagination).
 * All optional; combined with AND. `search` matches recipient name / address /
 * subject / message body case-insensitively. Filtering, sorting and paging all
 * happen in the database, so the list (and its `total`) covers every row.
 */
export class ListCommunicationQueryDto extends PaginationQueryDto {
  @IsOptional()
  @IsEnum(MessagingChannel)
  channel?: MessagingChannel;

  @IsOptional()
  @IsEnum(CommunicationStatus)
  status?: CommunicationStatus;

  /** The displayed state (see {@link COMMUNICATION_LOG_STATES}); ANDed with `status`. */
  @IsOptional()
  @IsIn([...COMMUNICATION_LOG_STATES])
  state?: CommunicationLogState;

  @IsOptional()
  @IsEnum(RecipientType)
  recipientType?: RecipientType;

  @IsOptional()
  @IsString()
  feature?: string;

  @IsOptional()
  @IsString()
  campaign?: string;

  /** ISO-8601 lower bound (inclusive) on the sent time (`sentAt`, else `createdAt`). */
  @IsOptional()
  @IsISO8601()
  from?: string;

  /** ISO-8601 upper bound (inclusive) on the sent time (`sentAt`, else `createdAt`). */
  @IsOptional()
  @IsISO8601()
  to?: string;

  @IsOptional()
  @IsString()
  search?: string;

  /** Sort column (default `createdAt`); ties always break on `id`. */
  @IsOptional()
  @IsIn([...COMMUNICATION_SORT_KEYS])
  sortBy?: CommunicationSortKey;

  /** Sort direction for {@link sortBy} (`asc` | `desc`, default `desc`). */
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortOrder?: 'asc' | 'desc';
}
