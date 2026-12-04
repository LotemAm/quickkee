import { getDomain } from 'tldts';

function parseHost(value: string): string | null {
  if (!value) return null;
  const withScheme = /^[a-z]+:\/\//i.test(value) ? value : `https://${value}`;
  try { return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, ''); }
  catch { return null; }
}

function parseScheme(value: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  return m ? m[1].toLowerCase() : null;
}

function isLoopbackOrSingleLabel(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || !host.includes('.');
}

function registrable(host: string): string | null {
  return getDomain(host, { allowPrivateDomains: true });
}

export function siteKey(url: string): string | null { return parseHost(url); }

export interface EntryUrlKey { host: string; registrable: string | null; scheme: string | null }
export interface PageUrlKey { host: string; registrable: string | null; scheme: string; loopbackOrSingleLabel: boolean }

/** Pure function of the string, so safe to memoize. null when the value has no usable host. */
export function parseEntryUrl(entryUrl: string): EntryUrlKey | null {
  const host = parseHost(entryUrl);
  if (!host) return null;
  return { host, registrable: registrable(host), scheme: parseScheme(entryUrl) };
}

/** Like parseEntryUrl, for the page side: a page without a scheme counts as https. */
export function parsePageUrl(pageUrl: string): PageUrlKey | null {
  const host = parseHost(pageUrl);
  if (!host) return null;
  return {
    host,
    registrable: registrable(host),
    scheme: parseScheme(pageUrl) ?? 'https',
    loopbackOrSingleLabel: isLoopbackOrSingleLabel(host),
  };
}

export function keysMatch(e: EntryUrlKey, p: PageUrlKey): boolean {
  // No registrable domain on either side (localhost, IPs, single-label intranet hosts):
  // fall back to exact-host equality.
  const hostOk = e.registrable && p.registrable ? e.registrable === p.registrable : p.host === e.host;
  if (!hostOk) return false;
  if (p.scheme === 'https') return true;
  if (p.scheme === 'http') return e.scheme === 'http' || p.loopbackOrSingleLabel;
  return false;
}

export function urlMatches(entryUrl: string, pageUrl: string): boolean {
  const e = parseEntryUrl(entryUrl); const p = parsePageUrl(pageUrl);
  return !!e && !!p && keysMatch(e, p);
}
