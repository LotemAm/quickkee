const pad = (n: number, length = 2) => String(n).padStart(length, '0');

/** Epoch ms -> local 'YYYY-MM' for <input type="month">. */
export function toMonthInput(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}`;
}

/** Epoch ms -> local 'YYYY-MM-DDTHH:mm' for <input type="datetime-local">. */
export function toDateTimeInput(ms: number): string {
  const d = new Date(ms);
  return `${toMonthInput(ms)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Cards expire by month, stored as local midnight on the first of that month. */
export function startOfMonth(ms: number): number {
  const d = new Date(ms);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Cards stay valid through the last day of their expiry month. */
export function isPastExpiry(expires: number, isCard: boolean, now: number): boolean {
  if (!isCard) return expires < now;
  const d = new Date(startOfMonth(expires));
  d.setMonth(d.getMonth() + 1);
  return d.getTime() <= now;
}

/** Locale order: 05/2029 in en-US, 2029/05 in ja-JP. */
export function formatExpiry(ms: number, isCard: boolean, locale?: string): string {
  return new Date(ms).toLocaleDateString(locale, isCard ? { month: '2-digit', year: 'numeric' } : undefined);
}
