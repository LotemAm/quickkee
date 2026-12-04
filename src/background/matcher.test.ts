import { getDomain } from 'tldts';
import { siteKey, urlMatches } from './matcher';

test('siteKey strips scheme/path/www', () => {
  expect(siteKey('https://www.GitHub.com/login')).toBe('github.com');
});
test('siteKey null for invalid', () => { expect(siteKey('not a url')).toBeNull(); });
test('matches same host', () => {
  expect(urlMatches('https://github.com', 'https://github.com/login')).toBe(true);
});
test('matches subdomain of entry host', () => {
  expect(urlMatches('https://github.com', 'https://gist.github.com/x')).toBe(true);
});
test('no match different domain', () => {
  expect(urlMatches('https://github.com', 'https://gitlab.com')).toBe(false);
});
test('bare entry value (no scheme) still matches', () => {
  expect(urlMatches('github.com', 'https://github.com/login')).toBe(true);
});
test('https entry does not match http page (downgrade blocked)', () => {
  expect(urlMatches('https://example.com', 'http://example.com/login')).toBe(false);
});
test('http entry matches http page', () => {
  expect(urlMatches('http://example.com', 'http://example.com/login')).toBe(true);
});
test('bare entry (defaults to https) does not match http page', () => {
  expect(urlMatches('example.com', 'http://example.com')).toBe(false);
});
test('https entry matches https page', () => {
  expect(urlMatches('https://example.com', 'https://example.com')).toBe(true);
});
test('localhost exemption allows http', () => {
  expect(urlMatches('localhost:8123', 'http://localhost:8123/form')).toBe(true);
});
test('non-web schemes do not match', () => {
  expect(urlMatches('https://example.com', 'file:///etc/hosts')).toBe(false);
});
test('bare public suffix entry does not match sibling subdomain (github.io)', () => {
  expect(urlMatches('https://github.io', 'https://attacker.github.io')).toBe(false);
});
test('matches same private-domain host under github.io', () => {
  expect(urlMatches('https://foo.github.io', 'https://foo.github.io/x')).toBe(true);
});
test('does not match sibling private-domain host under github.io', () => {
  expect(urlMatches('https://foo.github.io', 'https://bar.github.io')).toBe(false);
});
test('matches subdomain under multi-label public suffix (co.uk)', () => {
  expect(urlMatches('https://example.co.uk', 'https://login.example.co.uk')).toBe(true);
});
test('does not match sibling domain under co.uk', () => {
  expect(urlMatches('https://example.co.uk', 'https://other.co.uk')).toBe(false);
});
test('bare public suffix (co.uk) never matches children', () => {
  expect(urlMatches('https://co.uk', 'https://example.co.uk')).toBe(false);
});
test('localhost with port falls back to exact-host equality', () => {
  expect(urlMatches('localhost:8123', 'http://localhost:8123/form')).toBe(true);
});
test('loopback IP falls back to exact-host equality', () => {
  expect(urlMatches('http://127.0.0.1', 'http://127.0.0.1/x')).toBe(true);
});

// Frozen copy of the matcher as it was before URL parsing was split from comparison.
// Do not "simplify" or update it to follow matcher.ts: it is the equivalence oracle.
function legacyParseHost(value: string): string | null {
  if (!value) return null;
  const withScheme = /^[a-z]+:\/\//i.test(value) ? value : `https://${value}`;
  try { return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, ''); }
  catch { return null; }
}

function legacyParseScheme(value: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  return m ? m[1].toLowerCase() : null;
}

function legacyIsLoopbackOrSingleLabel(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || !host.includes('.');
}

function legacyRegistrable(host: string): string | null {
  return getDomain(host, { allowPrivateDomains: true });
}

function legacyUrlMatches(entryUrl: string, pageUrl: string): boolean {
  const e = legacyParseHost(entryUrl); const p = legacyParseHost(pageUrl);
  if (!e || !p) return false;
  const re = legacyRegistrable(e); const rp = legacyRegistrable(p);
  // No registrable domain on either side (localhost, IPs, single-label intranet hosts):
  // fall back to exact-host equality.
  const hostOk = re && rp ? re === rp : p === e;
  if (!hostOk) return false;
  const pageScheme = legacyParseScheme(pageUrl) ?? 'https';
  if (pageScheme === 'https') return true;
  if (pageScheme === 'http') return legacyParseScheme(entryUrl) === 'http' || legacyIsLoopbackOrSingleLabel(p);
  return false;
}

const ENTRY_URLS = [
  '', ' ', 'github.com', 'https://github.com', 'http://github.com', 'https://www.github.com/login?x=1',
  'HTTPS://GitHub.COM', 'https://gist.github.com', 'https://github.io', 'https://foo.github.io', 'https://example.co.uk',
  'https://co.uk', 'localhost', 'localhost:8123', 'http://localhost:8123', 'http://127.0.0.1', '127.0.0.1:3000',
  'https://[::1]/', 'intranet', 'http://intranet', 'https://user:pw@example.test/path', 'ftp://example.test',
  'file:///etc/hosts', 'chrome://settings', 'https://', 'not a url', 'https://münchen.example', 'https://xn--mnchen-3ya.example',
  'https://example.test.', 'https://EXAMPLE.test:8443/a',
  // Hosts used by the example tests above, plus scheme and www-prefix corner cases.
  'example.com', 'http://example.com', 'https://example.com', 'HTTP://example.com', 'https://gitlab.com',
  'https://attacker.github.io', 'https://bar.github.io', 'https://other.co.uk', 'www.github.com', 'https://www.',
  'https:github.com', '//github.com', 'ws://example.test', 'chrome-extension://abcdef/page.html', 'http://[::1]:8080/',
];
const PAGE_URLS = [
  ...ENTRY_URLS,
  'https://github.com/login', 'http://github.com/', 'https://login.example.co.uk', 'http://localhost:8123/form',
  'http://intranet/x', 'about:blank', 'data:text/html,hi', 'javascript:void(0)',
  'https://gist.github.com/x', 'https://foo.github.io/x', 'http://example.com/login', 'http://127.0.0.1/x',
];

test('urlMatches equals the pre-optimization implementation for every entry/page URL pair', () => {
  for (const e of ENTRY_URLS) for (const p of PAGE_URLS)
    expect(urlMatches(e, p), `${e} vs ${p}`).toBe(legacyUrlMatches(e, p));
});
