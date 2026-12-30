/**
 * Incident register vocabulary. Values match the admin UI exactly (they contain
 * spaces, so they are validated strings — see the DTOs — rather than Prisma
 * enums; the same convention the reference module used).
 */

export const INCIDENT_STATUSES = [
  'Open',
  'In Progress',
  'On Hold',
  'Reassigned',
  'Resolved',
  'Closed',
] as const;

export const INCIDENT_PRIORITIES = [
  'Low',
  'Medium',
  'High',
  'Critical',
] as const;

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export type IncidentPriority = (typeof INCIDENT_PRIORITIES)[number];

/** Status groups used by the summary tiles and the queue filter. */
export const ACTIVE_STATUSES: readonly string[] = [
  'In Progress',
  'On Hold',
  'Reassigned',
];
export const DONE_STATUSES: readonly string[] = ['Resolved', 'Closed'];

/** The three CAPA fields, by key. */
export type CapaKey = 'rootCause' | 'correctiveAction' | 'preventiveAction';

/**
 * CAPA (ISO 15189 nonconforming work & corrective action) is asked for stage by
 * stage: In Progress → root cause; Resolved → + corrective action; Closed → +
 * preventive action. A value saved earlier counts, so each is asked once and can
 * be edited later.
 */
export const CAPA_REQUIRED: Record<string, readonly CapaKey[]> = {
  'In Progress': ['rootCause'],
  Resolved: ['rootCause', 'correctiveAction'],
  Closed: ['rootCause', 'correctiveAction', 'preventiveAction'],
};

export const CAPA_LABELS: Record<CapaKey, string> = {
  rootCause: 'root cause',
  correctiveAction: 'corrective action',
  preventiveAction: 'preventive action',
};

/** Reference format: INC-<year>-<4-digit sequence>, unique per tenant. */
export const REF_PREFIX = 'INC';
export const REF_RETRY_LIMIT = 5;

/** The incident screens load the whole register once and filter on screen. */
export const DEFAULT_LIST_PAGE_SIZE = 1000;
export const MAX_LIST_PAGE_SIZE = 2000;
