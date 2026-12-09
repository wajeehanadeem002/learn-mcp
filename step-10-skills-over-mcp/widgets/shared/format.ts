/**
 * Formatting for the widgets. Every function returns plain text, which React
 * renders as text: names and labels from the database are never treated as
 * HTML (book lesson 20.7), so a customer called "<img onerror=...>" shows up
 * as exactly those characters.
 */

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = new Intl.NumberFormat();

/**
 * Money arrives as exact decimal text ("45822.50"). Turning it into a number is
 * fine for showing two decimals; the server keeps doing the exact sums.
 */
export function formatMoney(decimal: string): string {
  const n = Number(decimal);
  return Number.isFinite(n) ? money.format(n) : decimal;
}

export function formatCount(n: number): string {
  return count.format(n);
}

/** The filters a tool ran with, as one readable line ("from 2025-03-01 · customer harbor"). */
export function describeFilters(filters: Record<string, unknown> | null): string {
  if (!filters) return "";
  return Object.entries(filters)
    .filter(([key, value]) => key !== "limit" && key !== "cursor" && value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key} ${String(value)}`)
    .join(" · ");
}
