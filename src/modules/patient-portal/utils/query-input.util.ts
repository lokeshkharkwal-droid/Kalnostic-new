/**
 * Small helpers for values that arrive in a query string.
 */

/**
 * Lower-case a UUID so an upper-case copy of a valid id still matches (ids are
 * stored lower-case and compared as exact strings). Anything that is not a plain
 * string (a repeated parameter arrives as an array) is returned untouched so the
 * validator can reject it.
 * @param value the raw query value
 */
export function lowerCaseId(value: unknown): unknown {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

/**
 * Escape the characters SQL `LIKE` treats as wildcards (`%`, `_`) and the escape
 * character itself, so a search for "50%" or "Vitamin_D" matches that text
 * literally instead of matching everything.
 * @param text the text typed into a search box
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}
