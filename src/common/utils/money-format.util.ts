/**
 * Money formatting for print documents.
 *
 * Print templates (the flat engine especially) cannot format numbers, so a
 * builder sends money as an already formatted string (tags named `*_formatted`).
 * The format is two decimals with Indian digit grouping, e.g. `3,250.00` and
 * `1,00,000.00`.
 */
const MONEY_FORMAT = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * Format an amount for printing: two decimals, Indian digit grouping.
 * A missing, non-numeric or non-finite value prints as `0.00`. An amount that
 * rounds to zero never prints with a minus sign (`-0.00`).
 * @param value the amount (number, numeric string, Prisma Decimal string, or empty)
 * @returns e.g. `3,250.00`
 */
export function formatMoney(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return MONEY_FORMAT.format(0);
  // Round to paise first, then drop a negative zero (`-0 || 0` is `0`).
  const rounded = Math.round(n * 100) / 100 || 0;
  return MONEY_FORMAT.format(rounded);
}
