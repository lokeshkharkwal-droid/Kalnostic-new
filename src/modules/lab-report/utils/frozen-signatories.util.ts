import { Prisma } from '@prisma/client';
import { SigningAuthorityDto } from '../../pdf-report-template/dto/generate-pdf.dto';

/**
 * The signatories of a report as they were on the day it was APPROVED (the day of signing), kept in the report's
 * frozen-content row (`lab_report_frozen_contents.signatories` / `approver` / `signatories_frozen_at`).
 *
 * Why: print used to read the approving doctor's name, designation, registration number, qualification,
 * certifications and signature image live every time, so a later change to the doctor rewrote every old report.
 * Approve now writes a copy, and print uses it while the report is printable; a report with no copy (not approved
 * yet, or finished before the frozen-content table existed) keeps resolving live, exactly as before.
 *
 * The signature IMAGE is not copied, only its path: an upload gets a unique key and no code replaces or deletes
 * one, so the path keeps pointing at the signature that was valid on that day.
 */

/** The approving Doctor behind the flat `{report_approved_by_*}` print tags. */
export interface FrozenApprover {
  name: string;
  designation: string;
  certifications: string;
  qualification: string;
  registrationNo: string;
  signatureImage: string;
}

/** What Approve freezes: the printed signature block (slot order) and the approving Doctor (null = none). */
export interface FrozenSignatories {
  signatories: SigningAuthorityDto[];
  approver: FrozenApprover | null;
}

/** What print reads back. */
export interface FrozenSignatoriesRecord extends FrozenSignatories {
  frozenAt: Date;
}

const SIGNATORY_TEXT_KEYS = [
  'designation',
  'registrationNumber',
  'qualification',
  'certifications',
  'signatureImage',
] as const;

const APPROVER_KEYS = [
  'name',
  'designation',
  'certifications',
  'qualification',
  'registrationNo',
  'signatureImage',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSignatory(raw: unknown): SigningAuthorityDto | null {
  if (!isRecord(raw) || typeof raw.name !== 'string') return null;
  const signatory = { name: raw.name } as SigningAuthorityDto;
  for (const key of SIGNATORY_TEXT_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return null;
    signatory[key] = value;
  }
  return signatory;
}

function parseApprover(raw: unknown): FrozenApprover | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) return undefined;
  const approver = {} as FrozenApprover;
  for (const key of APPROVER_KEYS) {
    const value = raw[key];
    if (typeof value !== 'string') return undefined;
    approver[key] = value;
  }
  return approver;
}

/**
 * Read the stored columns back into the print shapes. Returns null (so print resolves live, as it always did) when
 * nothing was frozen, or when the stored JSON is not the expected shape: a damaged value must never print a partial
 * signature block.
 *
 * @param row the three columns of the frozen-content row
 * @returns the frozen signatories, or null when the report is not signatory-frozen
 */
export function parseFrozenSignatories(row: {
  signatories: unknown;
  approver: unknown;
  signatoriesFrozenAt: Date | null;
}): FrozenSignatoriesRecord | null {
  if (!row.signatoriesFrozenAt) return null;
  if (!Array.isArray(row.signatories)) return null;
  const signatories: SigningAuthorityDto[] = [];
  for (const raw of row.signatories as unknown[]) {
    const signatory = parseSignatory(raw);
    if (!signatory) return null;
    signatories.push(signatory);
  }
  const approver = parseApprover(row.approver);
  if (approver === undefined) return null;
  return { signatories, approver, frozenAt: row.signatoriesFrozenAt };
}

/**
 * Write the signatories onto the report's EXISTING live frozen-content row. Does nothing (returns false) when the
 * report has no row: creating one now would turn a report finished before the frozen-content table into a
 * "frozen" report with empty wording. Runs inside the caller's tenant transaction, under the report's row lock.
 *
 * @param tx the caller's tenant transaction
 * @param tenantId tenant scope
 * @param reportId the report being approved
 * @param data what the printed signature block and the approver tags show right now
 * @param at the approval instant
 * @returns whether a row existed and was written
 */
export async function writeFrozenSignatories(
  tx: Prisma.TransactionClient,
  tenantId: string,
  reportId: string,
  data: FrozenSignatories,
  at: Date,
): Promise<boolean> {
  const written = await tx.labReportFrozenContent.updateMany({
    where: { labReportId: reportId, tenantId, deletedAt: null },
    data: {
      signatories: data.signatories as unknown as Prisma.InputJsonValue,
      approver: data.approver
        ? (data.approver as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
      signatoriesFrozenAt: at,
    },
  });
  return written.count > 0;
}

/**
 * Read a report's frozen signatories. Callers must read them ONLY while the report is printable.
 *
 * @param db the Prisma client or a transaction
 * @param tenantId tenant scope
 * @param reportId the report
 * @returns the frozen signatories, or null when the report is not signatory-frozen
 */
export async function loadFrozenSignatories(
  db: Pick<Prisma.TransactionClient, 'labReportFrozenContent'>,
  tenantId: string,
  reportId: string,
): Promise<FrozenSignatoriesRecord | null> {
  const row = await db.labReportFrozenContent.findFirst({
    where: { labReportId: reportId, tenantId, deletedAt: null },
    select: { signatories: true, approver: true, signatoriesFrozenAt: true },
  });
  return row ? parseFrozenSignatories(row) : null;
}

/** The three columns set back to "not frozen". A revived row (the next Validate) starts with no signatories. */
export function unfrozenSignatoryFields(): {
  signatories: typeof Prisma.DbNull;
  approver: typeof Prisma.DbNull;
  signatoriesFrozenAt: null;
} {
  return {
    signatories: Prisma.DbNull,
    approver: Prisma.DbNull,
    signatoriesFrozenAt: null,
  };
}
