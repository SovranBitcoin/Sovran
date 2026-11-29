/**
 * @fileoverview Month helpers for the transactions timeline.
 *
 * The month pills, the list sections, and the viewport tracker all key months
 * as zero-padded "YYYY-MM" strings so they compare lexicographically in
 * chronological order.
 */

export interface MonthItem {
  key: string;
  label: string;
  fullLabel: string;
  year: number;
  month: number;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export function monthKeyOf(createdAt: number): string {
  const date = new Date(createdAt);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function monthItemFromKey(key: string): MonthItem | null {
  const [yearStr, monthStr] = key.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10) - 1;
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 0 || month > 11) return null;
  return {
    key,
    label: MONTH_NAMES[month],
    fullLabel: `${MONTH_NAMES[month]} ${year}`,
    year,
    month,
  };
}

/** Dedupes month keys and returns MonthItems sorted newest-first. */
export function monthItemsFromKeys(keys: Iterable<string>): MonthItem[] {
  const unique = Array.from(new Set(keys));
  const items = unique.map(monthItemFromKey).filter((item): item is MonthItem => item !== null);
  return items.sort((a, b) => (a.year !== b.year ? b.year - a.year : b.month - a.month));
}
