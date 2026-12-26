const pad = (n: number, length = 2) => String(n).padStart(length, '0');

function localMonthInput(d: Date): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}`;
}

function utcMonthInput(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}`;
}

/** Store a card month as the last whole second of that month in UTC (KDBX precision). */
export function cardExpiryFromMonthInput(month: string): number {
  const [year, monthNumber] = month.split('-').map(Number);
  const d = new Date(0);
  // setUTCFullYear also handles years 0001–0099 without Date.UTC's 1900 offset.
  d.setUTCFullYear(year, monthNumber, 1);
  return d.getTime() - 1000;
}

function isCanonicalCardExpiry(ms: number): boolean {
  return ms === cardExpiryFromMonthInput(utcMonthInput(new Date(ms)));
}

/** New card timestamps are UTC month-ends. Keep the old local interpretation for legacy dates. */
export function toMonthInput(ms: number): string {
  const d = new Date(ms);
  return isCanonicalCardExpiry(ms) ? utcMonthInput(d) : localMonthInput(d);
}

/** Epoch ms -> local 'YYYY-MM-DDTHH:mm' for <input type="datetime-local">. */
export function toDateTimeInput(ms: number): string {
  const d = new Date(ms);
  return `${localMonthInput(d)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Normalize a newly edited/converted card without rewriting an untouched legacy timestamp. */
export function endOfCardMonth(ms: number): number {
  return cardExpiryFromMonthInput(toMonthInput(ms));
}

/** Canonical cards and logins expire at the exact native KDBX timestamp. */
export function isPastExpiry(expires: number, isCard: boolean, now: number): boolean {
  if (!isCard || isCanonicalCardExpiry(expires)) return expires < now;
  // Legacy QuickKee cards stored local midnight on the first; retain their month-end behavior.
  const d = new Date(expires);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() + 1);
  return d.getTime() <= now;
}

/** Locale order: 05/2029 in en-US, 2029/05 in ja-JP. */
export function formatExpiry(ms: number, isCard: boolean, locale?: string): string {
  return new Date(ms).toLocaleDateString(locale, isCard ? {
    month: '2-digit', year: 'numeric', ...(isCanonicalCardExpiry(ms) ? { timeZone: 'UTC' } : {}),
  } : undefined);
}
