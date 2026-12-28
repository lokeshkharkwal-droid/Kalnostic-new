import { Prisma } from '@prisma/client';

/** Everything between two words that does not make a different name: spaces and ASCII punctuation. */
const SEPARATORS = /[\s\u00a0!-/:-@[-`{-~]+/g;

/**
 * The key two Sample Names (or Sample Types) are compared by: lower case, punctuation and spaces folded to one space. Two
 * spellings with the same key are the same entry ("Serum-Gel" = "serum gel"). Letters of other scripts are kept.
 * The migration `20261228100100_add_sample_master_entries` and {@link sampleKeySql} use the same rule; keep them in step.
 * @returns '' for a blank value or one with no letter or digit ("-")
 */
export function sampleKey(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(SEPARATORS, ' ').trim();
}

/** The name as it is saved: trimmed, inner spaces single. */
export function tidySampleName(value: string): string {
  return value.replace(/[\s\u00a0]+/g, ' ').trim();
}

/** {@link sampleKey} as SQL, for a text expression. */
export function sampleKeySql(expression: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`btrim(regexp_replace(lower(${expression}), '[\\s\\u00a0!-/:-@\\[-\`{-~]+', ' ', 'g'))`;
}
