/**
 * Shared helpers for the EzHealthTrack → Kalnostics lab-meta migration scripts:
 * the legacy MySQL connection (same env-var convention as the existing
 * `migrate-ezhealthtrack.ts`) plus small value-coercion utilities. Kept in one
 * place so `seed-lab-meta-codes.ts` and `migrate-ezht-lab-meta.ts` stay in sync.
 */
import {
  createConnection,
  type Connection,
  type RowDataPacket,
} from 'mysql2/promise';

/** A legacy MySQL row as an untyped bag; values are coerced at the edge. */
export type LegacyRow = RowDataPacket & Record<string, unknown>;

/** Trim a legacy value to a non-empty string, or null. */
export function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** Coerce a legacy value to an integer, or null (non-integers included). */
export function intOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

/** Read a required env var (trimmed); throw if missing/blank. */
export function req(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    throw new Error(`Missing required env var ${name}`);
  }
  return v.trim();
}

/** Read an optional env var (trimmed) or null. */
export function envStr(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : null;
}

/** Whether an env var is a truthy flag ('1'/'true'/'yes', case-insensitive). */
export function envFlag(name: string): boolean {
  const v = (process.env[name] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Split an array into fixed-size chunks (for batched IN / param limits). */
export function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** A readable message for any thrown value. */
export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Connect to the legacy EzHealthTrack MySQL database. Reads `LEGACY_MYSQL_URL`
 * first, else the discrete `LEGACY_MYSQL_HOST/_PORT/_USER/_PASSWORD/_DATABASE`
 * parts — identical to `migrate-ezhealthtrack.ts` so one set of credentials runs
 * every stage.
 */
export async function connectLegacy(): Promise<Connection> {
  const url = process.env.LEGACY_MYSQL_URL;
  if (url) {
    return createConnection(url);
  }
  return createConnection({
    host: req('LEGACY_MYSQL_HOST'),
    port: Number(process.env.LEGACY_MYSQL_PORT ?? '3306'),
    user: req('LEGACY_MYSQL_USER'),
    password: process.env.LEGACY_MYSQL_PASSWORD ?? '',
    database: req('LEGACY_MYSQL_DATABASE'),
    dateStrings: true,
  });
}
